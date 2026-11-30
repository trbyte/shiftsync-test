"use strict";
/**
 * parsers/express-handlers.js — what one Express route handler reads and returns (TRD §5.2, Run B / B2).
 *
 * Given the handler function(s) of a route (acorn AST), extracts:
 *
 *   body contract (CR-4)
 *     readBodyKeys        keys read from req.body: `const { a, b = 1 } = req.body`, `req.body.a`
 *     optionalBodyKeys    keys destructured with a default (never "required")
 *     validatedBodyKeys   keys the handler visibly rejects when missing: `if (!a) return res.status(400)...`
 *     bodyKeyVars         { localVariable: bodyKey } so CR-4 can follow a key into an INSERT's params array
 *     bodyContract        "resolved" | "unresolved"
 *       unresolved (D3) when the key set is unknowable: `const body = req.body`, `{ ...req.body }`,
 *       `helper(req.body)`, `helper(req)`, `req.body[key]`, a rest element, or a middleware/handler that is not
 *       visible in this file. Then no partial key set is recorded.
 *
 *   response contract (CR-5, XR-1)
 *     returnsFields       keys of every object literal sent with res.json({...}) / res.send({...})
 *     responseQueryLines  lines of the SQL calls whose rows are sent directly: res.json(rows), res.json(result.rows),
 *                         res.json(rows[0]) — the response is backed by that query's SELECT projection
 *     responseKind        "none" | "object" | "query-result" | "unresolved"
 *       object        every response is an object literal (CR-5 can compare keys)
 *       query-result  at least one response is query rows and all others are object literals (XR-1's lineage)
 *       unresolved    any response is something else (a helper's return value, the pg Result object, a string)
 *
 *   handlerQueryLines   lines of every SQL call made in the handler (pool/db/client.query)
 */

const walk = require("acorn-walk");
const { isQueryCall } = require("./express-sql");

