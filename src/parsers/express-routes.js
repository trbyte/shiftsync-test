"use strict";
/**
 * parsers/express-routes.js — Express route declarations & mount-prefix resolution (TRD §5.2).
 *
 * Extracts Route records:
 *   Route {
 *     method: "GET"|"POST"|"PUT"|"PATCH"|"DELETE",
 *     pathTemplate: segment[],      mount prefix resolved (CommonJS require and ESM import both)
 *     handlerId: string,
 *     controllerFile: string|null,  handler module when the handler lives in another file
 *     sourceFile: string, line: number,
 *     // body and response contracts, see express-handlers.js
 *     readBodyKeys, optionalBodyKeys, validatedBodyKeys, bodyKeyVars, bodyContract, bodyUnresolvedReason,
 *     returnsFields, responseKind, responseUnresolvedReason, responseQueryLines, handlerQueryLines
 *   }
 */

const fs = require("fs");
const path = require("path");
const acorn = require("acorn");
const walk = require("acorn-walk");
const { toJavaScript } = require("./ts-strip");
const { parseRoutePath, expandRoutePath, combineTemplates } = require("./path-template");
const { analyzeHandlers, collectFileFunctions } = require("./express-handlers");

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "all"]);
const ALL_METHODS_EXPANSION = ["GET", "POST", "PUT", "PATCH", "DELETE"];

function identifierName(node) {
    return node && node.type === "Identifier" ? node.name : undefined;
}

/**
 * The .route(path) call at the base of a route chain, or null.
 *
 *   app.route("/api/items").get(list).post(create)
 *   router.route("/items/:id").get(a).put(b).delete(c)
 *
 * `callee` is the member expression of one link (.post above). Walking down its object, every link between it and
 * .route(...) must itself be an HTTP-method call, so unrelated chains (promise .then, query builders) never qualify.
 */
function routeChainBase(callee) {
    let node = callee.object;
    while (
        node &&
        node.type === "CallExpression" &&
        node.callee &&
        node.callee.type === "MemberExpression" &&
        !node.callee.computed &&
        node.callee.property &&
        typeof node.callee.property.name === "string"
    ) {
        const name = node.callee.property.name;
        if (name === "route") return node.arguments.length >= 1 ? node : null;
        if (!HTTP_METHODS.has(name.toLowerCase())) return null;
        node = node.callee.object;
    }
    return null;
}

/** const NAME = "literal" (or a constant template / concatenation of such) at any level of the file. */
function collectConstStrings(program) {
    const values = new Map();
    walk.full(program, (node) => {
        if (node.type !== "VariableDeclaration" || node.kind !== "const") return;
        for (const decl of node.declarations) {
            if (decl.id && decl.id.type === "Identifier" && decl.init) {
                const value = staticString(decl.init, values);
                if (value !== null && !values.has(decl.id.name)) values.set(decl.id.name, value);
            }
        }
    });
    return values;
}

/** The string an expression always evaluates to, from literals and known constants only; else null. */
function staticString(node, constStrings) {
    if (!node) return null;
    if (node.type === "Literal" && typeof node.value === "string") return node.value;
    if (node.type === "Identifier") return constStrings.has(node.name) ? constStrings.get(node.name) : null;
    if (node.type === "TemplateLiteral") {
        let out = "";
        for (let i = 0; i < node.quasis.length; i++) {
            out += node.quasis[i].value.cooked;
            if (i < node.expressions.length) {
                const part = staticString(node.expressions[i], constStrings);
                if (part === null) return null;
                out += part;
            }
        }
        return out;
    }
    if (node.type === "BinaryExpression" && node.operator === "+") {
        const left = staticString(node.left, constStrings);
        const right = left === null ? null : staticString(node.right, constStrings);
        return left === null || right === null ? null : left + right;
    }
    return null;
}

/**
 * An app.use first argument that is a path built in code, not middleware: a template, a "+" concatenation, a
 * constant string of this file, or a name that reads like a path (API_PREFIX, basePath, config.apiPrefix).
 * Middleware identifiers (auth, cors, requireLogin) are not prefixes.
 */
