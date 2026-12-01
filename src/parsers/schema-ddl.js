"use strict";
/**
 * parsers/schema-ddl.js — schema.sql -> Table[]
 *
 * Static DDL parsing via node-sql-parser (D1). No live introspection.
 * DDL statements are applied IN FILE ORDER (TRD §3.1), so a trailing
 * ALTER TABLE ... RENAME COLUMN yields the renamed final state rather
 * than the originally declared one.
 */

const fs = require("fs");
const { Parser } = require("node-sql-parser");
const { matchKey } = require("../registry/normalize");

const PARSER_OPTS = { database: "postgresql" };

/**
 * KNOWN PARSER GAP (reported back — see docs/DEVIATIONS.md).
 *
 * node-sql-parser@5.4.0 cannot parse `ALTER TABLE t RENAME COLUMN a TO b`
 * under the postgresql dialect; it throws a SyntaxError. `ALTER TABLE t
 * RENAME TO u` (table rename) parses fine, column rename does not.
 *
 * The supported-conventions contract (TRD §3.1) explicitly requires
 * RENAME COLUMN to produce the final table state, and acceptance
 * criterion 3e tests exactly this. Rather than silently drop the
 * statement — which would make the schema wrong and every later DR-2
 * verdict wrong with it — this narrow, documented shim recognises the
 * one statement form the parser cannot handle and applies it directly.
 * Everything else still goes through node-sql-parser.
 */
const RENAME_COLUMN_RE =
    /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z_][\w$]*)\s+RENAME\s+(?:COLUMN\s+)?([A-Za-z_][\w$]*)\s+TO\s+([A-Za-z_][\w$]*)\s*$/i;

/**
 * Column defaults and identities set by ALTER (Run E4). pg_dump writes every SERIAL column as
 * `id integer NOT NULL` plus `ALTER TABLE ONLY t ALTER COLUMN id SET DEFAULT nextval(...)`, and identity columns as
 * `ALTER TABLE t ALTER COLUMN id ADD GENERATED ... AS IDENTITY (...)`. The parser read the first without applying it
 * and rejected the second, so every INSERT that let the database fill the column got a false DR-4. These forms are
 * applied directly: SET DEFAULT / ADD ... IDENTITY give the column a database-supplied value, DROP DEFAULT removes it.
 */
const IDENT = '(?:"[^"]+"|[A-Za-z_][\\w$]*)';
const ALTER_COLUMN_HEAD = `^\\s*ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(?:${IDENT}\\.)?(${IDENT})\\s+ALTER\\s+(?:COLUMN\\s+)?(${IDENT})\\s+`;
const SET_DEFAULT_RE = new RegExp(ALTER_COLUMN_HEAD + "SET\\s+DEFAULT\\b", "i");
const DROP_DEFAULT_RE = new RegExp(ALTER_COLUMN_HEAD + "DROP\\s+DEFAULT\\s*$", "i");
const ADD_IDENTITY_RE = new RegExp(ALTER_COLUMN_HEAD + "ADD\\s+GENERATED\\s+(?:ALWAYS|BY\\s+DEFAULT)\\s+AS\\s+IDENTITY\\b", "i");
/** ALTER TABLE ... ADD [CONSTRAINT x] FOREIGN KEY / PRIMARY KEY / UNIQUE / CHECK / EXCLUDE: changes no column. */
const ADD_CONSTRAINT_RE = new RegExp(
    `^\\s*ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(?:${IDENT}\\.)?${IDENT}\\s+ADD\\s+(?:CONSTRAINT\\s+${IDENT}\\s+)?(?:FOREIGN\\s+KEY|PRIMARY\\s+KEY|UNIQUE|CHECK|EXCLUDE)\\b`,
    "i",
);
const unquote = (name) => name.replace(/^"|"$/g, "");

function applyColumnDefault(tables, tableName, columnName, change) {
    const table = tables.get(matchKey(unquote(tableName)));
    if (!table) return;
    const column = table.columns.find((c) => matchKey(c.name) === matchKey(unquote(columnName)));
    if (!column) return;
    if (change === "set") column.hasDefault = true;
    else if (change === "drop") column.hasDefault = false;
    else if (change === "identity") column.isIdentity = true;
}

