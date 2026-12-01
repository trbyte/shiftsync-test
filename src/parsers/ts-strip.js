"use strict";
/**
 * src/parsers/ts-strip.js — TypeScript backend files to plain JavaScript (Run E5).
 *
 * The Express parsers use acorn, which reads JavaScript only, so TypeScript backends (server/src/index.ts) used to
 * be skipped whole with an `unparseable-js` note. This module removes the type-only syntax and hands acorn the
 * JavaScript that is left. It is a "blank out" transform, not a compiler:
 *
 *   - every removed character becomes a space and every newline is kept, so line numbers in findings and notes
 *     are exactly the lines of the .ts file (columns may shift only where `export =` / `import x =` are rewritten);
 *   - nothing is added that is not in the file, so no route, query or body key can appear that the author did not
 *     write;
 *   - a construct that needs real code generation (a namespace with values, decorators) is not attempted: the file
 *     is returned as null and the caller keeps its old behaviour (one `unparseable-js` note, nothing checked in that
 *     file, and its routes' scope is opaque — see express-routes.js). An enum becomes `var Name = {}` and a
 *     constructor parameter property loses its modifier: neither carries a route, a query or a body key.
 *
 * Removed: type annotations (`: T`), type parameters and arguments (`<T>`), `as T` / `satisfies T`, `<T>x`, the
 * non-null `!`, optional `?` and definite `!` markers, interface / type alias / declare / overload declarations,
 * `import type` / `export type` and type-only specifiers, `implements` clauses, and the class modifiers
 * public / private / protected / readonly / abstract / override / declare. Rewritten: `import x = require("y")`
 * -> `const x = require("y")`, `export = x` -> `module.exports = x`.
 */

const babelParser = require("@babel/parser");

const TS_EXT = /\.(ts|mts|cts)$/i;
const CLASS_MODIFIER_RE = /\b(public|private|protected|readonly|abstract|override|declare)\b/g;

/** Node types that are type-only statements: removed whole. */
const TYPE_ONLY_STATEMENTS = new Set([
    "TSInterfaceDeclaration",
    "TSTypeAliasDeclaration",
    "TSDeclareFunction",
    "TSDeclareMethod",
    "TSIndexSignature",
]);

/**
 * Node types this transform will not attempt. Decorators are left alone on purpose: decorator-routed backends
 * (@Get("/users")) declare routes this tool does not read, so such a file stays opaque (its calls are skipped with a
 * note, never reported as missing endpoints).
 */
const NEEDS_CODEGEN = new Set(["Decorator"]);

class Unsupported extends Error {}
const UNSUPPORTED_LABEL = {
    Decorator: "decorator",
    TSModuleDeclaration: "namespace",
};

function isTypeScriptFile(sourceFile) {
    return TS_EXT.test(String(sourceFile || ""));
}

/**
 * @param {string} source
 * @param {string} sourceFile  only the extension is used
 * @returns {string|null}  JavaScript with the same line layout, or null when the file cannot be stripped safely
 */
function stripTypeScript(source, sourceFile) {
    return toJavaScript(source, sourceFile).code;
}

/**
 * Same as stripTypeScript, with the reason a TypeScript file was not stripped.
 * @returns {{ code: string|null, reason: string|null }}
 */
