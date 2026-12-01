"use strict";
/**
 * src/rules/cr5.js — CR-5, response field contract (heuristic, static).
 *
 * Fires when the frontend reads a response field the handler never returns, comparing the frontend's
 * consumesResponseFields with the keys of the handler's res.json({...}) object literals (exact names: JSON keys are
 * case-sensitive). It fires whether or not a similar name exists; a Jaro-Winkler >= 0.85 match is only attached as
 * the "did you mean".
 *
 * Runs only when every response of the handler is an object literal. Other shapes:
 *   query rows sent directly (res.json(rows))  -> XR-1 checks them against the SELECT projection (no double report)
 *   anything else (helper result, handler in another file, no JSON body) -> skip-with-note (D3)
 * Frontend reads that are not fully visible (consumesResolved: false) were already skipped with a note in B1.
 */

const { formatTemplate } = require("../parsers/path-template");
const { bestSuggestion, SUGGESTION_THRESHOLD } = require("../registry/normalize");
const { matchedRoute, skipNote } = require("./contracts");

function runCr5(registry) {
    const findings = [];
    const notes = [];

    for (const call of registry.calls) {
        if (!call.resolvable || !call.consumesResolved || !(call.consumesResponseFields || []).length) continue;
        const route = matchedRoute(registry, call);
        if (!route) continue;

        if (route.responseKind === "query-result") continue; // XR-1's lineage
        if (route.responseKind !== "object") {
            const reason =
                route.responseKind === "none" ? "the handler sends no JSON body" : route.responseUnresolvedReason || "unknown";
            notes.push(skipNote("unresolved-response-shape", call, route, reason));
            continue;
        }

        const returned = route.returnsFields || [];
        const available = new Set(returned);
        for (const field of call.consumesResponseFields) {
            if (available.has(field)) continue;
            const suggestion = bestSuggestion(field, returned, SUGGESTION_THRESHOLD);
            findings.push({
                rule: "CR-5",
                severity: "warning",
                message: `Response field '${field}' is never returned by the handler (${route.sourceFile}:${route.line} returns ${
                    returned.length ? returned.join(", ") : "no fields"
                })`,
                method: call.method,
                path: formatTemplate(call.pathTemplate),
                field,
                returnedFields: returned.slice(),
                suggestion: suggestion ? suggestion.candidate : null,
                similarity: suggestion ? Number(suggestion.similarity.toFixed(4)) : null,
                handlerFile: route.sourceFile,
                handlerLine: route.line,
                sourceFile: call.sourceFile,
                line: call.line,
            });
        }
    }

    return { findings, notes };
}

module.exports = { runCr5 };