function isPrefixExpression(node, constStrings) {
    if (!node) return false;
    if (node.type === "TemplateLiteral") return true;
    if (node.type === "BinaryExpression" && node.operator === "+") return true;
    const PATHY = /prefix|path|base_?url|baseurl|api_?root|mount/i;
    if (node.type === "Identifier") {
        return constStrings.has(node.name) || /^[A-Z][A-Z0-9_]*$/.test(node.name) || PATHY.test(node.name);
    }
    if (node.type === "MemberExpression" && node.property && typeof node.property.name === "string") {
        return PATHY.test(node.property.name);
    }
    return false;
}

/**
 * What an app.use argument mounts: a same-file identifier, or the file a require / import names (directly, or as
 * module.member). Returns { targetIdentifier, targetRequirePath }, both null when it is neither.
 */
function mountTargetOf(targetArg, requires) {
    let targetIdentifier = null;
    let targetRequirePath = null;
    const isRequire = (n) =>
        n &&
        n.type === "CallExpression" &&
        n.callee &&
        n.callee.name === "require" &&
        n.arguments[0] &&
        n.arguments[0].type === "Literal";
    if (targetArg.type === "Identifier") {
        targetIdentifier = targetArg.name;
        if (requires.has(targetIdentifier)) targetRequirePath = requires.get(targetIdentifier);
    } else if (
        // routes.default / usersModule.router, where routes is an imported module (Run E2)
        targetArg.type === "MemberExpression" &&
        targetArg.object &&
        targetArg.object.type === "Identifier" &&
        requires.has(targetArg.object.name)
    ) {
        targetRequirePath = requires.get(targetArg.object.name);
    } else if (targetArg.type === "MemberExpression" && isRequire(targetArg.object)) {
        // require("./routes").router
        targetRequirePath = targetArg.object.arguments[0].value;
    } else if (isRequire(targetArg)) {
        targetRequirePath = targetArg.arguments[0].value;
    }
    return { targetIdentifier, targetRequirePath };
}

/**
 * Extract raw routes, mount calls (app.use), and exports from an Express AST.
 */
/**
 * Whether a file we could not parse probably declares Express routes (Run E5): it names express or a Router and has a
 * route-shaped call (app.get('/...'), router.post(`...`), r.route('/...')). Only such files make their scope opaque.
 */
function memberName(member) {
    const prop = member.property;
    if (!prop) return "";
    if (!member.computed) return prop.type === "Identifier" ? prop.name : "";
    return prop.type === "Literal" && typeof prop.value === "string" ? prop.value : "";
}

