"use strict";
/**
 * parsers/path-template.js — Canonical Segment Representation & Template Matcher (TRD §5.1, §6.1).
 *
 * A path template is an ordered array of segments:
 *   segment := { kind: "literal", value: "users" }
 *            | { kind: "param", name: "id" }
 *            | { kind: "splat" }          backend routes only: Express "*" / "*name", matches zero or more segments
 *   pathTemplate := [ segment, ... ]
 */


/**
 * Compare two arrays of canonical string tokens for equality.
 */
function tokensEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/**
 * Split a raw path string (e.g. "/api/users/:id") into clean non-empty segment strings.
 */
function splitRawSegments(pathStr) {
    if (!pathStr || typeof pathStr !== "string") return [];
    // Strip query parameters or trailing hash if present in client calls
    const clean = pathStr.split("?")[0].split("#")[0].trim();
    return clean
        .split("/")
        .map((s) => s.trim())
        .filter(Boolean);
}

/**
 * Convert a clean Express-style route path (e.g. "/api/users/:id") into segment[].
 */
function parseExpressPath(pathStr) {
    const parts = splitRawSegments(pathStr);
    return parts.map((part) => {
        if (part.startsWith(":")) {
            return { kind: "param", name: part.slice(1) };
        }
        return { kind: "literal", value: part };
    });
}

/** Characters that make an Express path segment a pattern rather than a fixed name (Express 4 path-to-regexp). */
const PATTERN_CHARS = /[()*+?[\]{}|\\]/;
const MAX_VARIANTS = 8;

/**
 * Every concrete path an Express route path stands for (Run E), so an optional part registers both shapes:
 *   "/api/docs/:id?"       -> ["/api/docs/:id", "/api/docs"]          (Express 4 optional param)
 *   "/users{/:id}"         -> ["/users/:id", "/users"]                 (Express 5 optional group)
 * Anything else is returned as-is. Capped at MAX_VARIANTS.
 */
function expandRoutePath(pathStr) {
    if (typeof pathStr !== "string") return [];
    let variants = [pathStr];
    // Express 5 optional groups {...} (not nested).
    for (let guard = 0; guard < 4 && variants.some((v) => /\{[^{}]*\}/.test(v)); guard++) {
        variants = variants.flatMap((v) => {
            const m = /\{([^{}]*)\}/.exec(v);
            if (!m) return [v];
            return [v.slice(0, m.index) + m[1] + v.slice(m.index + m[0].length), v.slice(0, m.index) + v.slice(m.index + m[0].length)];
        });
    }
    // Express 4 optional params: a segment ":name?" may be absent.
    variants = variants.flatMap((v) => {
        const parts = v.split("/");
        let out = [[]];
        for (const part of parts) {
            const optional = /^:[A-Za-z0-9_$]+(\([^)]*\))?\?$/.test(part);
            out = out.flatMap((prefix) =>
                optional ? [prefix.concat(part.slice(0, -1)), prefix] : [prefix.concat(part)],
            );
        }
        return out.map((p) => p.join("/") || "/");
    });
    return [...new Set(variants)].slice(0, MAX_VARIANTS);
}

/**
 * Backend route path (one variant from expandRoutePath) -> segment[]. Like parseExpressPath, plus Express patterns:
 *   "*" or "*name"            -> splat (zero or more segments)
 *   ":id(\\d+)"               -> param id (the regex constraint is not modelled; any value matches)
 *   any other pattern segment -> param (matches any one segment: never a false 404)
 * Frontend URLs keep using parseExpressPath, where these characters have no special meaning.
 */
function parseRoutePath(pathStr) {
    return splitRawSegments(pathStr).map((part) => {
        if (part === "*" || /^\*[A-Za-z0-9_$]*$/.test(part) || part === "(.*)") return { kind: "splat" };
        if (part.startsWith(":")) {
            const name = /^:([A-Za-z0-9_$]+)/.exec(part);
            return { kind: "param", name: name ? name[1] : part.slice(1) };
        }
        if (PATTERN_CHARS.test(part)) return { kind: "param", name: part };
        return { kind: "literal", value: part };
    });
}

