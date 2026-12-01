"use strict";
/**
 * rules/dr3.js — DR-3, value/type incompatibility (heuristic, static).
 *
 * Checks a value written against a column (comparison, UPDATE SET, INSERT VALUES) against the column's type class:
 *
 *   numeric  INT, SERIAL, NUMERIC, REAL, ...
 *   boolean  BOOLEAN
 *   uuid     UUID        (its own class: never folded into text)
 *   text     TEXT, VARCHAR, CHAR, CITEXT
 *   (other types — dates, json, arrays, enums — are not checked: their literal formats are too varied to judge)
 *
 * Compatibility follows Postgres, so valid code is not flagged:
 *   - a quoted literal is "unknown" in Postgres and is parsed by the column's input function: '5' is a fine INT,
 *     'abc' is not; 'true' / 't' / 'yes' are fine BOOLEANs; a UUID needs the RFC-4122 form (case-insensitive).
 *   - a bare number or boolean against a text column fails in a comparison (no operator text = integer) but is fine
 *     in INSERT/UPDATE (assignment cast).
 *   - bound params ($1) are sent by node-postgres as text, so the JS value is checked as its string form.
 *
 * Where the value comes from sets the severity (TRD §4.4; severity and certainty are separate axes):
 *   hardcoded in the SQL, or a literal in the params array  -> error   (certain)
 *   a const in this file traced into the params array       -> warning (inferred)
 *   anything else (req.params.id, function arguments)       -> no finding (dynamic, unknowable)
 */

const NUMERIC_TYPES = new Set([
    "INT",
    "INT2",
    "INT4",
    "INT8",
    "INTEGER",
    "SMALLINT",
    "BIGINT",
    "SERIAL",
    "SERIAL4",
    "SERIAL8",
    "BIGSERIAL",
    "SMALLSERIAL",
    "NUMERIC",
    "DECIMAL",
    "REAL",
    "FLOAT",
    "FLOAT4",
    "FLOAT8",
    "DOUBLE",
    "DOUBLE PRECISION",
    "MONEY",
]);
const BOOLEAN_TYPES = new Set(["BOOLEAN", "BOOL"]);
const UUID_TYPES = new Set(["UUID"]);
const TEXT_TYPES = new Set(["TEXT", "VARCHAR", "CHAR", "CHARACTER", "CHARACTER VARYING", "CITEXT", "BPCHAR", "NAME"]);

