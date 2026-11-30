"use strict";
/**
 * rules/client-server.js — React ⇄ Express Handshake Predicates (TRD §4.1, §6.1, §6.2).
 *
 * Enforces:
 *   CR-1: Endpoint existence (404)
 *   CR-2: HTTP method parity
 *   CR-3: Route parameter drift
 */

const { routeMatchesCall, formatTemplate, tokensEqual, methodServes } = require("../parsers/path-template");
const { canon } = require("../registry/normalize");

const GATEWAY_TOKENS = new Set(["api", "v1", "v2", "v3", "rest", "app"]);

function isGatewaySegment(seg) {
    if (seg.kind !== "literal") return false;
    return GATEWAY_TOKENS.has(seg.value.toLowerCase());
}

/**
 * Score structural similarity for detecting CR-3 (Route parameter drift).
 * Returns match info only if the non-gateway resource segments match but parameter
 * count or position differs.
 */
function getStructuralDriftMatch(callTemplate, routeTemplate) {
    return alignedDriftMatch(callTemplate, routeTemplate);
}

/**
 * Same as getStructuralDriftMatch, but for a call whose base URL is unknown the base may have contributed leading
 * route segments (for example /api), so the call is also aligned against each suffix of the route.
 */
function driftMatchForCall(call, routeTemplate, route = {}) {
    const direct = alignedDriftMatch(call.pathTemplate, routeTemplate);
    if (direct) return direct;
    if (route.prefixUnknown) {
        // The route's own prefix is unknown: align it against each suffix of the call instead.
        for (let k = 1; k < call.pathTemplate.length; k++) {
            const drift = alignedDriftMatch(call.pathTemplate.slice(k), routeTemplate);
            if (drift) return drift;
        }
    }
    if (!call.prefixUnknown) return null;
    for (let k = 1; k < routeTemplate.length; k++) {
        const drift = alignedDriftMatch(call.pathTemplate, routeTemplate.slice(k));
        if (drift) return drift;
    }
    return null;
}

/**
 * A catch-all route ("*", "/api/*", "(.*)"): only a splat, after at most gateway segments. It is usually a SPA
 * fallback (sendFile index.html) or a 404 handler, so a call it alone answers is neither confirmed nor flagged:
 * it is skipped with a note (Run E3). Specific routes are matched first.
 */
function isCatchAll(route) {
    const t = route.pathTemplate || [];
    if (!t.length || t[t.length - 1].kind !== "splat") return false;
    return t.slice(0, -1).every((seg) => isGatewaySegment(seg));
}

/** A call for a file ("/config.json", "/locales/en/translation.json"): a static asset, not an API route (Run E3). */
const STATIC_FILE_RE = /\.(json|txt|xml|csv|svg|png|jpe?g|gif|webp|avif|ico|html?|md|js|mjs|css|map|woff2?|ttf|wasm|pdf|ya?ml|webmanifest)$/i;
function isStaticAssetCall(call) {
    const last = (call.pathTemplate || [])[call.pathTemplate.length - 1];
    return Boolean(last && last.kind === "literal" && STATIC_FILE_RE.test(last.value));
}

function alignedDriftMatch(callTemplate, routeTemplate) {
    if (!callTemplate.length || !routeTemplate.length) return null;

    let i = 0;
    let sharedResourceLiterals = 0;
    const minLen = Math.min(callTemplate.length, routeTemplate.length);

    while (i < minLen) {
        const segA = callTemplate[i];
        const segB = routeTemplate[i];

        if (segA.kind === "literal" && segB.kind === "literal") {
            const tokA = canon(segA.value, { plural: true });
            const tokB = canon(segB.value, { plural: true });
            if (tokensEqual(tokA, tokB)) {
                if (!isGatewaySegment(segA)) {
                    sharedResourceLiterals++;
                }
                i++;
                continue;
            } else {
                // Differing literal resources (e.g. /api/ghosts vs /api/health) -> NOT parameter drift!
                return null;
            }
        }

        // A splat route ("/files/*") takes the rest of any path, so it never shows drift.
        if (segB.kind === "splat") return null;

        // A route param accepts both a call param and a concrete call literal (/api/users/5).
        if (segB.kind === "param") {
            i++;
            continue;
        }

        // Position drift: the call has a dynamic segment where the route has a fixed one
        if (sharedResourceLiterals >= 1) {
            return {
                matchedSegments: i,
                driftKind: "position-drift",
                sharedResourceLiterals,
            };
        }
        return null;
    }

    // Segment count drift: shared non-gateway resources match, but lengths differ
    if (sharedResourceLiterals >= 1 && callTemplate.length !== routeTemplate.length) {
        return {
            matchedSegments: minLen,
            driftKind: "segment-count-drift",
            sharedResourceLiterals,
        };
    }

    return null;
}

/**
 * Evaluate all Client-Server contract rules over the Registry.
 *
 * @param {Registry} registry
 * @returns {{ findings: Array, notes: Array }}
 */