/**
 * SECOND KNOWN PARSER GAP: identity columns.
 *
 * node-sql-parser@5.4.0 rejects `GENERATED { ALWAYS | BY DEFAULT } AS IDENTITY [ ( sequence options ) ]` and the
 * whole CREATE TABLE is lost, so every later query on that table looks like DR-1. The shim cuts the clause out of the
 * statement (column name, type, and every other constraint stay for node-sql-parser to read) and remembers which
 * columns carried it, so they come back with isIdentity: true (the database supplies their value, like SERIAL).
 */
const IDENTITY_RE = /\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b/gi;

/**
 * Generated columns (Run E3): `GENERATED ALWAYS AS ( expr ) STORED` is also rejected and lost the whole table. The
 * clause is cut the same way, and the column is marked like an identity column: the database computes its value,
 * so an INSERT must not be required to name it (DR-4).
 */
const GENERATED_RE = /\bGENERATED\s+ALWAYS\s+AS\s*\(/gi;

/** Index just past the balanced "( ... )" that starts at `open`, or -1. */
function skipParens(text, open) {
    let depth = 0;
    for (let i = open; i < text.length; i++) {
        if (text[i] === "(") depth++;
        else if (text[i] === ")" && --depth === 0) return i + 1;
    }
    return -1;
}

/** Column name that owns the clause at `index`: the first word after the nearest top-level "(" or ",". */
function owningColumn(text, index) {
    let depth = 0;
    let i = index - 1;
    for (; i >= 0; i--) {
        const ch = text[i];
        if (ch === ")") depth++;
        else if (ch === "(") {
            if (depth === 0) break;
            depth--;
        } else if (ch === "," && depth === 0) break;
    }
    const head = text.slice(i + 1, index).trim();
    // ALTER TABLE t ADD [COLUMN] [IF NOT EXISTS] name type GENERATED ...
    const added = /\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z_][\w$]*)"?[^,]*$/i.exec(head);
    if (added) return added[1];
    const match = /^"?([A-Za-z_][\w$]*)"?/.exec(head);
    return match ? match[1] : null;
}

