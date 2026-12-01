"use strict";
/**
 * parsers/express-sql.js — one Express file -> Query[]
 *
 * TWO-STAGE EXTRACTION (the non-obvious part).
 * SQL inside Express is a JavaScript string, so two parsers run in sequence:
 *
 *   1. acorn parses the Express file into a JS AST. Walk it for
 *      CallExpression nodes whose callee matches pool.query / db.query /
 *      client.query.
 *   2. Take argument[0]:
 *        Literal (string)                     -> node-sql-parser -> Query
 *        TemplateLiteral, zero expressions    -> treat as literal
 *        anything else                        -> resolvable: false (D3)
 *
 * Parameterized values ($1, $2) stay in the SQL string and parse normally.
 * The params array (argument[1]) is recorded as paramsArray for DR-3: a literal is checkable, a const bound to a
 * literal in this file is checkable with lower confidence, anything else (req.params.id) is dynamic.
 *
 * INSERT ... SELECT: the target table and the SELECT's FROM/JOIN tables are all in tableRefs, but each column
 * reference carries the scope it was written in (ref.scope): the INSERT column list resolves against the target,
 * the SELECT list / WHERE / JOIN ON resolve against the source tables (selectScope).
 */

const fs = require("fs");
const path = require("path");
const acorn = require("acorn");
const walk = require("acorn-walk");
const { toJavaScript } = require("./ts-strip");
const { Parser } = require("node-sql-parser");

const PARSER_OPTS = { database: "postgresql" };

/**
 * Supported callee forms, documented in the conventions contract.
 * Widened beyond the bare three to cover the common `req.app.locals.pool`
 * style receiver: any member expression ending in `.query` whose receiver
 * ends in one of these names.
 */
const QUERY_RECEIVERS = new Set(["pool", "db", "client"]);

function isQueryCall(node) {
    const callee = node.callee;
    if (!callee || callee.type !== "MemberExpression" || callee.computed) return false;
    if (!callee.property || callee.property.name !== "query") return false;

    const receiver = callee.object;
    if (!receiver) return false;
    if (receiver.type === "Identifier") return QUERY_RECEIVERS.has(receiver.name);
    if (receiver.type === "MemberExpression" && receiver.property && !receiver.computed) {
        return QUERY_RECEIVERS.has(receiver.property.name);
    }
    return false;
}

/**
 * Stage 2a: decide whether argument[0] is statically resolvable to a literal.
 */
function resolveSqlArgument(arg) {
    if (!arg) return { resolvable: false, reason: "no-argument" };
    if (arg.type === "Literal" && typeof arg.value === "string") {
        return { resolvable: true, sql: arg.value };
    }
    if (arg.type === "TemplateLiteral") {
        if (arg.expressions.length === 0) {
            return { resolvable: true, sql: arg.quasis[0].value.cooked };
        }
        return { resolvable: false, reason: "template-with-expressions" };
    }
    if (arg.type === "BinaryExpression") return { resolvable: false, reason: "concatenation" };
    if (arg.type === "Identifier") return { resolvable: false, reason: "identifier" };
    return { resolvable: false, reason: `non-literal:${arg.type}` };
}

/** `{ text: "SELECT ...", values: [...] }` (pg's query-config form, Run E4): { textNode, valuesNode } or null. */
function queryConfigParts(node) {
    if (!node || node.type !== "ObjectExpression") return null;
    let textNode = null;
    let valuesNode = null;
    for (const prop of node.properties) {
        if (prop.type !== "Property" || prop.computed) return null; // a spread or computed key: not readable
        const key = prop.key.type === "Identifier" ? prop.key.name : prop.key.value;
        if (key === "text") textNode = prop.value;
        else if (key === "values") valuesNode = prop.value;
    }
    return textNode ? { textNode, valuesNode } : null;
}

/**
 * Queries held in a constant (Run E4): `const sql = "SELECT ..."; pool.query(sql)` and
 * `const q = { text: "...", values }; pool.query(q)`. A name is used only when the file declares it exactly once,
 * with const, and never assigns it or takes it as a parameter, so the value at the call is certain.
 * Returns Map<name, initNode>.
 */
