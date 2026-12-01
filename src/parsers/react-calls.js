"use strict";
/**
 * parsers/react-calls.js — React / Frontend API call extraction via @babel/parser (TRD §5.2).
 *
 * Extracts Call records:
 *   Call {
 *     method: string,
 *     pathTemplate: segment[],         scheme/host and env base URLs stripped
 *     prefixUnknown: boolean,          true when a base URL (${API_URL}, import.meta.env.X) could not be resolved
 *     sendsBodyKeys: string[],         keys of fetch's `body` / axios's `data` only, never fetch options
 *     sendsBodyResolved: boolean,      false when the payload's key set is unknowable (spread, FormData, variable)
 *     consumesResponseFields: string[], top-level response fields the frontend reads (see analyzeConsumption)
 *     consumesResolved: boolean,       false when the response data escapes (D3): no partial set is recorded
 *     resolvable: boolean,
 *     sourceFile: string,
 *     line: number
 *   }
 */

const fs = require("fs");
const path = require("path");
const babelParser = require("@babel/parser");
const traverse = require("@babel/traverse").default || require("@babel/traverse");
const { parseExpressPath, classifyUrl } = require("./path-template");

const AXIOS_METHODS = {
    get: "GET",
    post: "POST",
    put: "PUT",
    patch: "PATCH",
    delete: "DELETE",
};
/** axios.post/put/patch(url, data, config) take the body as argument 2; axios.get/delete(url, config) only via config.data. */
const AXIOS_DATA_METHODS = new Set(["post", "put", "patch"]);

const isStringLiteral = (node) =>
    node && (node.type === "StringLiteral" || node.type === "Literal") && typeof node.value === "string";

function propName(prop) {
    if (!prop || (prop.type !== "ObjectProperty" && prop.type !== "Property") || prop.computed) return null;
    if (prop.key.type === "Identifier") return prop.key.name;
    if (prop.key.type === "StringLiteral" || prop.key.type === "Literal") return String(prop.key.value);
    return null;
}

function findProp(objNode, name) {
    if (!objNode || objNode.type !== "ObjectExpression") return null;
    return objNode.properties.find((p) => propName(p) === name) || null;
}

/** Follow an identifier to the object literal it was declared with (`const payload = { ... }`), else null. */
/** Strip TypeScript / grouping wrappers: x as T, x satisfies T, <T>x, x!, (x). */
function unwrapExpression(node) {
    let current = node;
    while (
        current &&
        (current.type === "TSAsExpression" ||
            current.type === "TSSatisfiesExpression" ||
            current.type === "TSTypeAssertion" ||
            current.type === "TSNonNullExpression" ||
            current.type === "ParenthesizedExpression")
    ) {
        current = current.expression;
    }
    return current;
}

function resolveObject(node, callPath) {
    node = unwrapExpression(node);
    if (!node) return null;
    if (node.type === "ObjectExpression") return node;
    if (node.type === "Identifier" && callPath) {
        const binding = callPath.scope.getBinding(node.name);
        const init = binding && binding.path.isVariableDeclarator() ? unwrapExpression(binding.path.node.init) : null;
        if (binding && binding.constant && init && init.type === "ObjectExpression") {
            return init;
        }
    }
    return null;
}

/** A value that is a plain string at build time: "x", `x`, or a const bound to one. Else null. */
function resolveStaticString(node, callPath, depth = 0) {
    if (!node || depth > 3) return null;
    if (isStringLiteral(node)) return node.value;
    if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
    if (node.type === "Identifier" && callPath) {
        const binding = callPath.scope.getBinding(node.name);
        if (binding && binding.constant && binding.path.isVariableDeclarator()) {
            return resolveStaticString(binding.path.node.init, callPath, depth + 1);
        }
    }
    return null;
}

const isJsonStringify = (node) =>
    node &&
    node.type === "CallExpression" &&
    node.callee &&
    node.callee.type === "MemberExpression" &&
    node.callee.object &&
    node.callee.object.name === "JSON" &&
    node.callee.property &&
    node.callee.property.name === "stringify";

/**
 * Keys of a request payload: { a, b }, JSON.stringify({ a, b }), or a const bound to an object literal.
 * Returns null when the key set is not knowable (spread, computed key, FormData, a variable from elsewhere).
 */
function payloadKeys(node, callPath) {
    if (!node) return null;
    if (isJsonStringify(node)) return payloadKeys(node.arguments[0], callPath);
    const obj = resolveObject(node, callPath);
    if (!obj) return null;
    const keys = [];
    for (const prop of obj.properties) {
        const name = propName(prop);
        if (name === null) return null; // spread or computed key: partial set, so unknown
        keys.push(name);
    }
    return keys;
}

/**
 * fetch(url, options): only options.body is the payload. headers/method/credentials/mode/signal never are.
 * @returns {{ keys: string[], resolved: boolean }}  resolved: false when the payload's keys are unknowable
 */