/**
 * Convert a React/JS template literal AST into segment[].
 *
 * For example: `/api/users/${id}`:
 *   quasis: ["/api/users/", ""]
 *   expressions: [Identifier("id")]
 */
function parseTemplateLiteralSegments(quasis, expressions) {
    const segments = [];

    for (let i = 0; i < quasis.length; i++) {
        const rawText = quasis[i].value ? quasis[i].value.cooked : "";
        const hasQueryOrHash = rawText.includes("?") || rawText.includes("#");

        // Take only the path portion prior to ? or #
        const pathPart = hasQueryOrHash ? rawText.split(/[?#]/)[0] : rawText;
        const rawParts = splitRawSegments(pathPart);

        for (const part of rawParts) {
            segments.push({ kind: "literal", value: part });
        }

        // If query string or hash has begun, break out: dynamic expressions after this are query params, not path params
        if (hasQueryOrHash) {
            break;
        }

        if (i < expressions.length) {
            const expr = expressions[i];
            let paramName = "param";
            if (expr.type === "Identifier") {
                paramName = expr.name;
            } else if (expr.type === "MemberExpression" && expr.property && expr.property.name) {
                paramName = expr.property.name;
            }
            segments.push({ kind: "param", name: paramName });
        }
    }

    return segments;
}

/**
 * Formal Handshake Predicate (TRD §6.1), asymmetric: A is the backend route, B is the frontend call.
 *
 * templateMatch(R, C) :=
 *   |R| = |C| AND for all i:
 *     R[i] is a param                                   (matches a call param ${id} AND a literal like 5 or abc-123)
 *     OR (R[i], C[i] both literals AND lower(R[i]) = lower(C[i]))   (Express routes are case-insensitive)
 *
 * A call param never matches a route literal: `${id}` might not be "me". No plural folding here (D5): /api/user does
 * not match /api/users, because that would hide a real 404. Plural similarity is used only for the CR-3 hint.
 */
function templateMatch(routeTemplate, callTemplate) {
    if (!Array.isArray(routeTemplate) || !Array.isArray(callTemplate)) return false;
    const splatAt = routeTemplate.findIndex((seg) => seg.kind === "splat");
    if (splatAt !== -1) {
        // "/api/files/*": the segments before the splat must match; the splat takes the rest (zero or more).
        // Segments after a splat ("/a/*/b") are not modelled: anything at or past the splat matches.
        if (callTemplate.length < splatAt) return false;
        return templateMatch(routeTemplate.slice(0, splatAt), callTemplate.slice(0, splatAt));
    }
    if (routeTemplate.length !== callTemplate.length) return false;

    for (let i = 0; i < routeTemplate.length; i++) {
        const route = routeTemplate[i];
        const call = callTemplate[i];
        if (route.kind === "param") continue;
        if (call.kind !== "literal") return false;
        if (String(route.value).toLowerCase() !== String(call.value).toLowerCase()) return false;
    }

    return true;
}

/**
 * A call whose base URL could not be resolved (`${API_URL}/items`, `${import.meta.env.VITE_API_URL}/items`) only
 * carries the path after the base. The base can only add leading segments (for example /api), so such a call matches
 * a route whose trailing segments match it.
 */
function routeMatchesCall(route, call) {
    const routeTemplate = route.pathTemplate || route;
    const callTemplate = call.pathTemplate || call;
    if (templateMatch(routeTemplate, callTemplate)) return true;
    // A route mounted under a prefix that could not be read statically (app.use(`/api/${v}`, r)) only carries the
    // path below that prefix, so a call matches when its trailing segments match (Run E2).
    if (route.prefixUnknown) {
        for (let k = 1; k <= callTemplate.length; k++) {
            if (templateMatch(routeTemplate, callTemplate.slice(k))) return true;
        }
        if (call.prefixUnknown && routeTemplate.length > callTemplate.length) {
            return templateMatch(routeTemplate.slice(routeTemplate.length - callTemplate.length), callTemplate);
        }
        return false;
    }
    if (!call.prefixUnknown) return false;
    if (routeTemplate.some((seg) => seg.kind === "splat")) {
        // Unknown base + splat route: any alignment that matches is a match.
        for (let k = 1; k < routeTemplate.length; k++) {
            if (routeTemplate[k - 1].kind === "splat") break;
            if (templateMatch(routeTemplate.slice(k), callTemplate)) return true;
        }
        return false;
    }
    if (routeTemplate.length <= callTemplate.length) return false;
    return templateMatch(routeTemplate.slice(routeTemplate.length - callTemplate.length), callTemplate);
}

/**
 * Whether a route registered for `routeMethod` answers a call sent with `callMethod`. Express answers HEAD with the
 * GET handler, and answers OPTIONS for any path it has a route for (Run E2).
 */
function methodServes(routeMethod, callMethod) {
    if (routeMethod === callMethod) return true;
    if (callMethod === "HEAD") return routeMethod === "GET";
    return callMethod === "OPTIONS";
}

/** Hosts that mean "our own backend, running locally" (TRD §3.2: everything else is an external API). */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);

/**
 * Classify a URL by its origin (Run C, Guard 3):
 *   { kind: "relative", path }             "/api/items"
 *   { kind: "local", path }                "http://localhost:5000/api/items" -> path "/api/items"
 *   { kind: "external", host }             "https://api.stripe.com/v1/charges": out of scope, never matched
 *   { kind: "unknown-host", path }         the host is a template expression (`http://${host}/api`): not a
 *                                          literal host, so it stays in scope with its origin stripped
 * `placeholder` marks template expressions inside the text (see react-calls.js).
 */
function classifyUrl(url, placeholder = "\u0000") {
    if (typeof url !== "string") return { kind: "relative", path: url };
    const match = /^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/?#]*)/i.exec(url);
    if (!match) return { kind: "relative", path: url };
    const path = url.slice(match[0].length) || "/";
    const authority = match[1].replace(/^[^@]*@/, ""); // drop user:pass@
    if (authority.includes(placeholder)) return { kind: "unknown-host", path };
    const host = (authority.startsWith("[") ? authority.slice(1, authority.indexOf("]")) : authority.replace(/:\d*$/, ""))
        .toLowerCase();
    if (LOCAL_HOSTS.has(host)) return { kind: "local", path };
    return { kind: "external", host };
}

/**
 * The path of a URL our frontend sends to our backend: "http://localhost:5000/api/items" -> "/api/items".
 * Relative paths are returned unchanged. An absolute URL to a non-local host returns null (external API, §3.2).
 */
function stripOrigin(url) {
    if (typeof url !== "string") return url;
    const origin = classifyUrl(url);
    return origin.kind === "external" ? null : origin.path;
}

/**
 * Combine prefix template and route template (resolving app.use mount prefixes).
 */
function combineTemplates(prefixTemplate, routeTemplate) {
    return [].concat(prefixTemplate || [], routeTemplate || []);
}

/**
 * Format a segment array back to a human-readable URI representation.
 */
function formatTemplate(template) {
    if (!Array.isArray(template) || template.length === 0) return "/";
    const parts = template.map((seg) => {
        if (seg.kind === "splat") return "*";
        return seg.kind === "param" ? `:${seg.name}` : seg.value;
    });
    return "/" + parts.join("/");
}

module.exports = {
    stripOrigin,
    classifyUrl,
    methodServes,
    routeMatchesCall,
    splitRawSegments,
    parseExpressPath,
    parseRoutePath,
    expandRoutePath,
    parseTemplateLiteralSegments,
    templateMatch,
    combineTemplates,
    formatTemplate,
    tokensEqual,
};