function collectSqlConstants(program) {
    const inits = new Map();
    const count = new Map();
    const bump = (name) => count.set(name, (count.get(name) || 0) + 1);
    const paramNames = (pattern, out) => {
        if (!pattern) return;
        if (pattern.type === "Identifier") out.push(pattern.name);
        else if (pattern.type === "AssignmentPattern") paramNames(pattern.left, out);
        else if (pattern.type === "RestElement") paramNames(pattern.argument, out);
        else if (pattern.type === "ObjectPattern") pattern.properties.forEach((p) => paramNames(p.value || p.argument, out));
        else if (pattern.type === "ArrayPattern") pattern.elements.forEach((e) => paramNames(e, out));
    };
    walk.full(program, (node) => {
        if (node.type === "VariableDeclaration") {
            for (const decl of node.declarations) {
                const names = [];
                paramNames(decl.id, names);
                names.forEach(bump);
                if (node.kind === "const" && decl.id.type === "Identifier" && decl.init) inits.set(decl.id.name, decl.init);
                else names.forEach((name) => bump(name)); // let / var / destructuring: never trusted
            }
        } else if (node.type === "AssignmentExpression" && node.left.type === "Identifier") {
            bump(node.left.name);
            bump(node.left.name);
        } else if (/Function/.test(node.type)) {
            const names = [];
            (node.params || []).forEach((param) => paramNames(param, names));
            names.forEach((name) => {
                bump(name);
                bump(name);
            });
        }
    });
    const out = new Map();
    for (const [name, init] of inits) if (count.get(name) === 1) out.set(name, init);
    return out;
}

function columnNameOf(node) {
    if (node === null || node === undefined) return null;
    if (typeof node === "string") return node;
    if (typeof node.value === "string") return node.value;
    if (node.expr) return columnNameOf(node.expr);
    if (node.column) return columnNameOf(node.column);
    return null;
}

/**
 * Build the alias map from FROM/JOIN before any column lookup.
 * Required from day one — see TRD §6.4: without it the DR-1 guard sees an
 * unknown table and silently skips the entire query, suppressing DR-2
 * across most real-world SQL with no diagnostic.
 *
 *   FROM users u JOIN orders o  ->  { u: 'users', o: 'orders' }
 */
function buildAliasMap(fromClause) {
    const aliasMap = {};
    const tableRefs = [];
    for (const entry of [].concat(fromClause || [])) {
        if (!entry || !entry.table) continue;
        if (!tableRefs.includes(entry.table)) tableRefs.push(entry.table);
        if (entry.as) aliasMap[entry.as] = entry.table;
    }
    return { aliasMap, tableRefs };
}

/**
 * Collect every column_ref in the statement — SELECT list, WHERE, JOIN ON,
 * GROUP BY, ORDER BY, HAVING — without caring where it sat in the tree.
 */
function collectColumnRefs(node, out = [], seen = new Set()) {
    if (!node || typeof node !== "object") return out;
    if (seen.has(node)) return out;
    seen.add(node);

    if (Array.isArray(node)) {
        for (const child of node) collectColumnRefs(child, out, seen);
        return out;
    }

    if (node.type === "column_ref") {
        const column = columnNameOf(node.column);
        if (column && column !== "*") {
            out.push({ table: node.table || null, column });
        }
    }

    for (const key of Object.keys(node)) {
        if (key === "type") continue;
        collectColumnRefs(node[key], out, seen);
    }
    return out;
}

/**
 * SCOPED COLUMN REFERENCES (CTEs, subqueries, UNION branches).
 *
 * A column reference belongs to the FROM of the SELECT it is written in, not to the outermost statement:
 *
 *   SELECT id FROM users WHERE id IN (SELECT user_id FROM orders)     user_id -> orders
 *   WITH recent AS (SELECT id FROM orders) SELECT id FROM recent       body id -> orders; outer id -> CTE "recent"
 *
 * Each SELECT gets a frame { tables, aliases, opaque, parent }:
 *   tables   base tables in its FROM / JOINs (checkable against the DDL)
 *   opaque   relations whose columns are computed, so the DDL cannot validate them: a CTE name, a derived table
 *            (FROM (SELECT ...) t), a table function (FROM generate_series(...) g)
 *   parent   the frame an unqualified name falls back to (a correlated subquery sees its outer query). A UNION branch
 *            is a sibling, not a child; a CTE body sees no outer query.
 *
 * The outermost frame is the query's own tableRefs. When it has no opaque relation, its references are emitted exactly
 * as before ({ table, column }) so every existing query is checked the same way. Every other reference carries how
 * DR-2 must resolve it:
 *   { table, column, resolvedTable }   qualifier resolved to a base table in an enclosing frame
 *   { table, column, opaque }          qualifier names a CTE / derived table -> not checkable
 *   { table: null, column, levels }    unqualified: [{ tables, opaque }] innermost frame first
 */