function fetchBody(optionsNode, callPath) {
    if (!optionsNode) return { keys: [], resolved: true };
    const options = resolveObject(optionsNode, callPath);
    if (!options) return { keys: [], resolved: false };
    if (options.properties.some((prop) => propName(prop) === null)) return { keys: [], resolved: false };
    const body = findProp(options, "body");
    if (!body) return { keys: [], resolved: true };
    const keys = payloadKeys(body.value, callPath);
    return keys ? { keys, resolved: true } : { keys: [], resolved: false };
}

/** axios data argument: absent -> no body; else its keys, or unresolved. */
function axiosBody(dataNode, callPath) {
    if (!dataNode) return { keys: [], resolved: true };
    const keys = payloadKeys(dataNode, callPath);
    return keys ? { keys, resolved: true } : { keys: [], resolved: false };
}

/**
 * Determine method from a fetch options object or an axios config object (literal or const-bound).
 * No options, or options with no method -> GET (the default). Returns null when the method cannot be known
 * statically (Run E2): a non-constant method value ({ method }), options that are not a readable object, or a spread
 * that may carry a method ({ ...defaults }). The call is then skipped with a note instead of being checked as a GET.
 */
function extractFetchMethod(optionsNode, callPath) {
    if (!optionsNode) return "GET";
    const options = resolveObject(optionsNode, callPath);
    if (!options) return null;
    const prop = options.properties.find((p) => (propName(p) || "").toLowerCase() === "method");
    if (prop) {
        const value = resolveStaticString(unwrapExpression(prop.value), callPath);
        return typeof value === "string" ? value.toUpperCase() : null;
    }
    if (options.properties.some((p) => p.type === "SpreadElement" || p.type === "SpreadProperty")) return null;
    return "GET";
}
/**
 * Response consumption (B1): which response fields does the frontend read?
 *
 * Two levels are traced from the call:
 *   response  the fetch Response / the axios response object
 *             fetch: res.json() -> data          axios: res.data / const { data } = res -> data
 *   data      the parsed body. Field reads on it are recorded: data.avatar -> avatar, data.user.name -> user,
 *             data.map(u => u.createdAt) -> createdAt, data[0].email -> email, const { a, b } = data -> a, b.
 *             Array / built-in members (length, map, filter, ...) are never recorded as fields.
 *
 * Promises are followed through await, .then(cb) (cb's parameter, and what cb returns flows to the next .then),
 * .catch() and .finally().
 *
 * D3 skip guard: if the data value escapes where its reads are not visible — passed to a helper (setUsers(data)),
 * spread, stored in an object or array, returned to the caller, given to a JSX prop, read with a computed key —
 * the call is marked consumesResolved: false and no partial field set is recorded.
 * A response object that is only returned or passed on (return fetch(...)) records nothing and is not a skip.
 */
const ARRAY_ELEMENT_CALLBACK = new Map([
    // method -> index of the element parameter in the callback
    ["map", 0],
    ["forEach", 0],
    ["filter", 0],
    ["find", 0],
    ["findLast", 0],
    ["findIndex", 0],
    ["findLastIndex", 0],
    ["some", 0],
    ["every", 0],
    ["flatMap", 0],
    ["sort", null], // comparator reads two elements; handled below
    ["toSorted", null],
    ["reduce", 1],
    ["reduceRight", 1],
]);
/** Methods whose result is still the same elements (an array of them, or one of them). */
const ARRAY_SAME_ELEMENTS = new Set([
    "filter",
    "find",
    "findLast",
    "slice",
    "sort",
    "toSorted",
    "reverse",
    "toReversed",
    "concat",
    "at",
]);
/** Array / object built-ins: reading them is not reading a response field. */
const BUILTIN_MEMBERS = new Set([
    "length",
    "map",
    "forEach",
    "filter",
    "find",
    "findLast",
    "findIndex",
    "findLastIndex",
    "some",
    "every",
    "flatMap",
    "flat",
    "reduce",
    "reduceRight",
    "includes",
    "indexOf",
    "lastIndexOf",
    "join",
    "slice",
    "splice",
    "sort",
    "toSorted",
    "reverse",
    "toReversed",
    "concat",
    "at",
    "keys",
    "values",
    "entries",
    "push",
    "pop",
    "shift",
    "unshift",
    "fill",
    "toString",
    "toLocaleString",
    "valueOf",
    "hasOwnProperty",
    "constructor",
]);
const HARMLESS_CALLS = new Set(["console", "Array.isArray", "JSON.stringify", "Boolean"]);
const FETCH_RESPONSE_PROPS_IGNORED = new Set([
    "ok",
    "status",
    "statusText",
    "headers",
    "url",
    "redirected",
    "type",
    "body",
    "bodyUsed",
    "clone",
    "text",
    "blob",
    "arrayBuffer",
    "formData",
]);

const isFunctionPath = (p) => p && (p.isArrowFunctionExpression() || p.isFunctionExpression());

