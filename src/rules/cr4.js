"use strict";
/**
 * src/rules/cr4.js — CR-4, request body contract (heuristic, static).
 *
 * For each frontend call and the route it reaches:
 *
 *   1. Payload on GET / DELETE: the request carries a body the method does not use.
 *   2. Unread key: the frontend sends a key the handler never reads from req.body (primary signal).
 *      A Jaro-Winkler >= 0.85 match among the read keys the frontend did not send is attached as the
 *      "did you mean" (nmae -> name). The suggestion never decides whether the finding fires.
 *   3. Missing required key: the frontend omits a key the handler requires. "Required" needs evidence:
 *        - the handler visibly rejects the request without it (if (!key) return res.status(400) / throw), or
 *        - the key feeds an INSERT into a NOT NULL column with no default and no identity.
 *      A bare destructure without a default proves nothing. A key with a default is never required.
 *      When the missing key is the suggestion of an unread key (a typo), it is reported once, on the typo.
 *
 * Skip-with-note (D3): the frontend payload's keys are unknowable, or the handler's body contract is unresolved
 * (const body = req.body, spread, helper, handler in another file). No partial key set is ever compared.
 */

const { formatTemplate } = require("../parsers/path-template");
const { bestSuggestion, SUGGESTION_THRESHOLD } = require("../registry/normalize");
const { matchedRoute, queriesAt, skipNote } = require("./contracts");

const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);

/** Body keys whose value lands in a NOT NULL, no-default, non-identity column of an INSERT in the handler. */
function notNullBackedKeys(registry, route) {
    const required = new Map(); // key -> "table.column"
    for (const query of queriesAt(registry, route, route.handlerQueryLines || [])) {
        if (!query || query.operation !== "INSERT" || !query.ast) continue;
        const rows = query.ast.values && Array.isArray(query.ast.values.values) ? query.ast.values.values : null;
        if (!rows || rows.length !== 1 || !Array.isArray(rows[0].value)) continue;
        const table = query.tableRefs[0];
        rows[0].value.forEach((expr, i) => {
            const columnName = query.insertCols[i];
            if (!columnName || !expr || expr.type !== "param") return;
            const match = String(expr.value || "").match(/^p(\d+)$/i);
            const param = match ? query.paramsArray[parseInt(match[1], 10) - 1] : null;
            const key = param && param.name ? route.bodyKeyVars[param.name] : undefined;
            if (key === undefined) return;
            const column = registry.lookupColumn(table, columnName);
            if (column && !column.nullable && !column.hasDefault && !column.isIdentity) {
                required.set(key, `${registry.getTable(table).name}.${column.name}`);
            }
        });
    }
    return required;
}

function runCr4(registry) {
    const findings = [];
    const notes = [];

    for (const call of registry.calls) {
        if (!call.resolvable) continue;
        const route = matchedRoute(registry, call);
        if (!route) continue; // CR-1/2/3 own unmatched calls
        const base = {
            rule: "CR-4",
            severity: "warning",
            method: call.method,
            path: formatTemplate(call.pathTemplate),
            handlerFile: route.sourceFile,
            handlerLine: route.line,
            sourceFile: call.sourceFile,
            line: call.line,
        };

        // 1. GET and DELETE calls do not carry request bodies.
        if (call.method === "GET" || call.method === "DELETE") {
            if (call.sendsBodyKeys && call.sendsBodyKeys.length > 0) {
                findings.push({
                    ...base,
                    message: `Unexpected request payload sent on ${call.method} call to ${formatTemplate(route.pathTemplate)}`,
                    fields: call.sendsBodyKeys.slice(),
                });
            }
            continue;
        }
        if (!BODY_METHODS.has(call.method)) continue;

        if (call.sendsBodyResolved === false) {
            notes.push(skipNote("unresolved-request-body", call, route, "the request payload's keys are not statically known"));
            continue;
        }
        if (route.bodyContract !== "resolved") {
            notes.push(skipNote("unresolved-body-contract", call, route, route.bodyUnresolvedReason || "unknown"));
            continue;
        }

        const sent = call.sendsBodyKeys || [];
        const read = new Set(route.readBodyKeys || []);
        const optional = new Set(route.optionalBodyKeys || []);
        const required = new Map();
        for (const key of route.validatedBodyKeys || []) required.set(key, "the handler rejects the request without it");
        for (const [key, column] of notNullBackedKeys(registry, route)) {
            if (!optional.has(key) && !required.has(key)) required.set(key, `it is inserted into NOT NULL column ${column}`);
        }
        const missing = new Set([...required.keys()].filter((key) => !sent.includes(key)));
        const notSent = (route.readBodyKeys || []).filter((key) => !sent.includes(key));
        const handler = `${route.sourceFile}:${route.line}`;

        // 2. Keys the handler never reads.
        for (const key of sent) {
            if (read.has(key)) continue;
            const suggestion = bestSuggestion(key, notSent, SUGGESTION_THRESHOLD);
            const foldsMissing = suggestion && missing.has(suggestion.candidate);
            if (foldsMissing) missing.delete(suggestion.candidate);
            findings.push({
                ...base,
                message:
                    `Request body key '${key}' is never read by the handler (${handler})` +
                    (foldsMissing ? `; the handler requires '${suggestion.candidate}', which is not sent` : ""),
                field: key,
                kind: "unread-key",
                suggestion: suggestion ? suggestion.candidate : null,
                similarity: suggestion ? Number(suggestion.similarity.toFixed(4)) : null,
            });
        }

        // 3. Required keys the frontend never sends.
        for (const key of missing) {
            findings.push({
                ...base,
                message: `Request body omits required key '${key}' (${required.get(key)}; ${handler})`,
                field: key,
                kind: "missing-required-key",
                suggestion: null,
                similarity: null,
            });
        }
    }

    return { findings, notes };
}

module.exports = { runCr4, notNullBackedKeys };