function looksLikeRouteFile(source) {
    const text = String(source || "");
    return /\b(express|Router)\b/.test(text) && /\.(get|post|put|patch|delete|all|route|use)\s*\(\s*['"`]\//.test(text);
}

function analyzeExpressFile(source, sourceFile) {
    const routes = [];
    const mounts = [];
    const requires = new Map(); // varName -> requiredFilePath (relative normalized)
    let exportedRouterName = null;
    const notes = [];

    let program;
    const js = toJavaScript(source, sourceFile); // Run E5: TypeScript backends, types blanked out
    try {
        program = acorn.parse(js.code ?? source, {
            ecmaVersion: "latest",
            sourceType: "module",
            locations: true,
            allowReturnOutsideFunction: true,
            allowAwaitOutsideFunction: true,
            allowSuperOutsideMethod: true,
        });
    } catch (err) {
        notes.push({
            kind: "unparseable-route-file",
            sourceFile,
            line: (err.loc && err.loc.line) || 0,
            detail: js.reason || String(err.message).slice(0, 160),
        });
        return { routes, mounts, requires, exportedRouterName, notes, unparseable: true, routeLike: looksLikeRouteFile(source) };
    }

    const fileFunctions = collectFileFunctions(program);
    const constStrings = collectConstStrings(program);
    for (const statement of program.body) {
        if (statement.type === "ImportDeclaration" && typeof statement.source.value === "string") {
            for (const spec of statement.specifiers) requires.set(spec.local.name, statement.source.value);
        }
        // export default router
        if (statement.type === "ExportDefaultDeclaration" && statement.declaration.type === "Identifier") {
            exportedRouterName = statement.declaration.name;
        }
    }

    walk.full(program, (node) => {
        // 1. Detect require: const users = require('./routes/users');
        if (
            node.type === "VariableDeclarator" &&
            node.id &&
            node.init &&
            node.init.type === "CallExpression" &&
            node.init.callee &&
            node.init.callee.name === "require" &&
            node.init.arguments[0] &&
            node.init.arguments[0].type === "Literal"
        ) {
            const reqVal = node.init.arguments[0].value;
            if (node.id.type === "Identifier") {
                requires.set(node.id.name, reqVal);
            } else if (node.id.type === "ObjectPattern" && Array.isArray(node.id.properties)) {
                for (const prop of node.id.properties) {
                    if (prop.type === "Property" || prop.type === "ObjectProperty") {
                        const targetId =
                            prop.value && prop.value.type === "Identifier"
                                ? prop.value.name
                                : prop.key && prop.key.name;
                        if (targetId) requires.set(targetId, reqVal);
                    }
                }
            }
        }

        // 2. Detect module.exports = router
        if (
            node.type === "AssignmentExpression" &&
            node.left &&
            node.left.type === "MemberExpression" &&
            node.left.object &&
            node.left.object.name === "module" &&
            node.left.property &&
            node.left.property.name === "exports"
        ) {
            if (node.right.type === "Identifier") {
                exportedRouterName = node.right.name;
            }
        }

        // 3. Detect CallExpressions (app.use, app.get, router.post, etc.)
        if (node.type === "CallExpression" && node.callee && node.callee.type === "MemberExpression") {
            const callee = node.callee;
            // app.get(...) or app["get"](...); any other computed property (db[name](...)) names no method (Run P1).
            const methodName = memberName(callee).toLowerCase();
            const receiverName = callee.object ? callee.object.name : "";

            // Handle app.use(prefix, router)
            // app.use(prefix, [middleware...,] router) or app.use(router) (Run E); no prefix means "mounted at /".
            // Since Run E3 every argument after the prefix is a possible router, not only the last one.
            if (methodName === "use" && node.arguments.length >= 1) {
                const prefixArg = node.arguments[0];
                const hasPrefix = prefixArg.type === "Literal" && typeof prefixArg.value === "string";

                let prefixStr = null;
                let prefixUnknown = false;
                let firstTarget = 1; // index of the first argument after the prefix
                if (hasPrefix && node.arguments.length >= 2) {
                    prefixStr = prefixArg.value;
                } else if (node.arguments.length >= 2 && isPrefixExpression(prefixArg, constStrings)) {
                    // PREFIX + "/users", `/api/${v}/items`, API_BASE (Run E2): read it when every part is a constant
                    // string of this file; otherwise the mount is real but its prefix is unknown.
                    const value = staticString(prefixArg, constStrings);
                    if (value !== null) prefixStr = value;
                    else {
                        prefixStr = "/";
                        prefixUnknown = true;
                    }
                } else if (!hasPrefix) {
                    prefixStr = "/";
                    firstTarget = 0;
                }

                if (prefixStr !== null) {
                    // Every argument after the prefix may be a router (Run E3): app.use("/api", usersRouter,
                    // postsRouter) and app.use("/v2", [tagsRouter, notesRouter]) mount each of them. A middleware
                    // argument gets an edge too, but it leads to no routes, so it adds nothing.
                    const targets = [];
                    for (const arg of node.arguments.slice(firstTarget)) {
                        if (arg && arg.type === "ArrayExpression") targets.push(...arg.elements.filter(Boolean));
                        else if (arg) targets.push(arg);
                    }
                    for (const targetArg of targets) {
                        const { targetIdentifier, targetRequirePath } = mountTargetOf(targetArg, requires);
                        if (!targetIdentifier && !targetRequirePath) continue;
                        mounts.push({
                            receiverName,
                            prefix: prefixStr,
                            prefixTemplate: parseRoutePath(prefixStr),
                            prefixUnknown,
                            targetIdentifier,
                            targetRequirePath,
                            sourceFile,
                            line: node.loc ? node.loc.start.line : 0,
                        });
                    }
                }
            }

            // Handle HTTP methods (get, post, put, patch, delete, all)
            // A route needs a handler after its path; app.get("port") and req.get("Content-Type") are not routes (Run E2).
            // In a .route(path) chain the handler is the only argument.
            if (HTTP_METHODS.has(methodName) && node.arguments.length >= (routeChainBase(callee) ? 1 : 2)) {
                // app.route("/x").get(h).post(h): every link of the chain takes its path, and its receiver (for the
                // mount prefix), from the .route(...) call at the base of the chain.
                const chainBase = routeChainBase(callee);
                const pathArg = chainBase ? chainBase.arguments[0] : node.arguments[0];
                const routeReceiver = chainBase ? identifierName(chainBase.callee.object) : receiverName;

                // One path, or an array of paths (app.get(["/a", "/b"], h)): every literal string is a route.
                let pathStrs = [];
                if (pathArg && pathArg.type === "Literal" && typeof pathArg.value === "string") {
                    pathStrs = [pathArg.value];
                } else if (pathArg && pathArg.type === "TemplateLiteral" && pathArg.expressions.length === 0) {
                    pathStrs = [pathArg.quasis.map((q) => q.value.cooked).join("")]; // `/api/items`
                } else if (pathArg && pathArg.type === "ArrayExpression") {
                    const literals = pathArg.elements.filter(
                        (el) => el && el.type === "Literal" && typeof el.value === "string",
                    );
                    if (literals.length === pathArg.elements.length) pathStrs = literals.map((el) => el.value);
                }
                // A path the parser cannot read (a variable, a RegExp, a mixed array): the route exists but its path
                // is unknown. Say so, so a CR-1 on a call it would have served can be traced back here.
                // Only a call shaped like a route (a handler function follows the path) counts, so map.get(key) or
                // cache.get(id, fallback) never produce a note.
                const looksLikeRoute =
                    !chainBase &&
                    node.arguments.length >= 2 &&
                    node.arguments
                        .slice(1)
                        .some((arg) => arg.type === "FunctionExpression" || arg.type === "ArrowFunctionExpression");
                const unreadablePath =
                    pathArg &&
                    (pathArg.regex ||
                        pathArg.type === "Identifier" ||
                        pathArg.type === "MemberExpression" ||
                        pathArg.type === "TemplateLiteral" ||
                        pathArg.type === "ArrayExpression");
                if (pathStrs.length === 0 && looksLikeRoute && unreadablePath) {
                    notes.push({
                        kind: "unresolved-route-path",
                        sourceFile,
                        line: pathArg.loc ? pathArg.loc.start.line : node.loc.start.line,
                        detail: `${methodName.toUpperCase()} route path is ${pathArg.regex ? "a RegExp" : `a ${pathArg.type}`} — not checked against frontend calls`,
                    });
                }

                for (const pathStr of pathStrs) {
                    // Handlers are the arguments after the path (or all of them for .route('/x').get(handler)).
                    const handlerNodes = chainBase ? node.arguments.slice() : node.arguments.slice(1);
                    const contracts = analyzeHandlers(handlerNodes, fileFunctions, requires);
                    // A chain link is reported at its own .get / .post, so each method points at its own handler.
                    const lineNode = chainBase ? callee.property : pathArg;
                    const line = lineNode.loc ? lineNode.loc.start.line : node.loc.start.line;

                    // Fix B: detect cross-file controller (e.g. router.post('/x', ctrl.method))
                    // If the handler is a MemberExpression whose object is a required identifier,
                    // record the resolved controller file path so query-linking rules can match.
                    let controllerFile = null;
                    for (const handlerArg of handlerNodes) {
                        if (
                            handlerArg.type === "MemberExpression" &&
                            handlerArg.object &&
                            handlerArg.object.type === "Identifier"
                        ) {
                            const varName = handlerArg.object.name;
                            if (requires.has(varName)) {
                                // Resolve relative to the current source file directory
                                const dir = path.dirname(sourceFile);
                                controllerFile = path
                                    .normalize(path.join(dir, requires.get(varName)))
                                    .replace(/\\/g, "/");
                            }
                        } else if (handlerArg.type === "Identifier" && requires.has(handlerArg.name)) {
                            const dir = path.dirname(sourceFile);
                            controllerFile = path
                                .normalize(path.join(dir, requires.get(handlerArg.name)))
                                .replace(/\\/g, "/");
                        } else if (
                            handlerArg.type === "MemberExpression" &&
                            handlerArg.object &&
                            handlerArg.object.type === "CallExpression" &&
                            handlerArg.object.callee &&
                            handlerArg.object.callee.name === "require" &&
                            handlerArg.object.arguments[0] &&
                            handlerArg.object.arguments[0].type === "Literal"
                        ) {
                            // Inline require: router.post('/x', require('./ctrl').handler)
                            const dir = path.dirname(sourceFile);
                            controllerFile = path
                                .normalize(path.join(dir, handlerArg.object.arguments[0].value))
                                .replace(/\\/g, "/");
                        }
                    }

                    const methodsToRegister = methodName === "all" ? ALL_METHODS_EXPANSION : [methodName.toUpperCase()];

                    for (const method of methodsToRegister) for (const variant of expandRoutePath(pathStr)) {
                        routes.push({
                            method,
                            receiverName: routeReceiver,
                            rawPath: variant,
                            pathTemplate: parseRoutePath(variant),
                            handlerId: `${sourceFile}#${line}`,
                            ...contracts,
                            controllerFile,
                            sourceFile,
                            line,
                        });
                    }
                }
            }
        }
    });

    return { routes, mounts, requires, exportedRouterName, notes };
}

/**
 * The server file a require / import path points at, from the file that wrote it: an exact match on the path
 * (with or without .js/.ts, or its index file) wins; otherwise the older suffix match is kept as a fallback.
 */
function resolveRequiredFile(fromDisplayPath, requirePath, fileAnalyses) {
    if (typeof requirePath !== "string" || !requirePath.startsWith(".")) return null; // a package, not our file
    const dir = path.dirname(fromDisplayPath);
    const resolved = path.normalize(path.join(dir, requirePath)).replace(/\\/g, "/");
    const bare = resolved.replace(/\.(c|m)?(js|ts)$/, "");
    const exact = fileAnalyses.find((fa) => {
        const disp = fa.displayPath.replace(/\\/g, "/");
        const noExt = disp.replace(/\.(c|m)?(js|ts)$/, "");
        return disp === resolved || noExt === bare || noExt === `${bare}/index`;
    });
    if (exact) return exact;
    const tail = requirePath.replace(/^(\.\.?\/)+/, "");
    return (
        fileAnalyses.find((fa) => {
            const disp = fa.displayPath.replace(/\\/g, "/");
            return disp.endsWith(`/${tail}`) || disp.replace(/\.(js|ts)$/, "").endsWith(`/${tail}`);
        }) || null
    );
}

/**
 * Resolve mount prefixes across multiple Express server files.
 *
 * @param {Array<{ filePath: string, displayPath: string }>} serverFiles
 * @returns {{ routes: Route[], notes: Array }}
 */
function parseExpressRoutes(serverFiles) {
    const fileAnalyses = [];
    const allNotes = [];

    for (const { filePath, displayPath } of serverFiles) {
        const source = fs.readFileSync(filePath, "utf8");
        const analysis = analyzeExpressFile(source, displayPath);
        fileAnalyses.push({ ...analysis, filePath, displayPath });
        allNotes.push(...analysis.notes);
    }

    // Map of normalized relative file paths to their analysis
    const fileByRelative = new Map();
    for (const fa of fileAnalyses) {
        fileByRelative.set(fa.displayPath.replace(/\\/g, "/"), fa);
    }

    // Mount graph (Run E). A router node is `${file}::${receiver}`; a file-level node `${file}::*` stands for the
    // router a file exports (module.exports = router / export default router). Each app.use(prefix, target) is an
    // edge parent -> child carrying the prefix. A route's full path is every chain of prefixes from a root (a node
    // nothing mounts) down to its router, so nested routers (app.use('/api', r); r.use('/users', users)) compose,
    // and a router mounted twice (/api/v1 and /api/v2) registers its routes once per mount.
    const incoming = new Map(); // childKey -> [{ parentKey, prefix }]
    const addEdge = (childKey, parentKey, prefix, unknown = false) => {
        if (!incoming.has(childKey)) incoming.set(childKey, []);
        incoming.get(childKey).push({ parentKey, prefix, unknown });
    };

    for (const fa of fileAnalyses) {
        for (const mount of fa.mounts) {
            const parentKey = `${fa.displayPath}::${mount.receiverName}`;
            if (mount.targetRequirePath) {
                const targetFA = resolveRequiredFile(fa.displayPath, mount.targetRequirePath, fileAnalyses);
                if (targetFA) addEdge(`${targetFA.displayPath}::*`, parentKey, mount.prefixTemplate, mount.prefixUnknown);
            } else if (mount.targetIdentifier) {
                // Same-file router mount: app.use('/api', router);
                addEdge(`${fa.displayPath}::${mount.targetIdentifier}`, parentKey, mount.prefixTemplate, mount.prefixUnknown);
            }
        }
    }

    // The node a receiver's routes hang off: its own same-file mount if it has one, else the file-level mount when
    // the receiver is what the file exports (or the file's export is unknown), else none (a root).
    const exportedBy = new Map(fileAnalyses.map((fa) => [fa.displayPath, fa.exportedRouterName]));
    function nodeFor(file, receiver) {
        const own = `${file}::${receiver}`;
        if (incoming.has(own)) return own;
        const exported = exportedBy.get(file);
        if (!exported || exported === receiver) {
            const fileKey = `${file}::*`;
            if (incoming.has(fileKey)) return fileKey;
        }
        return null;
    }
    const fileOf = (key) => key.slice(0, key.lastIndexOf("::"));
    const MAX_PREFIXES = 16;
    const memo = new Map();
    // A prefix is { segments, unknown }: unknown means some mount above it had a prefix that could not be read, so
    // only the segments below that mount are known (the route then matches calls by their trailing segments).
    const ROOT = [{ segments: [], unknown: false }];
    function prefixesOf(key, seen) {
        if (key === null) return ROOT;
        if (memo.has(key)) return memo.get(key);
        if (seen.has(key)) return ROOT; // mount cycle: stop here rather than loop
        seen.add(key);
        const out = [];
        const keys = new Set();
        for (const edge of incoming.get(key) || []) {
            const parentFile = fileOf(edge.parentKey);
            const parentReceiver = edge.parentKey.slice(parentFile.length + 2);
            for (const above of prefixesOf(nodeFor(parentFile, parentReceiver), seen)) {
                const full = edge.unknown
                    ? { segments: [], unknown: true }
                    : { segments: combineTemplates(above.segments, edge.prefix), unknown: above.unknown };
                const id = JSON.stringify(full);
                if (!keys.has(id) && out.length < MAX_PREFIXES) {
                    keys.add(id);
                    out.push(full);
                }
            }
        }
        seen.delete(key);
        const result = out.length ? out : ROOT;
        memo.set(key, result);
        return result;
    }

    // Assemble final Route records with mount prefixes resolved
    const finalRoutes = [];

    for (const fa of fileAnalyses) {
        for (const route of fa.routes) {
            const prefixes = prefixesOf(nodeFor(fa.displayPath, route.receiverName), new Set());
            const { receiverName, rawPath, pathTemplate, ...rest } = route;
            for (const prefix of prefixes) {
                const record = {
                    ...rest,
                    pathTemplate: combineTemplates(prefix.segments, route.pathTemplate),
                    controllerFile: route.controllerFile || null,
                };
                if (prefix.unknown) record.prefixUnknown = true;
                finalRoutes.push(record);
            }
        }
    }

    // Opaque scopes (Run E5): a route file that could not be parsed may hold the route a call needs. Every path it
    // could serve — each prefix it is mounted under, or the whole API when nothing mounts it — is an opaque scope,
    // and a call inside one that matches no known route is skipped with a note instead of reported as CR-1/2/3.
    const opaqueScopes = [];
    for (const fa of fileAnalyses) {
        if (!fa.unparseable) continue;
        const fileKey = `${fa.displayPath}::*`;
        if (incoming.has(fileKey)) {
            for (const prefix of prefixesOf(fileKey, new Set())) {
                opaqueScopes.push({
                    sourceFile: fa.displayPath,
                    pathTemplate: [...prefix.segments, { kind: "splat" }],
                    prefixUnknown: prefix.unknown || undefined,
                });
            }
        } else if (fa.routeLike) {
            opaqueScopes.push({ sourceFile: fa.displayPath, pathTemplate: [{ kind: "splat" }] });
        }
    }

    return { routes: finalRoutes, notes: allNotes, opaqueScopes };
}

module.exports = {
    analyzeExpressFile,
    parseExpressRoutes,
};