const lower = (name) => String(name).toLowerCase();

/** Every CTE name declared anywhere in the statement (WITH x AS (...)), lowercased. */
function cteNamesOf(statement) {
    const names = new Set();
    const seen = new Set();
    const visit = (node) => {
        if (!node || typeof node !== "object" || seen.has(node)) return;
        seen.add(node);
        if (Array.isArray(node)) return node.forEach(visit);
        if (Array.isArray(node.with)) {
            for (const cte of node.with) {
                const name = cte && cte.name && (typeof cte.name === "string" ? cte.name : cte.name.value);
                if (typeof name === "string") names.add(lower(name));
            }
        }
        for (const key of Object.keys(node)) visit(node[key]);
    };
    visit(statement);
    return names;
}

function makeFrame(fromClause, parent, cteNames) {
    const frame = { tables: [], aliases: {}, opaque: new Map(), parent };
    for (const entry of [].concat(fromClause || [])) {
        if (!entry || typeof entry !== "object") continue;
        if (typeof entry.table === "string") {
            if (!entry.db && cteNames.has(lower(entry.table))) {
                const relation = { kind: "cte", name: entry.table };
                frame.opaque.set(lower(entry.table), relation);
                if (entry.as) frame.opaque.set(lower(entry.as), relation);
                continue;
            }
            if (!frame.tables.includes(entry.table)) frame.tables.push(entry.table);
            if (entry.as) frame.aliases[lower(entry.as)] = entry.table;
        } else {
            // FROM (SELECT ...) t, FROM generate_series(...) g: computed columns.
            const name = entry.as ? String(entry.as) : null;
            frame.opaque.set(name ? lower(name) : `#${frame.opaque.size}`, { kind: "derived", name: name || "(subquery)" });
        }
    }
    return frame;
}

/** The base table a qualifier names in this frame, or null. */
function frameTableFor(frame, qualifier) {
    const key = lower(qualifier);
    if (frame.aliases[key]) return frame.aliases[key];
    return frame.tables.find((table) => lower(table) === key) || null;
}

function scopedRef(table, column, frame, rootFrame) {
    if (frame === rootFrame && rootFrame.opaque.size === 0) return { table, column };
    if (table) {
        for (let f = frame; f; f = f.parent) {
            const relation = f.opaque.get(lower(table));
            if (relation) return { table, column, opaque: relation };
            const base = frameTableFor(f, table);
            if (base) return { table, column, resolvedTable: base };
        }
        return { table, column }; // unresolved: DR-2's alias map and unknown-table guard handle it
    }
    const levels = [];
    for (let f = frame; f; f = f.parent) levels.push({ tables: f.tables.slice(), opaque: [...new Set(f.opaque.values())] });
    return { table: null, column, levels };
}

/**
 * Column refs that need special scoping (Run E), keyed by AST node:
 *   outputAliases   an unqualified ORDER BY / GROUP BY item that names a SELECT-list alias of the same SELECT
 *                   (SELECT COUNT(*) AS n ... ORDER BY n). Postgres resolves it to the output column, so it is
 *                   not a table column and is not checked. Only a bare item counts: ORDER BY n + 1 still checks n,
 *                   as Postgres does. WHERE / HAVING never see aliases, so they are not touched.
 *   targetOnly      the SET columns of UPDATE ... FROM: they always belong to the UPDATE target, never to a
 *                   FROM table.
 */