/** RFC-4122 textual form, case-insensitive. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Other spellings Postgres's uuid_in also accepts (braces, no hyphens): valid code, so never flagged. */
const UUID_PG_ALT_RE = /^\{?[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\}?$/i;
const NUMERIC_TEXT_RE = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$|^\s*[+-]?(NaN|Infinity)\s*$/i;
const BOOLEAN_TEXT = new Set(["t", "true", "y", "yes", "on", "1", "f", "false", "n", "no", "off", "0"]);

function columnClass(colType) {
    if (!colType) return null;
    const upper = String(colType).toUpperCase().split("(")[0].trim();
    if (NUMERIC_TYPES.has(upper)) return "numeric";
    if (BOOLEAN_TYPES.has(upper)) return "boolean";
    if (UUID_TYPES.has(upper)) return "uuid";
    if (TEXT_TYPES.has(upper)) return "text";
    return null;
}

const isValidUuidText = (s) => UUID_RE.test(s) || UUID_PG_ALT_RE.test(s);

/** Can this text be read by the column's input function? */
function textFits(colClass, text) {
    switch (colClass) {
        case "numeric":
            return NUMERIC_TEXT_RE.test(text);
        case "boolean":
            return BOOLEAN_TEXT.has(String(text).trim().toLowerCase());
        case "uuid":
            return isValidUuidText(String(text).trim());
        default:
            return true;
    }
}

/**
 * The value at a SQL AST node: { valueType, value, source } or null when not statically known.
 *   source: "sql-literal" | "param-literal" | "param-variable"
 */
function valueAt(node, query) {
    if (!node || typeof node !== "object") return null;
    if (node.type === "number") return { valueType: "numeric", value: node.value, source: "sql-literal" };
    if (node.type === "bool") return { valueType: "boolean", value: node.value, source: "sql-literal" };
    if (node.type === "single_quote_string" || node.type === "string") {
        return { valueType: "string", value: node.value, source: "sql-literal" };
    }

    // $1 is rewritten to :p1 before parsing; trace it into the JS params array.
    if (node.type === "param" && query && Array.isArray(query.paramsArray)) {
        const match = String(node.value || "").match(/^p(\d+)$/i);
        if (!match) return null;
        const param = query.paramsArray[parseInt(match[1], 10) - 1];
        if (!param || !["string", "number", "boolean"].includes(param.type)) return null;
        if (param.source !== "literal" && param.source !== "variable") return null;
        // node-postgres sends every param as text.
        return {
            valueType: param.type === "number" ? "numeric" : param.type,
            value: param.value,
            source: param.source === "variable" ? "param-variable" : "param-literal",
            asText: true,
            name: param.name,
        };
    }

    return null;
}

/** Is this value accepted by a column of this class, in this context ("compare" | "assign")? */
function compatible(colClass, val, context) {
    if (val.asText || val.valueType === "string") return textFits(colClass, String(val.value));
    if (val.valueType === "numeric") {
        if (colClass === "numeric") return true;
        if (colClass === "text") return context === "assign"; // assignment cast int -> text exists
        return false; // boolean, uuid
    }
    if (val.valueType === "boolean") {
        if (colClass === "boolean") return true;
        if (colClass === "text") return context === "assign";
        return false; // numeric, uuid
    }
    return true;
}

function columnNameOf(node) {
    if (node === null || node === undefined) return null;
    if (typeof node === "string") return node;
    if (typeof node.value === "string") return node.value;
    if (node.expr) return columnNameOf(node.expr);
    if (node.column) return columnNameOf(node.column);
    return null;
}

function walkAst(node, visitor) {
    if (!node || typeof node !== "object") return;
    visitor(node);
    for (const key of Object.keys(node)) {
        if (Array.isArray(node[key])) node[key].forEach((child) => walkAst(child, visitor));
        else walkAst(node[key], visitor);
    }
}

function resolveTable(registry, query, tableAlias) {
    if (tableAlias) return registry.resolveAlias(tableAlias, query.aliasMap);
    if (query.tableRefs.length === 1) return query.tableRefs[0];
    return null; // unqualified column with several tables in scope: owner unknown, skip
}

function check(registry, query, colRef, valueNode, context, findings) {
    const val = valueAt(valueNode, query);
    if (!val) return;

    const columnName = columnNameOf(colRef.column || colRef);
    if (!columnName) return;
    const table = resolveTable(registry, query, colRef.table);
    if (!table || !registry.hasTable(table)) return;
    const columnDef = registry.lookupColumn(table, columnName);
    if (!columnDef) return; // DR-2 owns missing columns

    const colClass = columnClass(columnDef.type);
    if (!colClass || compatible(colClass, val, context)) return;

    const certain = val.source !== "param-variable";
    const where = {
        "sql-literal": "in the SQL",
        "param-literal": "as a bound parameter",
        "param-variable": `via '${val.name}' as a bound parameter`,
    }[val.source];
    const shown = typeof val.value === "string" ? `'${val.value}'` : String(val.value);

    findings.push({
        rule: "DR-3",
        severity: certain ? "error" : "warning",
        message: `Type mismatch — ${shown} (${val.valueType}, ${where}) is not a valid ${colClass} for column '${columnName}' (${columnDef.type})`,
        table: registry.getTable(table).name,
        column: columnName,
        columnType: colClass,
        valueType: val.valueType,
        value: val.value,
        valueSource: val.source,
        sourceFile: query.sourceFile,
        line: query.line,
    });
}

function runDr3(registry) {
    const findings = [];
    const notes = [];

    for (const query of registry.queries) {
        if (!query.resolvable || !query.ast) continue;

        walkAst(query.ast, (node) => {
            // 1. Comparisons (WHERE, JOIN ON, HAVING)
            if (node.type === "binary_expr") {
                if (node.left && node.left.type === "column_ref") check(registry, query, node.left, node.right, "compare", findings);
                else if (node.right && node.right.type === "column_ref") {
                    check(registry, query, node.right, node.left, "compare", findings);
                }
            }

            // 2. UPDATE ... SET col = value
            if (node.type === "update" && Array.isArray(node.set)) {
                for (const setNode of node.set) {
                    if (setNode.column && setNode.value) check(registry, query, setNode, setNode.value, "assign", findings);
                }
            }

            // 3. INSERT ... VALUES (...)
            if (node.type === "insert" && node.values && Array.isArray(node.values.values)) {
                let colNames = query.insertCols;
                if (colNames.length === 0) {
                    const table = registry.getTable(query.tableRefs[0]);
                    if (table) colNames = table.columns.map((c) => c.name);
                }
                for (const row of node.values.values) {
                    if (row.type !== "expr_list" || !Array.isArray(row.value)) continue;
                    for (let i = 0; i < Math.min(colNames.length, row.value.length); i++) {
                        const colRef = { column: colNames[i], table: query.tableRefs[0] };
                        check(registry, query, colRef, row.value[i], "assign", findings);
                    }
                }
            }
        });
    }

    return { findings, notes };
}

module.exports = { runDr3, columnClass, textFits, UUID_RE };