const isFunctionNode = (node) =>
    node &&
    (node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression" || node.type === "FunctionDeclaration");

/** Middleware that never consumes the request body's keys or sends a success body: express.json(), cors(), ... */
function isHarmlessMiddleware(arg) {
    if (!arg || arg.type !== "CallExpression") return false;
    const callee = arg.callee;
    if (callee.type === "MemberExpression" && callee.object.type === "Identifier") {
        return ["express", "bodyParser"].includes(callee.object.name);
    }
    return callee.type === "Identifier" && ["cors", "helmet", "morgan", "compression", "cookieParser"].includes(callee.name);
}

const SQL_LINE = (callNode) => {
    const arg = callNode.arguments[0];
    return arg && arg.loc ? arg.loc.start.line : callNode.loc.start.line;
};

function propKey(prop) {
    if (!prop || prop.type !== "Property" || prop.computed) return null;
    if (prop.key.type === "Identifier") return prop.key.name;
    if (prop.key.type === "Literal" && typeof prop.key.value === "string") return prop.key.value;
    return null;
}

/** Is `node` the member expression req.body (or req["body"])? */
function isReqBody(node, reqName) {
    return (
        node &&
        node.type === "MemberExpression" &&
        node.object.type === "Identifier" &&
        node.object.name === reqName &&
        ((!node.computed && node.property.name === "body") ||
            (node.computed && node.property.type === "Literal" && node.property.value === "body"))
    );
}

/** Walks up to the res identifier through res.status(201).json chains. */
function rootIdentifier(node) {
    let current = node;
    while (current) {
        if (current.type === "Identifier") return current.name;
        if (current.type === "MemberExpression") current = current.object;
        else if (current.type === "CallExpression") current = current.callee;
        else return null;
    }
    return null;
}

/**
 * Local `const`/`let` bindings of the handler: name -> { init, path } where path is the destructuring path from init
 * (["rows", 0] for `const { rows: [user] } = await pool.query(...)`). Names declared twice or reassigned are dropped.
 */
function collectLocals(fnNode) {
    const locals = new Map();
    const dropped = new Set();
    const add = (name, init, pathKeys) => {
        if (locals.has(name)) dropped.add(name);
        locals.set(name, { init, path: pathKeys });
    };
    const fromPattern = (pattern, init, pathKeys) => {
        if (!pattern) return;
        if (pattern.type === "Identifier") add(pattern.name, init, pathKeys);
        else if (pattern.type === "AssignmentPattern") fromPattern(pattern.left, null, pathKeys); // default: unknown
        else if (pattern.type === "ObjectPattern") {
            for (const prop of pattern.properties) {
                const key = propKey(prop);
                if (prop.type === "RestElement" || key === null) fromPattern(prop.argument || prop.value, null, pathKeys);
                else fromPattern(prop.value, init, [...pathKeys, key]);
            }
        } else if (pattern.type === "ArrayPattern") {
            pattern.elements.forEach((el, i) => el && fromPattern(el, el.type === "RestElement" ? null : init, [...pathKeys, i]));
        }
    };

    walk.full(fnNode.body, (node) => {
        if (node.type === "VariableDeclarator") fromPattern(node.id, node.init, []);
        else if (node.type === "AssignmentExpression" && node.left.type === "Identifier") dropped.add(node.left.name);
        else if (node.type === "UpdateExpression" && node.argument.type === "Identifier") dropped.add(node.argument.name);
    });
    for (const name of dropped) locals.delete(name);
    return locals;
}

/**
 * Where a value comes from, for res.json(value):
 *   { level: "result" | "rows" | "row", line }  pg Result / its rows array / one row of a pool.query in this handler
 *   null                                       anything else
 */
function queryOrigin(expr, locals, depth = 0) {
    if (!expr || depth > 8) return null;
    if (expr.type === "AwaitExpression") return queryOrigin(expr.argument, locals, depth + 1);
    if (expr.type === "CallExpression" && isQueryCall(expr)) return { level: "result", line: SQL_LINE(expr) };
    if (expr.type === "MemberExpression") {
        const base = queryOrigin(expr.object, locals, depth + 1);
        if (!base) return null;
        return step(base, expr.computed ? indexKey(expr.property) : expr.property.name);
    }
    if (expr.type === "Identifier" && locals.has(expr.name)) {
        const { init, path } = locals.get(expr.name);
        let origin = queryOrigin(init, locals, depth + 1);
        for (const key of path) origin = origin && step(origin, key);
        return origin;
    }
    return null;
}

const indexKey = (property) => (property.type === "Literal" && typeof property.value === "number" ? property.value : "[i]");

function step(origin, key) {
    if (origin.level === "result" && key === "rows") return { ...origin, level: "rows" };
    if (origin.level === "rows" && (typeof key === "number" || key === "[i]")) return { ...origin, level: "row" };
    return null;
}

/** Names tested for absence in an if-condition: !x, x == null, x === undefined, typeof x === "undefined", !req.body.x. */
function checkedNames(test, reqName, out = []) {
    if (!test) return out;
    const nameOf = (node) => {
        if (node.type === "Identifier") return { variable: node.name };
        if (node.type === "MemberExpression" && isReqBody(node.object, reqName) && !node.computed) {
            return { key: node.property.name };
        }
        return null;
    };
    if (test.type === "LogicalExpression") {
        checkedNames(test.left, reqName, out);
        checkedNames(test.right, reqName, out);
    } else if (test.type === "UnaryExpression" && test.operator === "!") {
        const named = nameOf(test.argument);
        if (named) out.push(named);
    } else if (test.type === "BinaryExpression" && ["==", "===", "!=", "!=="].includes(test.operator)) {
        const isEmpty = (n) =>
            (n.type === "Identifier" && n.name === "undefined") ||
            (n.type === "Literal" && (n.value === null || n.value === "" || n.value === "undefined"));
        for (const [a, b] of [
            [test.left, test.right],
            [test.right, test.left],
        ]) {
            if (!isEmpty(b) || !["==", "==="].includes(test.operator)) continue;
            const target = a.type === "UnaryExpression" && a.operator === "typeof" ? a.argument : a;
            const named = nameOf(target);
            if (named) out.push(named);
        }
    }
    return out;
}

/** Does this branch visibly reject the request: res.status(4xx), res.sendStatus(4xx), or throw? */
function rejects(branch) {
    let found = false;
    walk.full(branch, (node) => {
        if (node.type === "ThrowStatement") found = true;
        if (
            node.type === "CallExpression" &&
            node.callee.type === "MemberExpression" &&
            ["status", "sendStatus"].includes(node.callee.property.name) &&
            node.arguments[0] &&
            node.arguments[0].type === "Literal" &&
            node.arguments[0].value >= 400 &&
            node.arguments[0].value < 500
        ) {
            found = true;
        }
    });
    return found;
}

/** Analyze one visible handler function. */
function analyzeFunction(fnNode) {
    const out = {
        readBodyKeys: new Set(),
        optionalBodyKeys: new Set(),
        validatedBodyKeys: new Set(),
        bodyKeyVars: {},
        bodyUnresolved: null,
        sources: [], // { kind: "object", keys } | { kind: "query", line, level } | { kind: "unresolved", reason }
        handlerQueryLines: [],
    };
    const [reqParam, resParam] = fnNode.params;
    const reqName = reqParam && reqParam.type === "Identifier" ? reqParam.name : null;
    const resName = resParam && resParam.type === "Identifier" ? resParam.name : null;
    if (reqParam && !reqName) out.bodyUnresolved = "the request parameter is destructured";
    const locals = collectLocals(fnNode);
    const unresolvedBody = (reason) => {
        if (!out.bodyUnresolved) out.bodyUnresolved = reason;
    };

    walk.fullAncestor(fnNode.body, (node, _state, ancestors) => {
        const parent = ancestors[ancestors.length - 2];

        if (node.type === "CallExpression" && isQueryCall(node)) out.handlerQueryLines.push(SQL_LINE(node));

        // ---- req.body reads -------------------------------------------------------------------------------
        if (reqName && isReqBody(node, reqName)) {
            let use = node;
            let useParent = parent;
            // `req.body || {}` reads the same keys as req.body
            if (
                useParent &&
                useParent.type === "LogicalExpression" &&
                useParent.left === use &&
                useParent.right.type === "ObjectExpression" &&
                useParent.right.properties.length === 0
            ) {
                use = useParent;
                useParent = ancestors[ancestors.length - 3];
            }
            if (!useParent) return unresolvedBody("req.body is used in an unrecognised way");
            if (useParent.type === "MemberExpression" && useParent.object === use) {
                if (!useParent.computed) out.readBodyKeys.add(useParent.property.name);
                else if (useParent.property.type === "Literal" && typeof useParent.property.value === "string") {
                    out.readBodyKeys.add(useParent.property.value);
                } else unresolvedBody("req.body is read with a computed key");
            } else if (useParent.type === "VariableDeclarator" && useParent.init === use) {
                if (useParent.id.type !== "ObjectPattern") return unresolvedBody("req.body is assigned to a variable");
                for (const prop of useParent.id.properties) {
                    const key = propKey(prop);
                    if (prop.type === "RestElement" || key === null) {
                        return unresolvedBody("req.body is destructured with a rest element or computed key");
                    }
                    out.readBodyKeys.add(key);
                    let value = prop.value;
                    if (value.type === "AssignmentPattern") {
                        out.optionalBodyKeys.add(key);
                        value = value.left;
                    }
                    if (value.type === "Identifier") out.bodyKeyVars[value.name] = key;
                }
            } else if (
                (useParent.type === "UnaryExpression" && useParent.operator === "!") ||
                (useParent.type === "IfStatement" && useParent.test === use)
            ) {
                // `if (!req.body)` reads no key
            } else {
                unresolvedBody("req.body is passed on (spread, helper call, or returned)");
            }
            return;
        }

        // ---- req itself handed to a helper: it may read any body key ------------------------------------------
        if (reqName && node.type === "Identifier" && node.name === reqName && parent) {
            const isMemberObject = parent.type === "MemberExpression" && parent.object === node;
            if (!isMemberObject) unresolvedBody("req is passed to another function");
            return;
        }

        // ---- validation: if (!name) return res.status(400) ----------------------------------------------------
        if (node.type === "IfStatement" && rejects(node.consequent)) {
            for (const named of checkedNames(node.test, reqName)) {
                if (named.key) out.validatedBodyKeys.add(named.key);
                else if (named.variable in out.bodyKeyVars) out.validatedBodyKeys.add(out.bodyKeyVars[named.variable]);
                else out.pendingValidated = (out.pendingValidated || []).concat(named.variable);
            }
        }

        // ---- responses ------------------------------------------------------------------------------------------
        if (
            resName &&
            node.type === "CallExpression" &&
            node.callee.type === "MemberExpression" &&
            !node.callee.computed &&
            ["json", "send"].includes(node.callee.property.name) &&
            rootIdentifier(node.callee.object) === resName
        ) {
            const arg = node.arguments[0];
            if (!arg) return;
            if (arg.type === "ObjectExpression") {
                const keys = arg.properties.map(propKey);
                if (keys.some((k) => k === null)) {
                    out.sources.push({ kind: "unresolved", reason: "the response object has a spread or computed key" });
                } else out.sources.push({ kind: "object", keys });
                return;
            }
            const origin = queryOrigin(arg, locals);
            if (origin && (origin.level === "rows" || origin.level === "row")) {
                out.sources.push({ kind: "query", line: origin.line, level: origin.level });
            } else {
                out.sources.push({ kind: "unresolved", reason: "the response is not an object literal or query rows" });
            }
        }
    });

    // Validation written before the destructure was seen (walk order): resolve variable names now.
    for (const variable of out.pendingValidated || []) {
        if (variable in out.bodyKeyVars) out.validatedBodyKeys.add(out.bodyKeyVars[variable]);
    }
    delete out.pendingValidated;
    return out;
}

/**
 * Analyze all handler arguments of one route.
 * @param {object[]} handlerArgs    route call arguments after the path
 * @param {Map<string, object>} fileFunctions  same-file named functions (name -> function node)
 * @param {Map<string, string>} imported       names bound by require/import (handlers living in other files)
 */
function analyzeHandlers(handlerArgs, fileFunctions, imported) {
    const result = {
        readBodyKeys: [],
        optionalBodyKeys: [],
        validatedBodyKeys: [],
        bodyKeyVars: {},
        bodyContract: "resolved",
        bodyUnresolvedReason: null,
        returnsFields: [],
        responseKind: "none",
        responseUnresolvedReason: null,
        responseQueryLines: [],
        handlerQueryLines: [],
    };
    const read = new Set();
    const optional = new Set();
    const validated = new Set();
    const keys = new Set();
    const sources = [];

    handlerArgs.forEach((arg, index) => {
        const isLast = index === handlerArgs.length - 1;
        let fn = null;
        if (isFunctionNode(arg)) fn = arg;
        else if (arg.type === "Identifier" && fileFunctions.has(arg.name) && !imported.has(arg.name)) {
            fn = fileFunctions.get(arg.name);
        }

        if (!fn) {
            if (isHarmlessMiddleware(arg)) return;
            const where =
                (arg.type === "Identifier" && imported.has(arg.name)) ||
                (arg.type === "MemberExpression" && arg.object.type === "Identifier" && imported.has(arg.object.name))
                    ? "the handler is in another file"
                    : "the handler is not a function visible in this file";
            if (result.bodyContract === "resolved") {
                result.bodyContract = "unresolved";
                result.bodyUnresolvedReason = where;
            }
            if (isLast) sources.push({ kind: "unresolved", reason: where });
            return;
        }

        const one = analyzeFunction(fn);
        one.readBodyKeys.forEach((k) => read.add(k));
        one.optionalBodyKeys.forEach((k) => optional.add(k));
        one.validatedBodyKeys.forEach((k) => validated.add(k));
        Object.assign(result.bodyKeyVars, one.bodyKeyVars);
        result.handlerQueryLines.push(...one.handlerQueryLines);
        sources.push(...one.sources);
        if (one.bodyUnresolved && result.bodyContract === "resolved") {
            result.bodyContract = "unresolved";
            result.bodyUnresolvedReason = one.bodyUnresolved;
        }
    });

    if (result.bodyContract === "resolved") {
        result.readBodyKeys = [...read];
        result.optionalBodyKeys = [...optional];
        // A key with a default is optional even if some branch tests it.
        result.validatedBodyKeys = [...validated].filter((k) => read.has(k) && !optional.has(k));
    } else {
        result.bodyKeyVars = {};
    }

    const unresolved = sources.find((s) => s.kind === "unresolved");
    if (unresolved) {
        result.responseKind = "unresolved";
        result.responseUnresolvedReason = unresolved.reason;
    } else if (sources.length > 0) {
        for (const s of sources) if (s.kind === "object") s.keys.forEach((k) => keys.add(k));
        result.returnsFields = [...keys];
        const queries = sources.filter((s) => s.kind === "query");
        result.responseKind = queries.length ? "query-result" : "object";
        result.responseQueryLines = [...new Set(queries.map((s) => s.line))];
    }
    return result;
}

/** Same-file named functions usable as handlers: function f(req, res) {} / const f = (req, res) => {}. */
function collectFileFunctions(program) {
    const functions = new Map();
    const seen = new Map();
    const add = (name, node) => {
        seen.set(name, (seen.get(name) || 0) + 1);
        functions.set(name, node);
    };
    walk.full(program, (node) => {
        if (node.type === "FunctionDeclaration" && node.id) add(node.id.name, node);
        else if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && isFunctionNode(node.init)) {
            add(node.id.name, node.init);
        }
    });
    for (const [name, count] of seen) if (count > 1) functions.delete(name);
    return functions;
}

module.exports = { analyzeHandlers, collectFileFunctions, queryOrigin, collectLocals };