function scopingHints(statement) {
    const outputAliases = new WeakSet();
    const seen = new Set();
    const bareRef = (item) => {
        const expr = item && (item.expr || item);
        return expr && expr.type === "column_ref" && !expr.table ? expr : null;
    };
    const visit = (node) => {
        if (!node || typeof node !== "object" || seen.has(node)) return;
        seen.add(node);
        if (Array.isArray(node)) return node.forEach(visit);
        if (node.type === "select" && Array.isArray(node.columns)) {
            const aliases = new Set(
                node.columns.filter((c) => c && typeof c === "object" && c.as).map((c) => lower(c.as)),
            );
            if (aliases.size > 0) {
                const groupItems = node.groupby ? [].concat(node.groupby.columns || node.groupby) : [];
                for (const item of [].concat(node.orderby || [], groupItems)) {
                    const ref = bareRef(item);
                    const name = ref && columnNameOf(ref.column);
                    if (name && aliases.has(lower(name))) outputAliases.add(ref);
                }
            }
        }
        for (const key of Object.keys(node)) visit(node[key]);
    };
    visit(statement);

    // SELECT a FROM x UNION SELECT b FROM y ORDER BY a: the parser hangs the ORDER BY on the last branch, but Postgres
    // applies it to the whole result, whose column names are the first branch's (Run E2). A bare item naming one of
    // them is an output column, not a column of the last branch's table.
    const unionRoots = [];
    const seenUnion = new Set();
    const findUnions = (node) => {
        if (!node || typeof node !== "object" || seenUnion.has(node)) return;
        seenUnion.add(node);
        if (Array.isArray(node)) return node.forEach(findUnions);
        if (node.type === "select" && node._next && node.set_op) unionRoots.push(node);
        for (const key of Object.keys(node)) if (key !== "_next") findUnions(node[key]);
    };
    findUnions(statement);
    for (const first of unionRoots) {
        let last = first;
        while (last._next && typeof last._next === "object") last = last._next;
        const outputNames = new Set();
        for (const c of [].concat(first.columns || [])) {
            if (!c || typeof c !== "object") continue;
            if (c.as) outputNames.add(lower(c.as));
            else if (c.expr && c.expr.type === "column_ref") {
                const name = columnNameOf(c.expr.column);
                if (name) outputNames.add(lower(name));
            }
        }
        for (const item of [].concat(last.orderby || [])) {
            const ref = bareRef(item);
            const name = ref && columnNameOf(ref.column);
            if (name && outputNames.has(lower(name))) outputAliases.add(ref);
        }
    }

    const targetOnly = new WeakSet();
    if (String(statement.type).toLowerCase() === "update" && statement.from && Array.isArray(statement.set)) {
        for (const item of statement.set) if (item && item.type === "column_ref" && !item.table) targetOnly.add(item);
    }
    return { outputAliases, targetOnly };
}

/**
 * Column references of `root` (in the same order collectColumnRefs visits them), each scoped as described above.
 * `nestedTables` collects the base tables of every frame below the root.
 */
function scopedColumnRefs(root, rootFrame, cteNames, nestedTables, hints = null) {
    const out = [];
    const seen = new Set();

    const visitSelect = (select, parent) => {
        const frame = makeFrame(select.from, parent, cteNames);
        for (const table of frame.tables) if (!nestedTables.includes(table)) nestedTables.push(table);
        visitKeys(select, frame);
    };

    const visit = (node, frame) => {
        if (!node || typeof node !== "object" || seen.has(node)) return;
        seen.add(node);
        if (Array.isArray(node)) {
            for (const child of node) visit(child, frame);
            return;
        }
        if (node !== root && node.type === "select") return visitSelect(node, frame);
        if (node.type === "column_ref" && frame) {
            const column = columnNameOf(node.column);
            if (hints && hints.outputAliases.has(node)) {
                // an output alias: not a table column (see scopingHints)
            } else if (hints && hints.targetOnly.has(node) && hints.target) {
                out.push({ table: null, column, scope: [hints.target] });
            } else if (column && column !== "*") out.push(scopedRef(node.table || null, column, frame, rootFrame));
        }
        visitKeys(node, frame);
    };

    const visitKeys = (node, frame) => {
        for (const key of Object.keys(node)) {
            if (key === "type") continue;
            if (key === "with" && Array.isArray(node.with)) {
                // A CTE body is its own query: it sees no outer FROM. Its name and column list are not references.
                for (const cte of node.with) if (cte && cte.stmt) visit(cte.stmt, null);
                continue;
            }
            // A UNION / INTERSECT / EXCEPT branch is a sibling SELECT with its own FROM.
            if (key === "_next" && node._next && typeof node._next === "object") {
                if (node._next.type === "select" && !seen.has(node._next)) {
                    seen.add(node._next);
                    visitSelect(node._next, frame ? frame.parent : null);
                } else {
                    visit(node._next, frame);
                }
                continue;
            }
            visit(node[key], frame);
        }
    };

    seen.add(root);
    visitKeys(root, rootFrame);
    return out;
}