function memberName(memberPath) {
    const node = memberPath.node;
    if (!node.computed) return node.property.type === "Identifier" ? node.property.name : null;
    if (node.property.type === "StringLiteral") return node.property.value;
    return null;
}

function calleeText(node) {
    if (node.type === "Identifier") return node.name;
    if (node.type === "MemberExpression" && node.object.type === "Identifier" && !node.computed) {
        return node.object.name === "console" ? "console" : `${node.object.name}.${node.property.name}`;
    }
    return null;
}

const isMember = (p) => p && (p.isMemberExpression() || p.isOptionalMemberExpression());
const isCall = (p) => p && (p.isCallExpression() || p.isOptionalCallExpression());

/**
 * If `path` is the value returned by a .then()/.catch() callback, the CallExpression path of that .then call
 * (its promise resolves to this value). Else null.
 */
function thenCallReturning(path) {
    let fn = null;
    if (path.parentPath && isFunctionPath(path.parentPath) && path.parentPath.node.body === path.node) fn = path.parentPath;
    else if (path.parentPath && path.parentPath.isReturnStatement()) fn = path.getFunctionParent();
    if (!fn || !isFunctionPath(fn)) return null;
    const call = fn.parentPath;
    if (!isCall(call) || call.node.arguments[0] !== fn.node) return null;
    const callee = call.get("callee");
    if (!isMember(callee) || !["then", "catch"].includes(memberName(callee))) return null;
    return call;
}

/** Paths that read a binding introduced by `idPath` (an Identifier in a declarator or a parameter). */
function referencesOf(idPath, state) {
    const binding = idPath.scope.getBinding(idPath.node.name);
    if (!binding) return [];
    if (!binding.constant) {
        state.fail("the value is reassigned");
        return [];
    }
    return binding.referencePaths;
}

/** Bind a pattern (declarator id or callback parameter) whose value is at `level`. */
function bindPattern(patternPath, level, state) {
    if (!patternPath || !patternPath.node) return;
    const node = patternPath.node;
    if (node.type === "AssignmentPattern") return bindPattern(patternPath.get("left"), level, state);
    if (node.type === "Identifier") {
        for (const ref of referencesOf(patternPath, state)) visit(ref, level, state);
        return;
    }
    if (node.type === "ObjectPattern") {
        for (const prop of patternPath.get("properties")) {
            if (prop.isRestElement()) {
                if (level === "data") state.fail("the response is destructured with a rest element");
                continue;
            }
            const key = prop.node.computed ? null : prop.node.key.name || prop.node.key.value;
            if (key === null || key === undefined) {
                if (level === "data") state.fail("the response is destructured with a computed key");
                continue;
            }
            if (level === "data") state.fields.add(String(key));
            else if (level === "axios" && key === "data") bindPattern(prop.get("value"), "data", state);
            // fetch Response / other axios response keys (status, headers): not response fields
        }
        return;
    }
    if (node.type === "ArrayPattern" && level === "data") {
        for (const el of patternPath.get("elements")) {
            if (!el.node) continue;
            if (el.isRestElement()) bindPattern(el.get("argument"), "data", state);
            else bindPattern(el, "data", state);
        }
        return;
    }
    if (level === "data") state.fail("the response is destructured in an unrecognised way");
}

/** Follow one use of a value at `level` ("fetch" | "axios" response, or "data"). */
function visit(path, level, state) {
    if (!path || state.seen.has(path.node)) return;
    state.seen.add(path.node);
    const parent = path.parentPath;
    if (!parent) return;

    // Promise plumbing, the same at every level.
    if (parent.isAwaitExpression()) return visit(parent, level, state);
    if (isMember(parent) && parent.node.object === path.node) {
        const name = memberName(parent);
        const call = isCall(parent.parentPath) && parent.parentPath.node.callee === parent.node ? parent.parentPath : null;
        if (call && (name === "then" || name === "catch" || name === "finally")) {
            if (name === "then") {
                const cb = call.get("arguments.0");
                if (isFunctionPath(cb)) bindPattern(cb.get("params.0"), level, state);
                else if (cb.node && level === "data") state.fail("the response is passed to a helper callback");
                return; // what the callback returns is followed by thenCallReturning()
            }
            return visit(call, level, state); // .catch()/.finally() resolve to the same value
        }
        if (level === "fetch") {
            if (name === "json" && call) return visit(call, "data", state);
            return; // ok, status, headers, text(), ...: not response fields
        }
        if (level === "axios") {
            if (name === "data") return visit(parent, "data", state);
            return; // status, headers, config: not response fields
        }
        return readData(parent, name, call, state);
    }

    const returnedTo = thenCallReturning(path);
    if (returnedTo) return visit(returnedTo, level, state);

    if (parent.isVariableDeclarator() && parent.node.init === path.node) {
        return bindPattern(parent.get("id"), level, state);
    }

    if (level !== "data") return; // a response object passed on or returned: its use is not visible, nothing recorded

    // ---- data level: anything below is either harmless or makes the field set unknowable ------------------------
    if (parent.isLogicalExpression()) {
        const { operator, left } = parent.node;
        if (operator === "||" || operator === "??" || left !== path.node) return visit(parent, level, state);
        return; // `data && ...`: the left side is only tested
    }
    if (parent.isConditionalExpression()) {
        if (parent.node.test === path.node) return;
        return visit(parent, level, state);
    }
    if (
        parent.isUnaryExpression() ||
        parent.isBinaryExpression() ||
        parent.isIfStatement() ||
        parent.isExpressionStatement() ||
        parent.isTemplateLiteral() ||
        (parent.isJSXExpressionContainer() && !parent.parentPath.isJSXAttribute())
    ) {
        return;
    }
    if (isCall(parent) && parent.node.callee !== path.node) {
        const name = calleeText(parent.node.callee);
        if (name && HARMLESS_CALLS.has(name)) return;
        return state.fail("the response data is passed to a helper");
    }
    if (parent.isReturnStatement() || (isFunctionPath(parent) && parent.node.body === path.node)) {
        return state.fail("the response data is returned to the caller");
    }
    if (parent.isSpreadElement() || parent.isJSXSpreadAttribute()) return state.fail("the response data is spread");
    return state.fail("the response data is stored or passed on");
}