/** Returns { text, identityColumns } with every identity clause removed. */
function stripIdentityClauses(statement) {
    const identityColumns = [];
    let text = statement;
    IDENTITY_RE.lastIndex = 0;
    let match;
    while ((match = IDENTITY_RE.exec(text))) {
        let end = match.index + match[0].length;
        const rest = text.slice(end);
        const paren = /^\s*\(/.exec(rest);
        if (paren) {
            const close = skipParens(text, end + paren[0].length - 1);
            if (close !== -1) end = close;
        }
        const column = owningColumn(text, match.index);
        if (column) identityColumns.push(column);
        text = `${text.slice(0, match.index)} ${text.slice(end)}`;
        IDENTITY_RE.lastIndex = match.index;
    }
    GENERATED_RE.lastIndex = 0;
    while ((match = GENERATED_RE.exec(text))) {
        const close = skipParens(text, match.index + match[0].length - 1);
        if (close === -1) break;
        const tail = /^\s*(?:STORED|VIRTUAL)\b/i.exec(text.slice(close));
        const end = close + (tail ? tail[0].length : 0);
        const column = owningColumn(text, match.index);
        if (column) identityColumns.push(column);
        text = `${text.slice(0, match.index)} ${text.slice(end)}`;
        GENERATED_RE.lastIndex = match.index;
    }
    return { text, identityColumns };
}

/**
 * Split a SQL file into statements while respecting string literals and
 * comments, so a semicolon inside a quoted default does not split a statement.
 */
function splitStatements(sql) {
    const statements = [];
    let current = "";
    let inSingle = false;
    let inDouble = false;
    let inLineComment = false;
    let inBlockComment = false;
    let dollarTag = null; // inside $tag$ ... $tag$ (function bodies): nothing splits

    for (let i = 0; i < sql.length; i++) {
        const ch = sql[i];
        const next = sql[i + 1];

        if (dollarTag !== null) {
            if (sql.startsWith(dollarTag, i)) {
                current += dollarTag;
                i += dollarTag.length - 1;
                dollarTag = null;
                continue;
            }
            current += ch;
            continue;
        }
        if (ch === "$" && !inSingle && !inDouble && !inLineComment && !inBlockComment) {
            // $$ or $tag$ opens a dollar-quoted string (Run E2); $1 (a parameter) does not.
            const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
            if (tag) {
                dollarTag = tag[0];
                current += dollarTag;
                i += dollarTag.length - 1;
                continue;
            }
        }

        if (inLineComment) {
            if (ch === "\n") inLineComment = false;
            current += ch;
            continue;
        }
        if (inBlockComment) {
            if (ch === "*" && next === "/") {
                inBlockComment = false;
                current += "*/";
                i++;
                continue;
            }
            current += ch;
            continue;
        }
        if (!inSingle && !inDouble) {
            if (ch === "-" && next === "-") {
                inLineComment = true;
                current += "--";
                i++;
                continue;
            }
            if (ch === "/" && next === "*") {
                inBlockComment = true;
                current += "/*";
                i++;
                continue;
            }
        }
        if (ch === "'" && !inDouble) {
            // '' is an escaped quote inside a string literal.
            if (inSingle && next === "'") {
                current += "''";
                i++;
                continue;
            }
            inSingle = !inSingle;
            current += ch;
            continue;
        }
        if (ch === '"' && !inSingle) {
            inDouble = !inDouble;
            current += ch;
            continue;
        }

        if (ch === ";" && !inSingle && !inDouble) {
            statements.push(current);
            current = "";
            continue;
        }
        current += ch;
    }
    if (current.trim()) statements.push(current);

    return statements.map(stripComments).filter((s) => s.trim().length > 0);
}

function stripComments(statement) {
    return statement.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

function columnNameOf(node) {
    // node-sql-parser wraps column names inconsistently across statement kinds.
    if (node === null || node === undefined) return null;
    if (typeof node === "string") return node;
    if (typeof node.value === "string") return node.value;
    if (node.expr) return columnNameOf(node.expr);
    if (node.column) return columnNameOf(node.column);
    return null;
}

function dataTypeOf(definition) {
    if (!definition) return null;
    let type = definition.dataType || null;
    if (type && definition.length !== undefined && definition.length !== null) {
        type +=
            definition.scale !== undefined && definition.scale !== null
                ? `(${definition.length},${definition.scale})`
                : `(${definition.length})`;
    }
    return type;
}

const IDENTITY_TYPES = new Set(["SERIAL", "BIGSERIAL", "SMALLSERIAL"]);

function buildColumn(def) {
    const name = columnNameOf(def.column);
    const type = dataTypeOf(def.definition);
    const isPrimaryKey = Boolean(def.primary_key);
    const notNull = Boolean(def.nullable && /not null/i.test(def.nullable.type || "")) || isPrimaryKey;
    const rawType = (def.definition && def.definition.dataType) || "";

    return {
        name,
        type,
        nullable: !notNull,
        hasDefault: def.default_val !== null && def.default_val !== undefined,
        isIdentity: IDENTITY_TYPES.has(String(rawType).toUpperCase()),
    };
}

/** DDL that defines no table: skipped silently when the parser cannot read it (Run E2). */
const NON_TABLE_DDL_RE =
    /^\s*(CREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|PROCEDURE|TRIGGER|CONSTRAINT\s+TRIGGER|EXTENSION|TYPE|DOMAIN|SEQUENCE|(UNIQUE\s+)?INDEX|POLICY|RULE|AGGREGATE|OPERATOR|ROLE|USER|SCHEMA|PUBLICATION|SUBSCRIPTION|EVENT\s+TRIGGER|CAST|COLLATION|LANGUAGE|SERVER|FOREIGN\s+DATA)|DO\s|COMMENT\s+ON|GRANT\s|REVOKE\s|SET\s|SELECT\s|BEGIN\b|COMMIT\b|START\s+TRANSACTION|ALTER\s+(SEQUENCE|FUNCTION|PROCEDURE|TYPE|DOMAIN|ROLE|USER|SCHEMA|DEFAULT\s+PRIVILEGES|EXTENSION|DATABASE|INDEX|TRIGGER|POLICY)|DROP\s+(FUNCTION|PROCEDURE|TRIGGER|EXTENSION|TYPE|DOMAIN|SEQUENCE|INDEX|POLICY|ROLE|SCHEMA))/i;

/** Column definitions of CREATE TABLE ... ( ... ): the top-level comma-separated parts, with their offsets. */
function columnDefinitionSpans(text) {
    const open = text.indexOf("(");
    if (open === -1 || !/^\s*CREATE\s+(\w+\s+)*TABLE\b/i.test(text)) return null;
    const spans = [];
    let depth = 0;
    let start = open + 1;
    let quote = null;
    for (let i = open; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') quote = ch;
        else if (ch === "(") depth++;
        else if (ch === ")") {
            depth--;
            if (depth === 0) {
                spans.push([start, i]);
                return spans;
            }
        } else if (ch === "," && depth === 1) {
            spans.push([start, i]);
            start = i + 1;
        }
    }
    return null;
}

const CONSTRAINT_START_RE = /^\s*(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE|LIKE)\b/i;
const COLUMN_HEAD_RE = /^(\s*(?:"[^"]+"|[A-Za-z_][\w$]*)\s+)((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))?(?:\s*\([^)]*\))?(?:\s*\[\s*\])*)/;

/**
 * CREATE TABLE whose column types the parser rejects: each column the parser cannot read on its own gets its type
 * replaced by TEXT, and the declared type is returned so the column keeps it. Everything else is unchanged.
 * Returns { text, customTypes: Map<matchKey(column), declaredType> }.
 */
function substituteUnknownTypes(parser, text) {
    const customTypes = new Map();
    const tryParse = (sql) => {
        try {
            parser.astify(sql, PARSER_OPTS);
            return true;
        } catch (err) {
            return false;
        }
    };
    if (tryParse(text)) return { text, customTypes };
    const spans = columnDefinitionSpans(text);
    if (!spans) return { text, customTypes };
    let out = "";
    let last = 0;
    for (const [from, to] of spans) {
        const def = text.slice(from, to);
        out += text.slice(last, from);
        last = to;
        if (CONSTRAINT_START_RE.test(def) || tryParse(`CREATE TABLE t (${def})`)) {
            out += def;
            continue;
        }
        const head = COLUMN_HEAD_RE.exec(def);
        const swapped = head ? head[1] + "TEXT" + def.slice(head[0].length) : null;
        if (swapped && tryParse(`CREATE TABLE t (${swapped})`)) {
            const name = head[1].trim().replace(/^"|"$/g, "");
            customTypes.set(matchKey(name), head[2].replace(/\s+/g, " ").trim().toUpperCase());
            out += swapped;
        } else {
            out += def;
        }
    }
    out += text.slice(last);
    return { text: out, customTypes };
}

/**
 * Parse DDL text into Table records. Statements are applied in file order.
 */
function parseSchemaSql(sql, sourceFile = "schema.sql") {
    const parser = new Parser();
    const tables = new Map(); // matchKey(tableName) -> Table
    const notes = [];

    for (const statement of splitStatements(sql)) {
        const text = statement.trim();
        if (!text) continue;

        // Shim first: the one form node-sql-parser cannot read.
        const rename = text.match(RENAME_COLUMN_RE);
        if (rename) {
            applyRenameColumn(tables, rename[1], rename[2], rename[3], notes);
            continue;
        }

        // Defaults and identities set by ALTER (Run E4), and constraint-only ALTERs, which change no column.
        const oneLine = stripComments(text).replace(/\s+/g, " ").trim();
        let alter;
        if ((alter = ADD_IDENTITY_RE.exec(oneLine))) {
            applyColumnDefault(tables, alter[1], alter[2], "identity");
            continue;
        }
        if ((alter = SET_DEFAULT_RE.exec(oneLine))) {
            applyColumnDefault(tables, alter[1], alter[2], "set");
            continue;
        }
        if ((alter = DROP_DEFAULT_RE.exec(oneLine))) {
            applyColumnDefault(tables, alter[1], alter[2], "drop");
            continue;
        }
        if (ADD_CONSTRAINT_RE.test(oneLine)) {
            try {
                parser.astify(text, PARSER_OPTS);
            } catch (err) {
                continue;
            }
        }

        // Statements that define no table (functions, triggers, extensions, types, indexes, grants, ...) cannot change
        // what a query may name, so one the parser cannot read is passed over without a note (Run E2).
        if (NON_TABLE_DDL_RE.test(text)) {
            try {
                parser.astify(text, PARSER_OPTS);
            } catch (err) {
                continue;
            }
        }

        // Views: a query may read a view like a table (Run E2). MATERIALIZED is dropped so the parser reads it.
        const viewText = text
            .replace(/^\s*CREATE\s+(OR\s+REPLACE\s+)?MATERIALIZED\s+VIEW\b/i, "CREATE VIEW")
            .replace(/^\s*DROP\s+MATERIALIZED\s+VIEW\b/i, "DROP VIEW");

        const { text: stripped, identityColumns } = stripIdentityClauses(viewText);
        // Column types the parser does not know (CITEXT, an ENUM or DOMAIN of the project, PostGIS ...) are read as
        // TEXT and the declared type is kept on the column, so the table is not lost (Run E2).
        const { text: parseable, customTypes } = substituteUnknownTypes(parser, stripped);

        let ast;
        try {
            ast = parser.astify(parseable, PARSER_OPTS);
        } catch (err) {
            const kept = keepTableByName(tables, stripped);
            notes.push({
                kind: "unparseable-ddl",
                sourceFile,
                detail:
                    String(err.message).split("\n")[0].slice(0, 160) +
                    (kept ? ` (table ${kept} kept by name; its columns are not checked)` : ""),
                statement: text.slice(0, 80),
            });
            continue;
        }

        for (const node of [].concat(ast)) {
            let touched = null;
            if (node.type === "create" && node.keyword === "table") touched = applyCreateTable(tables, node);
            else if (node.type === "create" && node.keyword === "view") applyCreateView(tables, node, notes);
            else if (node.type === "alter" && node.keyword === "table") touched = applyAlterTable(tables, node, notes);
            else if (node.type === "drop" && (node.keyword === "table" || node.keyword === "view")) applyDropTable(tables, node);
            if (touched && identityColumns.length) markIdentity(touched, identityColumns);
            if (touched && customTypes.size) {
                for (const column of touched.columns) {
                    const declared = customTypes.get(matchKey(column.name));
                    if (declared) column.type = declared;
                }
            }
        }
    }

    return { tables: Array.from(tables.values()), notes };
}

const CREATE_TABLE_NAME_RE =
    /^\s*CREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:"[^"]+"|[A-Za-z_][\w$]*)\.)?("([^"]+)"|[A-Za-z_][\w$]*)/i;

/**
 * Last resort for a CREATE TABLE the parser still cannot read (Run E3): keep the table by name, so queries on it do
 * not get a false DR-1. Its column names are read from the definition list where possible; the table is opaque, so
 * DR-2 skips any other column with a note, and every column is nullable with a default, so DR-4 never fires on it.
 * Returns the table name, or null when the statement is not a CREATE TABLE.
 */
function keepTableByName(tables, text) {
    const head = CREATE_TABLE_NAME_RE.exec(text);
    if (!head) return null;
    const name = head[2] || head[1];
    const columns = [];
    for (const [from, to] of columnDefinitionSpans(text) || []) {
        const def = text.slice(from, to);
        if (CONSTRAINT_START_RE.test(def)) continue;
        const col = /^\s*("([^"]+)"|[A-Za-z_][\w$]*)/.exec(def);
        if (col) columns.push({ name: col[2] || col[1], type: null, nullable: true, hasDefault: true, isIdentity: false });
    }
    tables.set(matchKey(name), { name, columns, opaque: true, keptByName: true });
    return name;
}

function applyCreateTable(tables, node) {
    const target = (node.table || [])[0];
    if (!target) return;
    const name = target.table;
    const columns = (node.create_definitions || [])
        .filter((def) => def.resource === "column")
        .map(buildColumn)
        .filter((col) => col.name);

    const table = { name, columns };
    // CREATE TABLE r PARTITION OF q ... lists no columns of its own: keep it, but opaque (Run E3).
    if (columns.length === 0) table.opaque = true;
    tables.set(matchKey(name), table);
    return table;
}

/**
 * CREATE VIEW v [(a, b)] AS SELECT ... (Run E2): a query may read v like a table. Its columns are the SELECT's
 * output names (alias, column name, function name; t.* / * expand to the source table's columns). A view column is
 * never required on INSERT (nullable, hasDefault), so DR-4 never fires on one. When an output name cannot be known
 * (* over a table the schema lacks), the view is marked opaque: DR-2 then skips its unknown columns with a note.
 */
function applyCreateView(tables, node, notes) {
    const name = node.view && (node.view.view || node.view.table);
    if (!name) return;
    const select = node.select || {};
    const sources = {};
    for (const entry of [].concat(select.from || [])) {
        if (entry && typeof entry.table === "string") {
            sources[(entry.as || entry.table).toLowerCase()] = entry.table;
            sources[entry.table.toLowerCase()] = entry.table;
        }
    }
    const names = [];
    let opaque = false;
    const expand = (tableName) => {
        const table = tableName ? tables.get(matchKey(tableName)) : null;
        if (!table) {
            opaque = true;
            return;
        }
        for (const column of table.columns) names.push(column.name);
    };
    const declared = [].concat(node.columns || []).map((c) => columnNameOf(c)).filter(Boolean);
    if (declared.length) names.push(...declared);
    else {
        for (const item of [].concat(select.columns || [])) {
            if (item === "*") {
                const bases = Object.values(sources);
                if (bases.length) [...new Set(bases)].forEach(expand);
                else opaque = true;
                continue;
            }
            const expr = item && item.expr;
            if (item && item.as) names.push(String(item.as));
            else if (expr && expr.type === "column_ref" && (expr.column === "*" || columnNameOf(expr.column) === "*")) {
                const qualifier = expr.table && (typeof expr.table === "string" ? expr.table : expr.table.value);
                if (qualifier) expand(sources[String(qualifier).toLowerCase()] || qualifier);
                else [...new Set(Object.values(sources))].forEach(expand);
            } else if (expr && expr.type === "column_ref") names.push(columnNameOf(expr.column));
            else if (expr && expr.type === "aggr_func" && typeof expr.name === "string") names.push(expr.name.toLowerCase());
            else if (expr && expr.type === "function" && expr.name && Array.isArray(expr.name.name)) {
                const lastPart = expr.name.name[expr.name.name.length - 1];
                if (lastPart && typeof lastPart.value === "string") names.push(lastPart.value.toLowerCase());
            }
        }
    }
    const columns = [...new Set(names.filter(Boolean))].map((columnName) => ({
        name: columnName,
        type: null,
        nullable: true,
        hasDefault: true,
        isIdentity: false,
    }));
    const view = { name, columns, isView: true };
    if (opaque) {
        view.opaque = true;
        notes.push({ kind: "view-columns-partial", detail: `${name} — some columns come from * over a table the schema lacks` });
    }
    tables.set(matchKey(name), view);
}

/** DROP TABLE [IF EXISTS] a, b (Run E2): the tables are gone for every later query. */
function applyDropTable(tables, node) {
    for (const entry of [].concat(node.name || node.table || [])) {
        const tableName = entry && (entry.table || entry.name);
        if (typeof tableName === "string") tables.delete(matchKey(tableName));
    }
}

/** Identity columns: the database supplies the value, and the column is implicitly NOT NULL. */
function markIdentity(table, names) {
    const keys = new Set(names.map(matchKey));
    for (const column of table.columns) {
        if (!keys.has(matchKey(column.name))) continue;
        column.isIdentity = true;
        column.nullable = false;
    }
}

function applyAlterTable(tables, node, notes) {
    const target = (node.table || [])[0];
    if (!target) return;
    const table = tables.get(matchKey(target.table));

    for (const change of [].concat(node.expr || [])) {
        if (!table) {
            notes.push({ kind: "alter-unknown-table", detail: target.table });
            continue;
        }
        if (change.action === "add" && change.resource === "column") {
            table.columns.push(buildColumn(change));
        } else if (change.action === "drop" && change.resource === "column") {
            const dropped = matchKey(columnNameOf(change.column));
            table.columns = table.columns.filter((col) => matchKey(col.name) !== dropped);
        } else if (change.action === "alter" && change.resource === "column" && change.nullable) {
            // ALTER COLUMN c SET / DROP NOT NULL (Run E2): DR-4 depends on the final nullability.
            const key = matchKey(columnNameOf(change.column));
            const column = table.columns.find((col) => matchKey(col.name) === key);
            if (column && !column.isIdentity) column.nullable = change.nullable.action === "drop";
        } else if (change.action === "rename" && change.resource === "table") {
            tables.delete(matchKey(table.name));
            table.name = change.table;
            tables.set(matchKey(change.table), table);
        }
    }
    return table || null;
}

function applyRenameColumn(tables, tableName, from, to, notes) {
    const table = tables.get(matchKey(tableName));
    if (!table) {
        notes.push({ kind: "alter-unknown-table", detail: tableName });
        return;
    }
    const column = table.columns.find((col) => matchKey(col.name) === matchKey(from));
    if (!column) {
        notes.push({
            kind: "rename-unknown-column",
            detail: `${tableName}.${from}`,
        });
        return;
    }
    column.name = to;
}

function parseSchemaFile(filePath) {
    const sql = fs.readFileSync(filePath, "utf8");
    return parseSchemaSql(sql, filePath);
}

module.exports = { parseSchemaSql, parseSchemaFile, splitStatements };