function selectFieldsOf(ast) {
    let targets = [];
    if (ast.columns && Array.isArray(ast.columns)) {
        targets = ast.columns;
    } else if (ast.returning && Array.isArray(ast.returning)) {
        targets = ast.returning;
    }

    if (targets.length === 0) return [];

    return targets
        .map((entry) => {
            if (entry === "*") return "*";
            if (entry.expr && entry.expr.type === "column_ref" && entry.expr.column === "*") return "*";
            return entry.as || columnNameOf(entry.expr);
        })
        .filter((name) => name);
}

/**
 * Postgres's output name for one projected expression, or null when it cannot be named statically.
 *   column      -> the column name (case kept only when written in double quotes)
 *   x::type     -> the inner expression's name
 *   COUNT(*)    -> "count", LOWER(x) -> "lower"   (function / aggregate name)
 *   anything else (CASE, arithmetic, literals) -> null ("?column?" or similar; not checkable)
 */
function outputNameOf(expr) {
    if (!expr || typeof expr !== "object") return null;
    if (expr.type === "column_ref") {
        const col = expr.column;
        const inner = col && typeof col === "object" && col.expr ? col.expr : col;
        if (inner && typeof inner === "object" && inner.type === "double_quote_string") return inner.value;
        const name = columnNameOf(col);
        return name ? name.toLowerCase() : null;
    }
    if (expr.type === "cast") return outputNameOf(expr.expr);
    if (expr.type === "aggr_func" && typeof expr.name === "string") return expr.name.toLowerCase();
    if (expr.type === "function" && expr.name) {
        const parts = expr.name.name || [];
        const last = parts[parts.length - 1];
        return last && typeof last.value === "string" ? last.value.toLowerCase() : null;
    }
    return null;
}

/**
 * The result columns of a statement: SELECT list, or RETURNING for INSERT / UPDATE / DELETE.
 * Each entry is { name } | { star: tableName | null } | { unnamed: true }.
 * An unquoted alias is folded to lowercase, as Postgres does (AS fullName returns "fullname").
 * Returns [] when the statement returns no rows.
 */
function projectionOf(statement, sql, aliasMap) {
    const type = String(statement.type || "").toLowerCase();
    let targets = null;
    if (type === "select") targets = statement.columns;
    else if (statement.returning) targets = statement.returning.columns || statement.returning;
    if (!targets) return [];
    if (targets === "*") return [{ star: null }];

    const resolveTable = (ref) => {
        const name = typeof ref === "string" ? ref : ref && ref.value;
        if (!name) return null;
        for (const alias of Object.keys(aliasMap || {})) {
            if (alias.toLowerCase() === String(name).toLowerCase()) return aliasMap[alias];
        }
        return name;
    };

    return [].concat(targets).map((entry) => {
        if (entry === "*") return { star: null };
        const expr = entry && entry.expr;
        if (expr && expr.type === "column_ref" && expr.column === "*") return { star: resolveTable(expr.table) };
        if (entry && entry.as) {
            const alias = String(entry.as);
            const quoted = sql.includes(`"${alias}"`);
            return { name: quoted ? alias : alias.toLowerCase() };
        }
        const name = outputNameOf(expr);
        return name ? { name } : { unnamed: true };
    });
}

/**
 * Stage 2b: literal SQL string -> Query record (TRD §5.2 shape).
 */