function toJavaScript(source, sourceFile) {
    if (!isTypeScriptFile(sourceFile)) return { code: source, reason: null };
    let ast;
    try {
        ast = babelParser.parse(source, {
            sourceType: "unambiguous",
            plugins: ["typescript"],
            errorRecovery: false,
            // (x as T): the parentheses become a node of their own, so `x`'s end is never past a ")" we must keep
            createParenthesizedExpressions: true,
            allowReturnOutsideFunction: true,
            allowAwaitOutsideFunction: true,
        });
    } catch (err) {
        return { code: null, reason: `TypeScript syntax error: ${String(err.message).slice(0, 120)}` };
    }

    const edits = []; // { start, end, text } — text null means blank (spaces, newlines kept)
    const blank = (start, end, statement = false) => {
        if (end > start) edits.push({ start, end, text: null, statement });
    };
    const replace = (start, end, text) => edits.push({ start, end, text, statement: false });

    // Names declared only as types in this file: `export default IUser` of an interface is type-only too.
    const typeNames = new Set();
    for (const statement of ast.program.body) {
        const decl = statement.type === "ExportNamedDeclaration" && statement.declaration ? statement.declaration : statement;
        if ((decl.type === "TSInterfaceDeclaration" || decl.type === "TSTypeAliasDeclaration") && decl.id) {
            typeNames.add(decl.id.name);
        }
    }

    try {
        visit(ast.program, null, null);
    } catch (err) {
        if (err instanceof Unsupported) {
            return { code: null, reason: `TypeScript ${UNSUPPORTED_LABEL[err.message] || err.message} needs compilation` };
        }
        throw err;
    }

    function visitChildren(node) {
        for (const key of Object.keys(node)) {
            if (key === "loc" || key === "extra" || key === "leadingComments" || key === "trailingComments") continue;
            if (key === "innerComments" || key === "comments") continue;
            const value = node[key];
            if (Array.isArray(value)) {
                for (const child of value) if (child && typeof child.type === "string") visit(child, node, key);
            } else if (value && typeof value.type === "string") {
                visit(value, node, key);
            }
        }
    }

    function visit(node, parent, key) {
        if (node.type === "TSEnumDeclaration") {
            if (node.declare) return blank(node.start, node.end, true);
            // enum Role { Admin, User }  ->  var Role = {};   The members are never evaluated by this tool, so an
            // empty object keeps every reference (Role.Admin) parseable without inventing values.
            const prefix = `var ${node.id.name} = {};`;
            const blanked = source.slice(node.start, node.end).replace(/[^\r\n]/g, " ");
            let firstBreak = blanked.search(/[\r\n]/);
            if (firstBreak === -1) firstBreak = blanked.length;
            return replace(node.start, node.end, prefix + blanked.slice(Math.min(prefix.length, firstBreak)));
        }
        if (node.type === "TSParameterProperty") {
            // constructor(private readonly svc: Svc): the modifiers go; the `this.svc = svc` they imply is not needed
            // for static checks (no route, query or body key lives in it).
            blankModifiers(node.start, node.parameter.start);
            return visit(node.parameter, node, "parameter");
        }
        if (NEEDS_CODEGEN.has(node.type)) throw new Unsupported(node.type);
        if (node.type === "TSModuleDeclaration") {
            if (node.declare || node.kind === "global") return blank(node.start, node.end, true);
            throw new Unsupported(node.type);
        }
        if (TYPE_ONLY_STATEMENTS.has(node.type)) return blank(node.start, node.end, true);
        if (node.type === "VariableDeclaration" && node.declare) return blank(node.start, node.end, true);
        if ((node.type === "ClassDeclaration" || node.type === "ClassExpression") && node.declare) {
            return blank(node.start, node.end, true);
        }

        // function h(this: Window, e) -> the `this` parameter is type-only; it goes with its comma.
        if (Array.isArray(node.params) && node.params.length && node.params[0].type === "Identifier" &&
            node.params[0].name === "this") {
            const first = node.params[0];
            blank(first.start, node.params.length > 1 ? node.params[1].start : first.end);
        }

        // Type positions: removed with everything inside them.
        if (
            node.type === "TSTypeAnnotation" ||
            node.type === "TSTypeParameterDeclaration" ||
            node.type === "TSTypeParameterInstantiation"
        ) {
            return blank(node.start, node.end);
        }

        switch (node.type) {
            case "ImportDeclaration":
                if (node.importKind === "type") return blank(node.start, node.end, true);
                blankTypeSpecifiers(node.specifiers, node.end);
                break;
            case "ExportNamedDeclaration":
                if (node.exportKind === "type") return blank(node.start, node.end, true);
                if (node.declaration && isTypeOnlyDeclaration(node.declaration)) {
                    return blank(node.start, node.end, true);
                }
                blankTypeSpecifiers(node.specifiers, node.end);
                break;
            case "ExportDefaultDeclaration":
                if (node.declaration && node.declaration.type === "Identifier" && typeNames.has(node.declaration.name)) {
                    return blank(node.start, node.end, true);
                }
                if (node.declaration && isTypeOnlyDeclaration(node.declaration)) {
                    return blank(node.start, node.end, true);
                }
                break;
            case "ExportAllDeclaration":
                if (node.exportKind === "type") return blank(node.start, node.end, true);
                break;
            case "TSImportEqualsDeclaration":
                if (node.importKind === "type") return blank(node.start, node.end, true);
                if (!node.moduleReference || node.moduleReference.type !== "TSExternalModuleReference") {
                    throw new Unsupported("import alias");
                }
                if (node.isExport) throw new Unsupported("export import");
                // import x = require("y")  ->  const x = require("y")   ("import" and "const " are both 6 long)
                replace(node.start, node.start + 6, "const ");
                return;
            case "TSExportAssignment":
                // export = router  ->  module.exports = router
                replace(node.start, node.expression.start, "module.exports = ");
                visit(node.expression, node, "expression");
                return;
            case "TSAsExpression":
            case "TSSatisfiesExpression":
                visit(node.expression, node, "expression");
                return blank(node.expression.end, node.end);
            case "TSTypeAssertion":
                blank(node.start, node.expression.start);
                return visit(node.expression, node, "expression");
            case "TSNonNullExpression":
                visit(node.expression, node, "expression");
                return blank(node.expression.end, node.end);
            case "TSInstantiationExpression":
                visit(node.expression, node, "expression");
                return blank(node.expression.end, node.end);
            case "Identifier":
                if (node.optional || node.definite) blankMarker(node.start + node.name.length, node.end, node.optional ? "?" : "!");
                break;
            case "ClassDeclaration":
            case "ClassExpression":
                if (node.abstract) blankWord(node.start, node.id ? node.id.start : node.body.start, "abstract");
                if (node.implements && node.implements.length) {
                    const from = node.superClass ? node.superClass.end : node.id ? node.id.end : node.start;
                    const keyword = source.indexOf("implements", from);
                    if (keyword !== -1 && keyword < node.implements[0].start) {
                        blank(keyword, node.implements[node.implements.length - 1].end);
                    }
                    // the implemented types themselves are inside the blanked range: do not visit them
                    for (const k of Object.keys(node)) {
                        if (k === "implements") continue;
                        const v = node[k];
                        if (k === "loc" || k === "extra") continue;
                        if (Array.isArray(v)) v.forEach((c) => c && typeof c.type === "string" && visit(c, node, k));
                        else if (v && typeof v.type === "string") visit(v, node, k);
                    }
                    return;
                }
                break;
            case "ClassProperty":
            case "ClassPrivateProperty":
            case "ClassAccessorProperty":
            case "ClassMethod":
            case "ClassPrivateMethod":
                if (node.declare || node.abstract) return blank(node.start, node.end, true);
                if (node.key) {
                    blankModifiers(node.start, node.key.start);
                    if (node.optional || node.definite) {
                        const after = node.value ? node.value.start : node.typeAnnotation ? node.typeAnnotation.start : node.end;
                        blankMarker(node.key.end, after, node.optional ? "?" : "!");
                    }
                }
                break;
            case "ObjectMethod":
                if (node.optional && node.key) blankMarker(node.key.end, node.params.length ? node.params[0].start : node.end, "?");
                break;
            default:
                break;
        }
        visitChildren(node);
    }

    function isTypeOnlyDeclaration(declaration) {
        return (
            TYPE_ONLY_STATEMENTS.has(declaration.type) ||
            (declaration.type === "TSModuleDeclaration" && declaration.declare) ||
            (declaration.type === "VariableDeclaration" && declaration.declare) ||
            (declaration.type === "TSEnumDeclaration" && declaration.declare) ||
            (declaration.type === "ClassDeclaration" && declaration.declare)
        );
    }

    /** `{ type A, B }`: the type-only specifier and the comma after it go; `{ }` is still valid JavaScript. */
    function blankTypeSpecifiers(specifiers, statementEnd) {
        if (!specifiers) return;
        specifiers.forEach((spec, i) => {
            if (spec.importKind !== "type" && spec.exportKind !== "type") return;
            const next = specifiers[i + 1];
            let end = spec.end;
            if (next) end = next.start;
            else {
                const comma = source.slice(spec.end, statementEnd).match(/^\s*,/);
                if (comma) end = spec.end + comma[0].length;
            }
            blank(spec.start, end);
        });
    }

    function blankModifiers(from, to) {
        const text = source.slice(from, to);
        CLASS_MODIFIER_RE.lastIndex = 0;
        let match;
        while ((match = CLASS_MODIFIER_RE.exec(text))) blank(from + match.index, from + match.index + match[0].length);
    }

    function blankWord(from, to, word) {
        const at = source.slice(from, to).search(new RegExp(`\\b${word}\\b`));
        if (at !== -1) blank(from + at, from + at + word.length);
    }

    function blankMarker(from, to, marker) {
        const at = source.slice(from, to).indexOf(marker);
        if (at !== -1) blank(from + at, from + at + 1);
    }

    return { code: applyEdits(source, edits), reason: null };
}

/** Apply non-overlapping edits; an edit inside a larger blanked range is dropped (the outer range wins). */
function applyEdits(source, edits) {
    edits.sort((a, b) => a.start - b.start || b.end - a.end);
    const kept = [];
    let coveredTo = -1;
    for (const edit of edits) {
        if (edit.start < coveredTo) continue; // nested in an earlier, larger edit
        kept.push(edit);
        coveredTo = edit.end;
    }
    let out = "";
    let at = 0;
    for (const edit of kept) {
        out += source.slice(at, edit.start);
        const original = source.slice(edit.start, edit.end);
        if (edit.text === null) {
            let spaced = original.replace(/[^\r\n]/g, " ");
            // A removed statement leaves an empty statement, so the code around it cannot run together (ASI).
            if (edit.statement && spaced.length) spaced = ";" + spaced.slice(1);
            out += spaced;
        } else {
            out += edit.text;
        }
        at = edit.end;
    }
    return out + source.slice(at);
}

module.exports = { stripTypeScript, toJavaScript, isTypeScriptFile };
