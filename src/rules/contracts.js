"use strict";
/**
 * rules/contracts.js — shared lookups for the field-contract rules (CR-4, CR-5, XR-1).
 */

const { routeMatchesCall, formatTemplate, methodServes } = require("../parsers/path-template");
const { canon } = require("../registry/normalize");
const { isCatchAll } = require("./client-server");

/**
 * The backend route a call reaches: same method and a matching path template (TRD §6.1). A catch-all route
 * ("*", "/api/*") is not a contract: a call only it answers has no route here (Run E3).
 */
function matchedRoute(registry, call) {
    return (
        registry.routes.find(
            (route) => !isCatchAll(route) && methodServes(route.method, call.method) && routeMatchesCall(route, call),
        ) || null
    );
}

/** Query records the handler executes at the given SQL lines (same file as the handler). */
function queriesAt(registry, route, lines) {
    return lines.map((line) => registry.queries.find((q) => q.sourceFile === route.sourceFile && q.line === line) || null);
}

/**
 * camelCase / snake_case equivalence (createdAt <-> created_at). Used ONLY by XR-1 to relate a JSON field name to a
 * column name; every other comparison is exact (TRD §7).
 */
function sameFieldName(a, b) {
    if (a === b) return true;
    const ta = canon(a);
    const tb = canon(b);
    return ta.length > 0 && ta.join("_") === tb.join("_");
}

/** A D3 skip note for a call whose contract could not be checked. */
function skipNote(kind, call, route, reason) {
    return {
        kind,
        reason,
        detail: `${call.method} ${formatTemplate(call.pathTemplate)} -> ${route.sourceFile}:${route.line}: ${reason}`,
        sourceFile: call.sourceFile,
        line: call.line,
    };
}

module.exports = { matchedRoute, queriesAt, sameFieldName, skipNote };