/** A member read on the data value: data.x, data[0], data.map(cb), ... */
function readData(memberPath, name, call, state) {
    const node = memberPath.node;
    if (node.computed && name === null) {
        if (node.property.type === "NumericLiteral") return visit(memberPath, "data", state); // data[0]: an element
        return state.fail("the response is read with a computed key");
    }
    if (call && ARRAY_ELEMENT_CALLBACK.has(name)) {
        const cb = call.get("arguments.0");
        const index = ARRAY_ELEMENT_CALLBACK.get(name);
        if (isFunctionPath(cb)) {
            const params = index === null ? [0, 1] : [index];
            for (const i of params) bindPattern(cb.get(`params.${i}`), "data", state);
        } else if (cb.node) {
            return state.fail("the response elements are passed to a helper function");
        }
        if (ARRAY_SAME_ELEMENTS.has(name)) visit(call, "data", state);
        return;
    }
    if (ARRAY_SAME_ELEMENTS.has(name) && call) return visit(call, "data", state);
    if (BUILTIN_MEMBERS.has(name)) return;
    state.fields.add(name);
}

/**
 * Fields read from the response of the HTTP call at `callPath`.
 * @returns {{ fields: string[], resolved: boolean, reason: string|null }}
 */
function analyzeConsumption(callPath, client) {
    const state = {
        fields: new Set(),
        seen: new Set(),
        reason: null,
        fail(reason) {
            if (!this.reason) this.reason = reason;
        },
    };
    visit(callPath, client, state);
    if (state.reason) return { fields: [], resolved: false, reason: state.reason };
    return { fields: [...state.fields], resolved: true, reason: null };
}

/** Expressions accepted as one dynamic path segment: id, user.id, user?.id, encodeURIComponent(id), String(id). */
function isSegmentExpression(expr) {
    if (!expr) return false;
    if (expr.type === "Identifier" || expr.type === "MemberExpression" || expr.type === "OptionalMemberExpression") {
        return true;
    }
    return (
        expr.type === "CallExpression" &&
        expr.callee.type === "Identifier" &&
        ["encodeURIComponent", "String", "Number"].includes(expr.callee.name)
    );
}

function paramNameOf(expr) {
    if (!expr) return "param";
    if (expr.type === "Identifier") return expr.name;
    if ((expr.type === "MemberExpression" || expr.type === "OptionalMemberExpression") && expr.property) {
        return expr.property.name || "param";
    }
    if (expr.type === "CallExpression") return paramNameOf(expr.arguments[0]);
    return "param";
}

const PLACEHOLDER = (i) => `\u0000${i}\u0000`;
const PLACEHOLDER_RE = /\u0000(\d+)\u0000/;

/**
 * A template literal URL -> segment[].
 *   - A leading ${base} followed by "/" is a base URL: substituted when it is a static string, otherwise dropped and
 *     the call is marked prefixUnknown (${API_URL}, ${import.meta.env.VITE_API_URL}, ${process.env.REACT_APP_API_URL}).
 *   - Scheme and host are stripped (also when the host itself is an expression).
 *   - A segment holding an expression is a param, even when mixed with text (`items-${id}`).
 *   - Everything after ? or # is ignored.
 */
