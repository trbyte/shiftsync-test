"use strict";
/**
 * src/rules/xr1.js — XR-1, response-to-schema lineage (heuristic, static).
 *
 * The transitive chain  React field read -> Express handler -> SQL SELECT projection -> schema column:
 *
 *   For a call whose handler sends query rows directly (res.json(rows), res.json(result.rows), res.json(rows[0])),
 *   the fields the response can carry are the SELECT projection of that query (SELECT * expanded from the schema,
 *   aliases as Postgres returns them), plus the keys of any object literal the handler also sends (error bodies).
 *
 *   XR-1 fires when the frontend reads a field that is not in that set:
 *     - the field maps to a schema column the SELECT omits    (u.createdAt vs SELECT id, full_name)  -> SE-03
 *     - the field maps to no column of the queried tables     (p.discount vs SELECT * FROM products)
 *
 * Field names are related to column names with the camelCase / snake_case mapping (createdAt <-> created_at) —
 * the one place names are mapped for matching (TRD §7). Everything else is exact.
 *
 * Skip-with-note (D3): the backing SQL could not be parsed, a queried table is unknown (DR-1 reports it), or the
 * projection contains an expression Postgres names in a way not known statically (and the field is not otherwise
 * returned).
 */

const { formatTemplate } = require("../parsers/path-template");
const { matchKey, bestSuggestion, SUGGESTION_THRESHOLD } = require("../registry/normalize");
const { matchedRoute, queriesAt, sameFieldName, skipNote } = require("./contracts");

/** The response field set of the handler's query rows, or { reason } when it cannot be known. */
function responseFieldSet(registry, route) {
    const queries = queriesAt(registry, route, route.responseQueryLines || []);
    if (queries.some((q) => !q)) return { reason: "the SQL behind the response could not be parsed" };

    const names = new Set(route.returnsFields || []);
    const tables = [];
    let hasUnnamed = false;
    for (const query of queries) {
        const unknown = query.tableRefs.find((table) => !registry.hasTable(table));
        if (unknown) return { reason: `table '${unknown}' is not in the schema` };
        for (const table of query.tableRefs) if (!tables.includes(table)) tables.push(table);
        for (const entry of query.projection || []) {
            if (entry.name) names.add(entry.name);
            else if (entry.unnamed) hasUnnamed = true;
            else if ("star" in entry) {
                const starTables = entry.star ? [registry.resolveAlias(entry.star, query.aliasMap)] : query.tableRefs;
                for (const table of starTables) {
                    if (!registry.hasTable(table)) return { reason: `table '${table}' is not in the schema` };
                    registry.columnNamesOf(table).forEach((name) => names.add(name));
                }
            }
        }
    }
    return { names: [...names], tables, hasUnnamed, queries };
}

/** The schema column a JSON field name refers to, among the queried tables. */
function columnFor(registry, tables, field) {
    for (const table of tables) {
        const column = registry.getTable(table).columns.find((col) => sameFieldName(field, col.name));
        if (column) return { table: registry.getTable(table).name, column: column.name };
    }
    return null;
}

function runXr1(registry) {
    const findings = [];
    const notes = [];

    for (const call of registry.calls) {
        if (!call.resolvable || !call.consumesResolved || !(call.consumesResponseFields || []).length) continue;
        const route = matchedRoute(registry, call);
        if (!route || route.responseKind !== "query-result") continue;

        const set = responseFieldSet(registry, route);
        if (set.reason) {
            notes.push(skipNote("unresolved-response-shape", call, route, set.reason));
            continue;
        }

        const queryAt = set.queries.map((q) => `${q.sourceFile}:${q.line}`).join(", ");
        let skippedUnnamed = false;
        for (const field of call.consumesResponseFields) {
            if (set.names.some((name) => sameFieldName(field, name))) continue;
            if (set.hasUnnamed) {
                // An unnamed expression column might be this field: not knowable, so never a finding.
                skippedUnnamed = true;
                continue;
            }

            const target = columnFor(registry, set.tables, field);
            const folded = set.names.find((name) => name !== field && matchKey(name) === matchKey(field));
            let message;
            if (folded) {
                message = `Response field '${field}' is returned as '${folded}': Postgres folds an unquoted alias to lowercase (quote it: AS "${field}")`;
            } else if (target) {
                message = `Response field '${field}' maps to ${target.table}.${target.column}, which the query (${queryAt}) does not return`;
            } else {
                message = `Response field '${field}' matches no column of ${set.tables.join(", ")} and is not returned by the query (${queryAt})`;
            }
            const suggestion = folded ? null : bestSuggestion(field, set.names, SUGGESTION_THRESHOLD);

            findings.push({
                rule: "XR-1",
                severity: "warning",
                message,
                method: call.method,
                path: formatTemplate(call.pathTemplate),
                field,
                table: target ? target.table : set.tables.length === 1 ? registry.getTable(set.tables[0]).name : null,
                column: target ? target.column : null,
                targetColumn: target ? target.column : null,
                suggestion: folded || (suggestion ? suggestion.candidate : null),
                similarity: suggestion && !folded ? Number(suggestion.similarity.toFixed(4)) : null,
                handlerFile: route.sourceFile,
                handlerLine: route.line,
                lineage: [
                    `React (${call.sourceFile}:${call.line}): ${field}`,
                    `Express (${route.sourceFile}:${route.line}): ${route.method} ${formatTemplate(route.pathTemplate)}`,
                    `PostgreSQL (${queryAt}): ${target ? `${target.table}.${target.column} not selected` : "no such column"}`,
                ],
                sourceFile: call.sourceFile,
                line: call.line,
            });
        }
        if (skippedUnnamed) {
            notes.push(skipNote("unresolved-response-shape", call, route, "the SELECT has an unnamed expression column"));
        }
    }

    return { findings, notes };
}

module.exports = { runXr1, responseFieldSet };