function runClientServerRules(registry) {
    const findings = [];
    const notes = [];

    const routes = registry.routes.filter((route) => !isCatchAll(route));
    const catchAlls = registry.routes.filter(isCatchAll);

    for (const call of registry.calls) {
        if (!call.resolvable) continue;

        // 1. Check exact handshake (Method matches AND Template matches)
        const exactMatch = routes.find(
            (route) => methodServes(route.method, call.method) && routeMatchesCall(route, call),
        );

        if (exactMatch) {
            // Handshake holds!
            continue;
        }

        const fallback = catchAlls.find((route) => methodServes(route.method, call.method) && routeMatchesCall(route, call));
        if (fallback) {
            notes.push({
                kind: "catch-all-route-skip",
                detail: `${call.method} ${formatTemplate(call.pathTemplate)} — only the catch-all route ${fallback.method} ${formatTemplate(fallback.pathTemplate)} answers it (not checked)`,
                sourceFile: call.sourceFile,
                line: call.line,
            });
            continue;
        }

        // Run E5: the call falls inside the scope of a route file that could not be parsed. The route it needs may be
        // in that file, so no CR-1/2/3 is claimed; the note keeps it visible.
        const opaque = (registry.opaqueRouteScopes || []).find((scope) => routeMatchesCall(scope, call));
        if (opaque) {
            notes.push({
                kind: "unparsed-route-file-skip",
                detail: `${call.method} ${formatTemplate(call.pathTemplate)} — may be served by ${opaque.sourceFile}, which could not be parsed (not checked)`,
                sourceFile: call.sourceFile,
                line: call.line,
            });
            continue;
        }

        // 2. Check CR-2 (HTTP Method Parity)
        // Same path template, but differing HTTP method
        const pathMatches = routes.filter((route) => routeMatchesCall(route, call));

        if (pathMatches.length > 0) {
            const availableMethods = Array.from(new Set(pathMatches.map((r) => r.method)));
            findings.push({
                rule: "CR-2",
                severity: "error",
                message: `HTTP method mismatch — route exists for ${availableMethods.join("/")}, but frontend sent ${call.method}`,
                path: formatTemplate(call.pathTemplate),
                method: call.method,
                expectedMethods: availableMethods,
                sourceFile: call.sourceFile,
                line: call.line,
            });
            continue;
        }

        // 3. Check CR-3 (Route Parameter Drift)
        // Non-gateway resource matches, but segment count or param position differs
        const candidates = [];
        for (const route of routes) {
            const drift = driftMatchForCall(call, route.pathTemplate, route);
            if (drift) {
                candidates.push({ route, ...drift });
            }
        }

        if (candidates.length > 0) {
            // Sort candidates by most matched segments and method match preference
            candidates.sort((a, b) => {
                if (b.matchedSegments !== a.matchedSegments) {
                    return b.matchedSegments - a.matchedSegments;
                }
                if (a.route.method === call.method && b.route.method !== call.method) return -1;
                if (b.route.method === call.method && a.route.method !== call.method) return 1;
                return 0;
            });

            const bestCandidate = candidates[0].route;
            findings.push({
                rule: "CR-3",
                severity: "error",
                message: `Route parameter drift — path structure differs from backend route ${bestCandidate.method} ${formatTemplate(bestCandidate.pathTemplate)}`,
                path: formatTemplate(call.pathTemplate),
                expectedPath: formatTemplate(bestCandidate.pathTemplate),
                method: call.method,
                sourceFile: call.sourceFile,
                line: call.line,
            });
            continue;
        }

        if (isStaticAssetCall(call)) {
            notes.push({
                kind: "static-asset-skip",
                detail: `${call.method} ${formatTemplate(call.pathTemplate)} — a file path, likely a static asset served outside the routes (not checked)`,
                sourceFile: call.sourceFile,
                line: call.line,
            });
            continue;
        }

        // 4. CR-1 (Endpoint existence / 404)
        // No route matches template or resource
        findings.push({
            rule: "CR-1",
            severity: "error",
            message: `Endpoint not found (404) — no matching backend route for ${call.method} ${formatTemplate(call.pathTemplate)}`,
            path: formatTemplate(call.pathTemplate),
            method: call.method,
            sourceFile: call.sourceFile,
            line: call.line,
        });
    }

    return { findings, notes };
}

function runCr1(registry) {
    return {
        findings: runClientServerRules(registry).findings.filter((f) => f.rule === "CR-1"),
        notes: [],
    };
}

function runCr2(registry) {
    return {
        findings: runClientServerRules(registry).findings.filter((f) => f.rule === "CR-2"),
        notes: [],
    };
}

function runCr3(registry) {
    return {
        findings: runClientServerRules(registry).findings.filter((f) => f.rule === "CR-3"),
        notes: [],
    };
}

module.exports = {
    runClientServerRules,
    runCr1,
    runCr2,
    runCr3,
    getStructuralDriftMatch,
    isCatchAll,
    isStaticAssetCall,
};