function resolveTemplateUrl(urlNode, callPath) {
    const quasis = urlNode.quasis.map((q) => q.value.cooked || "");
    const expressions = urlNode.expressions;
    let prefixUnknown = false;

    let text = "";
    for (let i = 0; i < quasis.length; i++) {
        text += quasis[i];
        if (i < expressions.length) text += PLACEHOLDER(i);
    }

    // Leading base URL.
    if (expressions.length > 0 && quasis[0] === "" && /^(\/|$)/.test(quasis[1] || "")) {
        const base = resolveStaticString(expressions[0], callPath);
        if (base !== null) {
            text = base.replace(/\/+$/, "") + text.slice(PLACEHOLDER(0).length);
        } else {
            prefixUnknown = true;
            text = text.slice(PLACEHOLDER(0).length);
        }
    }

    text = text.split(/[?#]/)[0];
    const origin = classifyUrl(text, "\u0000");
    if (origin.kind === "external") return { resolvable: false, reason: "external-url", host: origin.host };
    text = origin.path;
    if (!text || text === "/") return { resolvable: false, reason: "base-url-only" };

    const segments = [];
    for (const part of text.split("/")) {
        const seg = part.trim();
        if (!seg) continue;
        const placeholder = PLACEHOLDER_RE.exec(seg);
        if (!placeholder) {
            segments.push({ kind: "literal", value: seg });
            continue;
        }
        const expr = expressions[Number(placeholder[1])];
        if (!isSegmentExpression(expr)) return { resolvable: false, reason: "complex-template-expression" };
        segments.push({ kind: "param", name: paramNameOf(expr) });
    }

    return { resolvable: true, pathTemplate: segments, prefixUnknown };
}

/**
 * Resolve URL argument into { resolvable, pathTemplate?, prefixUnknown?, reason? }.
 */
function resolveUrlArgument(urlNode, callPath) {
    if (!urlNode) return { resolvable: false, reason: "no-url-argument" };

    if (isStringLiteral(urlNode)) {
        const origin = classifyUrl(urlNode.value);
        if (origin.kind === "external") return { resolvable: false, reason: "external-url", host: origin.host };
        return { resolvable: true, pathTemplate: parseExpressPath(origin.path), prefixUnknown: false };
    }

    if (urlNode.type === "TemplateLiteral") return resolveTemplateUrl(urlNode, callPath);

    if (urlNode.type === "BinaryExpression") {
        return { resolvable: false, reason: "concatenation" };
    }

    if (urlNode.type === "Identifier") {
        return { resolvable: false, reason: "variable-indirection" };
    }

    return { resolvable: false, reason: `non-literal:${urlNode.type}` };
}

const SKIP_REASON_TEXT = {
    "variable-indirection": "the URL is a variable, so it cannot be resolved statically",
    concatenation: "the URL is built by string concatenation",
    "complex-template-expression": "the URL template contains an expression that may span several segments",
    "base-url-only": "the URL is only a base URL with no path",
    "no-url-argument": "no URL argument",
    "dynamic-method": "the HTTP method is not a constant, so the call cannot be checked against a route",
};

/** Text of the external-URL skip note (Guard 3). */
const EXTERNAL_URL_TEXT = "absolute URL to a non-local host — treated as an external API, out of scope (§3.2)";


// ---- axios instances (Run E4) -----------------------------------------------------------------------------------
// Real projects call an instance: `const api = axios.create({ baseURL })`, often in its own module, imported as
// `api`, `client`, or even `axios` (fazt/pern-tasks: `import axios from "./axios"`). Treating a local module named
// axios as the axios package gave false CR-1s (its baseURL was ignored), so the receiver is resolved first.

/** Is `node` the call axios.create(...) on the axios package (or a global axios)? Returns its config node or null. */
function axiosCreateConfig(node, nodePath) {
    if (!node || node.type !== "CallExpression") return null;
    const callee = node.callee;
    if (!callee || callee.type !== "MemberExpression" || callee.computed) return null;
    if (!callee.property || callee.property.name !== "create" || callee.object.type !== "Identifier") return null;
    const kind = bindingKind(callee.object.name, nodePath);
    if (kind !== "axios-package") return null;
    return node.arguments[0] || { type: "ObjectExpression", properties: [] };
}

/** "axios-package" when the name is the axios package (import ... from "axios", require("axios"), or a global). */
function bindingKind(name, nodePath) {
    const binding = nodePath && nodePath.scope ? nodePath.scope.getBinding(name) : null;
    if (!binding) return name === "axios" ? "axios-package" : "none";
    const decl = binding.path;
    if (decl.isImportDefaultSpecifier() || decl.isImportNamespaceSpecifier() || decl.isImportSpecifier()) {
        const source = decl.parentPath.node.source.value;
        if (source === "axios") return decl.isImportSpecifier() && decl.node.imported.name !== "default" ? "other" : "axios-package";
        return "import";
    }
    if (decl.isVariableDeclarator()) {
        const init = decl.node.init;
        if (init && init.type === "CallExpression" && init.callee.name === "require" && init.arguments[0] && init.arguments[0].value === "axios") return "axios-package";
        return "variable";
    }
    return "other";
}

/** The base an instance's config gives: { kind: "path", text } | { kind: "unknown" }. */
function instanceBase(configNode, nodePath) {
    const obj = configNode && configNode.type === "ObjectExpression" ? configNode : null;
    if (!obj) return { kind: "unknown" };
    if (obj.properties.some((p) => p.type === "SpreadElement")) return { kind: "unknown" };
    const prop = findProp(obj, "baseURL");
    if (!prop) return { kind: "path", text: "" };
    const value = prop.shorthand ? resolveStaticString(prop.value, nodePath) : resolveStaticString(prop.value, nodePath);
    return value === null ? { kind: "unknown" } : { kind: "path", text: value };
}

/**
 * Pre-pass over the frontend files: which modules export an axios instance, and its base.
 * Returns Map<fileWithoutExtension, { default?: base, named: { [name]: base } }>.
 */
function collectAxiosInstances(files) {
    const out = new Map();
    for (const file of files) {
        let source;
        try {
            source = fs.readFileSync(file, "utf8");
        } catch (err) {
            continue;
        }
        if (!/\.create\s*\(/.test(source)) continue;
        let ast;
        try {
            ast = babelParser.parse(source, { sourceType: "module", plugins: ["jsx", "typescript"], errorRecovery: true });
        } catch (err) {
            continue;
        }
        const entry = { default: null, named: {} };
        const locals = new Map(); // local name -> base
        traverse(ast, {
            VariableDeclarator(p) {
                const cfg = axiosCreateConfig(p.node.init, p);
                if (cfg && p.node.id.type === "Identifier") locals.set(p.node.id.name, instanceBase(cfg, p));
            },
        });
        traverse(ast, {
            ExportDefaultDeclaration(p) {
                const decl = p.node.declaration;
                const cfg = axiosCreateConfig(decl, p);
                if (cfg) entry.default = instanceBase(cfg, p);
                else if (decl.type === "Identifier" && locals.has(decl.name)) entry.default = locals.get(decl.name);
            },
            ExportNamedDeclaration(p) {
                const decl = p.node.declaration;
                if (decl && decl.type === "VariableDeclaration") {
                    for (const d of decl.declarations) if (d.id.type === "Identifier" && locals.has(d.id.name)) entry.named[d.id.name] = locals.get(d.id.name);
                }
                for (const spec of p.node.specifiers || []) {
                    if (spec.local && locals.has(spec.local.name)) {
                        const exported = spec.exported.name || spec.exported.value;
                        if (exported === "default") entry.default = locals.get(spec.local.name);
                        else entry.named[exported] = locals.get(spec.local.name);
                    }
                }
            },
            AssignmentExpression(p) {
                // module.exports = api / module.exports = axios.create(...)
                const left = p.node.left;
                if (left.type === "MemberExpression" && left.object.name === "module" && left.property.name === "exports") {
                    const cfg = axiosCreateConfig(p.node.right, p);
                    if (cfg) entry.default = instanceBase(cfg, p);
                    else if (p.node.right.type === "Identifier" && locals.has(p.node.right.name)) entry.default = locals.get(p.node.right.name);
                }
            },
        });
        if (entry.default || Object.keys(entry.named).length) out.set(path.resolve(file).replace(/\.(jsx?|tsx?|mjs|cjs)$/, ""), entry);
    }
    return out;
}

/** Find the instance entry an import source names, from the importing file. Relative paths, then a suffix match. */
function instanceModule(source, fromFile, instances) {
    if (!instances || !instances.size || !fromFile) return null;
    const strip = (p) => p.replace(/\.(jsx?|tsx?|mjs|cjs)$/, "");
    if (source.startsWith(".")) {
        const base = strip(path.resolve(path.dirname(path.resolve(fromFile)), source));
        return instances.get(base) || instances.get(path.join(base, "index")) || null;
    }
    if (source.startsWith("@/") || source.startsWith("~/")) source = source.slice(2);
    if (/^[a-z@]/i.test(source) && !source.includes("/")) return null; // a package name, never a local module
    const tail = "/" + strip(source);
    const hits = [...instances.keys()].filter((key) => key.endsWith(tail) || key.endsWith(tail + "/index"));
    return hits.length === 1 ? instances.get(hits[0]) : null;
}

/**
 * What an identifier receiver is: { kind: "axios" } | { kind: "instance", base } | { kind: "unknown-wrapper" } | null.
 * null means "not an HTTP client we know of" (left to the wrapper guard).
 */
function receiverOf(name, callPath, options) {
    const kind = bindingKind(name, callPath);
    if (kind === "axios-package") return { kind: "axios" };
    const binding = callPath.scope.getBinding(name);
    if (kind === "variable") {
        const cfg = axiosCreateConfig(binding.path.node.init, binding.path);
        return cfg ? { kind: "instance", base: instanceBase(cfg, binding.path) } : null;
    }
    if (kind === "import") {
        const decl = binding.path;
        const entry = instanceModule(decl.parentPath.node.source.value, options.filePath, options.axiosInstances);
        if (entry) {
            const base = decl.isImportDefaultSpecifier() ? entry.default : decl.isImportSpecifier() ? entry.named[decl.node.imported.name || decl.node.imported.value] : null;
            if (base) return { kind: "instance", base };
        }
        // A local module imported under the name axios is not the axios package: never checked as one.
        return name === "axios" ? { kind: "unknown-wrapper" } : null;
    }
    return null;
}

/** Join an instance base and a call URL result the way axios does (an absolute call URL ignores the base). */
function applyInstanceBase(base, resolved, urlNode) {
    if (base.kind === "unknown") {
        if (!resolved.resolvable && resolved.reason === "base-url-only") return { resolvable: false, reason: "base-url-only" };
        return resolved.resolvable ? { ...resolved, prefixUnknown: true } : resolved;
    }
    const absolute =
        (isStringLiteral(urlNode) && /^([a-z]+:)?\/\//i.test(urlNode.value)) ||
        (urlNode && urlNode.type === "TemplateLiteral" && /^([a-z]+:)?\/\//i.test(urlNode.quasis[0].value.cooked || ""));
    if (absolute) return resolved;
    const origin = classifyUrl(base.text || "/");
    if (origin.kind === "external") return { resolvable: false, reason: "external-url", host: origin.host };
    const baseSegments = parseExpressPath(origin.path || "/");
    if (!resolved.resolvable && resolved.reason === "base-url-only") {
        return baseSegments.length ? { resolvable: true, pathTemplate: baseSegments, prefixUnknown: false } : resolved;
    }
    if (!resolved.resolvable) return resolved;
    return { ...resolved, pathTemplate: baseSegments.concat(resolved.pathTemplate) };
}

/**
 * Guard 1: receivers whose .get/.post/... calls are almost always a project HTTP wrapper (axios.create(), ky, ...).
 * Only these are noted; any other dropped call stays invisible (map.get(k), searchParams.get("q"), client.get(key)).
 */
const HTTP_CLIENT_RECEIVERS = new Set(["api", "http", "apiclient", "httpclient", "axiosinstance"]);
const HTTP_CLIENT_METHODS = new Set(["get", "post", "put", "patch", "delete"]);

function looksLikeHttpClientCall(node) {
    const callee = node.callee;
    if (!callee || callee.type !== "MemberExpression" || callee.computed) return false;
    if (callee.object.type !== "Identifier" || callee.property.type !== "Identifier") return false;
    if (!HTTP_CLIENT_RECEIVERS.has(callee.object.name.toLowerCase())) return false;
    if (!HTTP_CLIENT_METHODS.has(callee.property.name)) return false;
    const arg0 = node.arguments[0];
    return Boolean(arg0 && (isStringLiteral(arg0) || arg0.type === "TemplateLiteral"));
}

/**
 * Parse React source code into Call records plus unverifiable notes.
 */
function parseReactSource(source, sourceFile, options = {}) {
    const calls = [];
    const notes = [];

    let ast;
    try {
        ast = babelParser.parse(source, {
            sourceType: "module",
            plugins: ["jsx", "typescript"],
            errorRecovery: true,
        });
    } catch (err) {
        notes.push({
            kind: "unparseable-react-file",
            sourceFile,
            line: (err.loc && err.loc.line) || 0,
            detail: String(err.message).slice(0, 160),
        });
        return { calls, notes };
    }

    const snippet = (node) => {
        const text = typeof node.start === "number" ? source.slice(node.start, node.end) : "";
        const oneLine = text.replace(/\s+/g, " ");
        return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
    };

    traverse(ast, {
        CallExpression(callPath) {
            const node = callPath.node;
            const callee = node.callee;
            let method = null;
            let urlNode = null;
            let body = { keys: [], resolved: true };
            let client = null;
            let dynamicMethod = false;
            let receiver = null;
            let instance = null; // the base of an axios instance, when the call goes through one

            // 1. fetch(url, [options]) — only options.body is a payload
            if (callee && callee.type === "Identifier" && callee.name === "fetch") {
                urlNode = node.arguments[0];
                const optionsNode = node.arguments[1];
                method = extractFetchMethod(optionsNode, callPath);
                body = fetchBody(optionsNode, callPath);
                client = "fetch";
                if (!method) dynamicMethod = true;
            }

            // 2. axios.METHOD(url, [data], [config]) — data only for post/put/patch; also an axios instance (Run E4)
            else if (
                callee &&
                callee.type === "MemberExpression" &&
                !callee.computed &&
                callee.object &&
                callee.object.type === "Identifier" &&
                callee.property &&
                callee.property.name &&
                AXIOS_METHODS[callee.property.name.toLowerCase()] &&
                (receiver = receiverOf(callee.object.name, callPath, options))
            ) {
                const propName = callee.property.name.toLowerCase();
                if (receiver.kind === "unknown-wrapper") {
                    notes.push({
                        kind: "unrecognized-http-client",
                        reason: "unrecognized-http-client",
                        detail: `${snippet(node)} — a local module imported as axios, not an axios instance I could read (not checked)`,
                        sourceFile,
                        line: node.loc ? node.loc.start.line : 0,
                    });
                    return;
                }
                method = AXIOS_METHODS[propName];
                urlNode = node.arguments[0];
                client = "axios";
                if (receiver.kind === "instance") instance = receiver.base;
                if (AXIOS_DATA_METHODS.has(propName)) body = axiosBody(node.arguments[1], callPath);
                else {
                    // Run E5: axios.get/delete(url, config) carry a body only through config.data
                    // (axios.delete(url, { data: { id } })). A config that is not a readable object makes no claim.
                    const config = resolveObject(node.arguments[1], callPath);
                    const dataProp = config ? findProp(config, "data") : null;
                    if (dataProp) body = axiosBody(dataProp.value, callPath);
                }
            }

            // 3. direct axios(urlOrConfig) / instance(config)
            else if (
                callee &&
                callee.type === "Identifier" &&
                (receiver = receiverOf(callee.name, callPath, options)) &&
                receiver.kind !== "unknown-wrapper"
            ) {
                if (receiver.kind === "instance") instance = receiver.base;
                const arg0 = node.arguments[0];
                client = "axios";
                if (arg0 && arg0.type === "ObjectExpression") {
                    method = extractFetchMethod(arg0, callPath);
                    if (!method) dynamicMethod = true;
                    const urlProp = findProp(arg0, "url");
                    if (urlProp) urlNode = urlProp.value;
                    const dataProp = findProp(arg0, "data");
                    if (dataProp) body = axiosBody(dataProp.value, callPath);
                } else {
                    method = "GET";
                    urlNode = arg0;
                }
            }

            if (dynamicMethod) method = "UNKNOWN"; // resolved below, after the URL (an unresolvable URL is reported first)
            if (!method || !urlNode) {
                // Guard 1 (D3 transparency): a call through an unrecognised HTTP wrapper is noted, not dropped silently.
                if (!method && looksLikeHttpClientCall(node)) {
                    notes.push({
                        kind: "unrecognized-http-client",
                        reason: "unrecognized-http-client",
                        detail: `${snippet(node)} — HTTP client wrapper not recognised (only fetch and axios are validated)`,
                        sourceFile,
                        line: node.loc ? node.loc.start.line : 0,
                    });
                }
                return;
            }

            const line = urlNode.loc ? urlNode.loc.start.line : node.loc ? node.loc.start.line : 0;
            const meta = { sourceFile, line };

            let resolved = resolveUrlArgument(urlNode, callPath);
            if (instance) resolved = applyInstanceBase(instance, resolved, urlNode);
            if (!resolved.resolvable && resolved.reason === "external-url") {
                // Guard 3 (correctness): an external API is out of scope (§3.2); never matched, so never a CR finding.
                notes.push({
                    kind: "external-url",
                    reason: "external-url",
                    detail: `${snippet(node)} — ${EXTERNAL_URL_TEXT}${resolved.host ? ` [${resolved.host}]` : ""}`,
                    ...meta,
                });
                return;
            }
            if (!resolved.resolvable) {
                // D3 skip-with-note: shown in the normal output, never a finding.
                notes.push({
                    kind: "unverifiable-call",
                    reason: resolved.reason,
                    detail: `${snippet(node)} — ${SKIP_REASON_TEXT[resolved.reason] || resolved.reason}`,
                    ...meta,
                });
                return;
            }

            if (dynamicMethod) {
                notes.push({
                    kind: "unverifiable-call",
                    reason: "dynamic-method",
                    detail: `${snippet(node)} — ${SKIP_REASON_TEXT["dynamic-method"]}`,
                    ...meta,
                });
                return;
            }

            const consumption = analyzeConsumption(callPath, client);
            if (!consumption.resolved) {
                // D3 skip-with-note: the response escapes, so no partial field set is recorded.
                notes.push({ kind: "unresolved-response-use", reason: consumption.reason, detail: snippet(node), ...meta });
            }

            calls.push({
                method,
                pathTemplate: resolved.pathTemplate,
                prefixUnknown: Boolean(resolved.prefixUnknown),
                sendsBodyKeys: body.keys,
                sendsBodyResolved: body.resolved,
                consumesResponseFields: consumption.fields,
                consumesResolved: consumption.resolved,
                resolvable: true,
                sourceFile,
                line,
            });
        },
    });

    return { calls, notes };
}

function parseReactFile(filePath, displayPath, options = {}) {
    const source = fs.readFileSync(filePath, "utf8");
    return parseReactSource(source, displayPath || path.basename(filePath), { ...options, filePath });
}

module.exports = {
    parseReactSource,
    parseReactFile,
    collectAxiosInstances,
    resolveUrlArgument,
    payloadKeys,
    fetchBody,
    analyzeConsumption,
};