function buildQueryRecord(sql, meta) {
    const parser = new Parser();
    let ast;
    try {
        // A trailing row-lock clause (FOR UPDATE / FOR SHARE ... [NOWAIT | SKIP LOCKED]) changes no column or table
        // reference, and node-sql-parser rejects it, so it is cut before parsing (Run E2).
        const unlocked = sql.replace(
            /\s+FOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)(?:\s+OF\s+[\w\s,."]+?)?(?:\s+(?:NOWAIT|SKIP\s+LOCKED))?\s*;?\s*$/i,
            "",
        );
        const safeSql = unlocked.replace(/\$(\d+)/g, ":p$1");
        ast = parser.astify(safeSql, PARSER_OPTS);
    } catch (err) {
        return {
            record: null,
            note: {
                kind: "unparseable-sql",
                sourceFile: meta.sourceFile,
                line: meta.line,
                detail: String(err.message).split("\n")[0].slice(0, 160),
            },
        };
    }

    const statement = [].concat(ast)[0];
    if (!statement) return { record: null, note: { kind: "empty-sql", ...meta } };

    const operation = String(statement.type || "").toUpperCase();
    // UPDATE t SET ... FROM other: the target t comes first, then the FROM tables (Run E). Before, only the FROM
    // tables were kept, so the target's own columns were checked against the joined table (false DR-2).
    const isUpdateFrom = operation === "UPDATE" && statement.from && statement.table;
    const fromClause = isUpdateFrom
        ? [].concat(statement.table, statement.from)
        : statement.from || statement.table || null;
    const { aliasMap, tableRefs } = buildAliasMap(fromClause);
    const insertSelect =
        operation === "INSERT" && statement.values && statement.values.type === "select" ? statement.values : null;

    // CTE names are local relations, not tables (DR-1 skips them; DR-2 cannot check their columns).
    const cteNames = cteNamesOf(statement);
    const nestedTables = [];

    let columnRefs;
    let selectScope = [];
    if (insertSelect) {
        // Source tables (FROM + JOINs of the SELECT) join the query's scope; the target stays tableRefs[0].
        const source = buildAliasMap(insertSelect.from);
        selectScope = source.tableRefs;
        for (const table of source.tableRefs) if (!tableRefs.includes(table)) tableRefs.push(table);
        Object.assign(aliasMap, source.aliasMap);
        const sourceFrame = makeFrame(insertSelect.from, null, cteNames);
        columnRefs = scopedColumnRefs(insertSelect, sourceFrame, cteNames, nestedTables, scopingHints(insertSelect)).map((ref) =>
            ref.levels || ref.opaque || ref.resolvedTable ? ref : { ...ref, scope: selectScope.slice() },
        );
        if (Array.isArray(statement.with)) {
            const withOnly = { with: statement.with };
            columnRefs.push(...scopedColumnRefs(withOnly, makeFrame(null, null, cteNames), cteNames, nestedTables));
        }
        const returning = statement.returning ? collectColumnRefs(statement.returning) : [];
        columnRefs.push(...returning.map((ref) => ({ ...ref, scope: [tableRefs[0]] })));
    } else {
        const hints = scopingHints(statement);
        hints.target = isUpdateFrom ? tableRefs[0] : null;
        columnRefs = scopedColumnRefs(statement, makeFrame(fromClause, null, cteNames), cteNames, nestedTables, hints);
    }
    const insertCols = [];

    if (operation === "INSERT") {
        for (const col of [].concat(statement.columns || [])) {
            const name = columnNameOf(col);
            if (!name) continue;
            insertCols.push(name);
            // INSERT column lists are column references too, and DR-2 owns them. They belong to the target table.
            columnRefs.push({ table: tableRefs[0] || null, column: name });
        }
    }

    const record = {
        operation,
        tableRefs,
        aliasMap,
        columnRefs,
        insertCols,
        handlerId: `${meta.sourceFile}#${meta.line}`,
        selectFields: selectFieldsOf(statement),
        selectScope,
        resolvable: true,
        sourceFile: meta.sourceFile,
        line: meta.line,
        paramsArray: [],
    };

    Object.defineProperty(record, "ast", {
        value: statement,
        enumerable: false,
        writable: true,
        configurable: true,
    });
    // CTE names (lowercased) and the base tables read only inside subqueries / CTE bodies / UNION branches.
    // Not part of the frozen shape: tableRefs keeps its meaning (the outer FROM), so DR-3 / DR-4 / CR-4 / XR-1,
    // which read tableRefs, are unchanged; only DR-1 and DR-2 consult these.
    for (const [name, value] of [
        ["cteNames", [...cteNames]],
        ["nestedTables", nestedTables],
    ]) {
        Object.defineProperty(record, name, { value, enumerable: false, writable: true, configurable: true });
    }
    // The column names a row of this query's result carries (XR-1 lineage). Not part of the frozen shape.
    Object.defineProperty(record, "projection", {
        value: projectionOf(statement, sql, aliasMap),
        enumerable: false,
        writable: true,
        configurable: true,
    });

    return { record, note: null };
}

/** { type, value } for a JS literal (string, number, boolean, null, -5, a template with no expressions), else null. */
function literalValueOf(el) {
    if (!el) return { type: "null", value: null };
    if (el.type === "Literal") {
        if (typeof el.value === "number") return { type: "number", value: el.value };
        if (typeof el.value === "boolean") return { type: "boolean", value: el.value };
        if (el.value === null) return { type: "null", value: null };
        if (typeof el.value === "string") return { type: "string", value: el.value };
        return null;
    }
    if (el.type === "TemplateLiteral" && el.expressions.length === 0) {
        return { type: "string", value: el.quasis[0].value.cooked };
    }
    if (el.type === "UnaryExpression" && el.argument && el.argument.type === "Literal") {
        const num = el.operator === "-" ? -el.argument.value : +el.argument.value;
        if (typeof num === "number" && !isNaN(num)) return { type: "number", value: num };
    }
    return null;
}

/**
 * Names bound exactly once in the file, by "const name = <literal>", and never used as a parameter name anywhere.
 * Anything declared twice or shadowed by a parameter is left out: its value at the call site is not certain.
 */
function collectConstLiterals(program) {
    const declared = new Map(); // name -> { count, literal }
    const shadowed = new Set();
    const addPatternNames = (pattern) => {
        if (!pattern) return;
        if (pattern.type === "Identifier") shadowed.add(pattern.name);
        else if (pattern.type === "AssignmentPattern") addPatternNames(pattern.left);
        else if (pattern.type === "RestElement") addPatternNames(pattern.argument);
        else if (pattern.type === "ArrayPattern") pattern.elements.forEach(addPatternNames);
        else if (pattern.type === "ObjectPattern") {
            for (const prop of pattern.properties) addPatternNames(prop.type === "RestElement" ? prop : prop.value);
        }
    };

    walk.full(program, (node) => {
        if (node.type === "VariableDeclaration") {
            for (const decl of node.declarations) {
                if (decl.id.type !== "Identifier") {
                    addPatternNames(decl.id);
                    continue;
                }
                const entry = declared.get(decl.id.name) || { count: 0, literal: null };
                entry.count++;
                entry.literal = node.kind === "const" && decl.init ? literalValueOf(decl.init) : null;
                declared.set(decl.id.name, entry);
            }
        } else if (/Function/.test(node.type)) {
            (node.params || []).forEach(addPatternNames);
        } else if (node.type === "CatchClause") {
            addPatternNames(node.param);
        }
    });

    const result = new Map();
    for (const [name, entry] of declared) {
        if (entry.count === 1 && entry.literal && entry.literal.type !== "null" && !shadowed.has(name)) {
            result.set(name, entry.literal);
        }
    }
    return result;
}

/**
 * ORM packages (TRD D2: raw pg only). A file importing one of these is noted and its queries are not checked:
 * ORM-managed tables need not appear in the raw DDL, so checking them would produce false DR-1/DR-2.
 */
const ORM_PACKAGES = [
    "@prisma/client",
    "prisma",
    "sequelize",
    "typeorm",
    "mongoose",
    "knex",
    "drizzle-orm",
    "@mikro-orm/core",
    "objection",
];

/** The ORM package a module specifier refers to ("drizzle-orm/pg-core" -> "drizzle-orm"), or null. */
function ormPackageOf(specifier) {
    if (typeof specifier !== "string") return null;
    return ORM_PACKAGES.find((name) => specifier === name || specifier.startsWith(`${name}/`)) || null;
}

/** Module specifier of a top-level require("x") call, or null. */
function requireSpecifier(node) {
    if (!node) return null;
    if (node.type === "AwaitExpression") return requireSpecifier(node.argument);
    if (node.type === "MemberExpression") return requireSpecifier(node.object); // require("x").Foo
    if (node.type === "CallExpression" && node.callee.type === "CallExpression") return requireSpecifier(node.callee); // require("knex")({...})
    if (
        node.type === "CallExpression" &&
        node.callee.type === "Identifier" &&
        node.callee.name === "require" &&
        node.arguments[0] &&
        node.arguments[0].type === "Literal"
    ) {
        return node.arguments[0].value;
    }
    return null;
}

/** First ORM imported at the top level of the program (import ... from / require(...)), or null. */
function detectOrm(program) {
    for (const statement of program.body) {
        let specifiers = [];
        if (statement.type === "ImportDeclaration") specifiers = [statement.source.value];
        else if (statement.type === "VariableDeclaration") specifiers = statement.declarations.map((d) => requireSpecifier(d.init));
        else if (statement.type === "ExpressionStatement") specifiers = [requireSpecifier(statement.expression)];
        for (const specifier of specifiers) {
            const orm = ormPackageOf(specifier);
            if (orm) return orm;
        }
    }
    return null;
}

/**
 * Parse one Express source file into Query records plus unverifiable notes.
 */
function parseExpressSource(source, sourceFile) {
    const queries = [];
    const notes = [];

    let program;
    const js = toJavaScript(source, sourceFile); // Run E5: TypeScript backends, types blanked out
    try {
        program = acorn.parse(js.code ?? source, {
            ecmaVersion: "latest",
            sourceType: "module",
            locations: true,
            allowReturnOutsideFunction: true,
            allowAwaitOutsideFunction: true,
            allowSuperOutsideMethod: true,
        });
    } catch (err) {
        notes.push({
            kind: "unparseable-js",
            sourceFile,
            line: (err.loc && err.loc.line) || 0,
            detail: js.reason || String(err.message).slice(0, 160),
        });
        return { queries, notes };
    }

    // ORM file: one note, and none of its queries are checked (out of scope, D2).
    const orm = detectOrm(program);
    if (orm) {
        notes.push({
            kind: "orm-detected",
            reason: orm,
            detail: `ORM (${orm}) detected — database checks skipped for this file (out of scope, D2).`,
            sourceFile,
            line: 0,
        });
        return { queries, notes };
    }

    const constLiterals = collectConstLiterals(program);
    const sqlConstants = collectSqlConstants(program);

    walk.full(program, (node) => {
        if (node.type !== "CallExpression" || !isQueryCall(node)) return;

        let arg = node.arguments[0];
        // The SQL string's own line is the useful location: it is what the
        // developer scans for, and it is what the target output reports.
        const line = arg && arg.loc ? arg.loc.start.line : node.loc.start.line;
        const meta = { sourceFile, line };

        // A constant holding the SQL or a { text, values } config, and the config form itself (Run E4).
        if (arg && arg.type === "Identifier" && sqlConstants.has(arg.name)) arg = sqlConstants.get(arg.name);
        let paramsArg = node.arguments[1];
        const config = queryConfigParts(arg);
        if (config) {
            arg = config.textNode;
            if (arg && arg.type === "Identifier" && sqlConstants.has(arg.name)) arg = sqlConstants.get(arg.name);
            paramsArg = config.valuesNode;
        }

        const resolved = resolveSqlArgument(arg);
        if (!resolved.resolvable) {
            // D3 skip-with-note: recorded unverifiable, never flagged.
            notes.push({
                kind: "unverifiable-query",
                reason: resolved.reason,
                ...meta,
            });
            return;
        }

        const { record, note } = buildQueryRecord(resolved.sql, meta);
        if (record) {
            // Fix C: capture the params array (2nd arg) for parameterized query type-checking (DR-3).
            // Store as a simple [{type, value}] list on the record.
            if (paramsArg && paramsArg.type === "ArrayExpression") {
                record.paramsArray = paramsArg.elements.map((el) => {
                    const literal = literalValueOf(el);
                    if (literal) return { ...literal, source: "literal" };
                    if (el && el.type === "Identifier" && constLiterals.has(el.name)) {
                        return { ...constLiterals.get(el.name), source: "variable", name: el.name };
                    }
                    // The variable name lets CR-4 see which request-body key feeds which column.
                    if (el && el.type === "Identifier") return { type: "unknown", value: null, source: "dynamic", name: el.name };
                    return { type: "unknown", value: null, source: "dynamic" };
                });
            } else {
                record.paramsArray = [];
            }
            queries.push(record);
        }
        if (note) notes.push({ ...note, kind: note.kind, reason: note.kind });
    });

    return { queries, notes };
}

function parseExpressFile(filePath, displayPath) {
    const source = fs.readFileSync(filePath, "utf8");
    return parseExpressSource(source, displayPath || path.basename(filePath));
}

module.exports = {
    projectionOf,
    detectOrm,
    ormPackageOf,
    parseExpressSource,
    parseExpressFile,
    isQueryCall,
    resolveSqlArgument,
};
