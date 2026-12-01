"use strict";
/**
 * rules/finding.js — the Finding record (TRD §5) and its certainty tag (TRD §4.4, Table 4).
 *
 *   Finding {
 *     rule:       "CR-1".."CR-5" | "DR-1".."DR-4" | "XR-1"
 *     severity:   "error" | "warning"            presentation + exit code (exit 1 only on an error)
 *     certainty:  "deterministic" | "heuristic"  metrics split only; never derived from severity
 *     message:    string
 *     sourceFile: string, line: number           where the developer fixes it
 *
 *     // route rules (CR-*)
 *     method?:     "GET" | "POST" | ...          the frontend call's method
 *     path?:       string                        the frontend call's path, e.g. /api/users/:id
 *     expectedMethods?: string[], expectedPath?: string
 *
 *     // field rules (CR-4, CR-5, XR-1)
 *     field?:      string                        request body key or response field name
 *     kind?:       "unread-key" | "missing-required-key"   (CR-4)
 *     handlerFile?: string, handlerLine?: number the Express handler the call reaches (sent to the AI on demand)
 *     lineage?:    string[]                      XR-1: React -> Express -> PostgreSQL
 *
 *     // database rules (DR-*, XR-1)
 *     table?:      string | null, column?: string | null
 *     suggestion?: string | null, similarity?: number | null   Jaro-Winkler "did you mean" (never fires a finding)
 *
 *     // DR-3 type info
 *     columnType?: "numeric" | "boolean" | "uuid" | "text"
 *     valueType?:  "numeric" | "boolean" | "string"
 *     value?:      the offending value; valueSource?: "sql-literal" | "param-literal" | "param-variable"
 *   }
 *
 * Severity and certainty are separate axes: DR-3 on a hardcoded literal is an error AND heuristic.
 */

const CERTAINTY = Object.freeze({
    "CR-1": "deterministic",
    "CR-2": "deterministic",
    "CR-3": "deterministic",
    "DR-1": "deterministic",
    "DR-2": "deterministic",
    "DR-4": "deterministic",
    "DR-3": "heuristic",
    "CR-4": "heuristic",
    "CR-5": "heuristic",
    "XR-1": "heuristic",
});

/** Adds the certainty tag from the rule. Severity is left exactly as the rule set it. */
function tagFinding(finding) {
    if (finding.certainty === undefined) {
        Object.defineProperty(finding, "certainty", {
            value: CERTAINTY[finding.rule] || "heuristic",
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    return finding;
}

/** CLI exit code (TRD §4.4): 1 only when at least one error-severity finding exists. Warnings are advisory. */
function exitCodeFor(findings) {
    return (findings || []).some((f) => f.severity !== "warning") ? 1 : 0;
}

module.exports = { CERTAINTY, tagFinding, exitCodeFor };
