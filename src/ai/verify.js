"use strict";
/**
 * src/ai/verify.js — checks an AI fix against facts about the scanned project.
 *
 * These checks flag fixes that cannot work in THIS project: SQL that names a table or column the schema does not have,
 * an ORM (the tool's scope is raw `pg`, TRD D2), or a package the project does not depend on. They never prove a fix is
 * right. Each returns null when it cannot check (no schema, no SQL, no package.json), so they stay quiet when unsure.
 */

const fs = require("fs");
const path = require("path");
const { builtinModules } = require("module");

const ORMS = /\b(prisma|sequelize|typeorm|knex|mongoose|drizzle|objection|bookshelf|mikro-?orm)\b/gi;
// A statement's shape, not just a verb: `method: 'DELETE'` or `router.delete(...)` are not SQL.
const SQL_STATEMENT = /\bselect\b[\s\S]*\bfrom\b|\binsert\s+into\b|\bupdate\s+[a-z_][\w.]*\s+set\b|\bdelete\s+from\b/i;

// Words that can appear in SQL without being a table or column. Function names are skipped by the "(" rule instead.
const SQL_WORDS = new Set(
    [
        "select from where and or not null is in insert into values update set delete returning",
        "on conflict do nothing join left right inner outer full cross group by order asc desc",
        "limit offset having distinct as case when then else end like ilike between exists all any",
        "union intersect except true false default with recursive using lateral nulls first last",
        "filter over partition window primary key references cascade restrict constraint",
        "current_timestamp current_date current_time localtimestamp interval array only some collate",
        "excluded text int integer bigint smallint varchar char boolean bool timestamp timestamptz",
        "date time numeric decimal real double precision serial bigserial uuid json jsonb bytea zone at",
    ]
        .join(" ")
        .split(" "),
);

/** Facts about the scanned project that every answer is checked against. Built once per scan. */
function projectFacts(registry, root) {
    const schemaNames = new Set();
    for (const table of (registry && registry.tables) || []) {
        addName(schemaNames, table.name);
        for (const col of table.columns || []) addName(schemaNames, col.name);
    }
    return { schemaNames, packages: root ? readPackages(root) : null };
}

function addName(set, name) {
    if (!name) return;
    const lower = String(name).toLowerCase();
    set.add(lower);
    set.add(lower.split(".").pop()); // "public.users" -> also "users"
}

/**
 * Dependency names from package.json files in the project root and up to two folders below it (for example
 * client/ and server/, or apps/api/), skipping node_modules. null when the project has no package.json at all.
 */
function readPackages(root) {
    const found = new Set();
    let files = 0;
    const visit = (dir, depth) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            if (e.isFile() && e.name === "package.json") {
                try {
                    const pkg = JSON.parse(fs.readFileSync(path.join(dir, e.name), "utf8"));
                    files++;
                    for (const key of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
                        Object.keys(pkg[key] || {}).forEach((n) => found.add(n));
                    }
                } catch {
                    /* unreadable package.json: ignore it */
                }
            } else if (e.isDirectory() && depth < 2 && e.name !== "node_modules" && !e.name.startsWith(".")) {
                visit(path.join(dir, e.name), depth + 1);
            }
        }
    };
    visit(root, 0);
    return files ? found : null;
}

/** Drop escape backslashes before quotes and backslashes (models often write \" for "), however deeply nested. */
function unescapeQuotes(s) {
    let prev;
    let out = String(s || "");
    do {
        prev = out;
        out = out.replace(/\\(["'`\\])/g, "$1");
    } while (out !== prev);
    return out;
}

/** String literals in `code` that hold a SQL statement. */
function sqlLiterals(code) {
    const parts = [];
    const literal = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
    let m;
    while ((m = literal.exec(code))) {
        if (SQL_STATEMENT.test(m[2])) parts.push({ quote: m[1], text: unescapeQuotes(m[2]) });
    }
    return parts;
}

/**
 * The SQL inside a line of code, so the JavaScript around it (query arguments, variables) is never read as SQL.
 * Tried in order: string literals as written; string literals after removing the model's escapes (it often writes
 * \"SELECT ...\",\n [args]); the whole line, only if it is bare SQL.
 */
function sqlParts(code) {
    const written = sqlLiterals(code);
    if (written.length) return written;
    const cleaned = unescapeQuotes(code).replace(/\\[nrt]/g, " ");
    const unescaped = sqlLiterals(cleaned);
    if (unescaped.length) return unescaped;
    return SQL_STATEMENT.test(cleaned) ? [{ quote: "", text: cleaned }] : [];
}

/**
 * Table or column names used in the SQL of `code` that the project's schema does not have.
 * Returns [] when every name is known, null when it cannot check (no schema, or no SQL in the code).
 */
function unknownSchemaNames(code, facts) {
    if (!code || !facts || !facts.schemaNames || facts.schemaNames.size === 0) return null;
    const parts = sqlParts(String(code));
    if (!parts.length) return null;
    const unknown = new Set();
    for (const part of parts) {
        let sql = part.text
            .replace(/--[^\n]*/g, " ") // SQL comments are not names
            .replace(/\/\*[\s\S]*?\*\//g, " ")
            .replace(/\$\{[^}]*\}/g, " ") // ${...} template parts
            .replace(/\$\d+/g, " "); // $1 placeholders
        if (part.quote !== "'") sql = sql.replace(/'(?:[^']|'')*'/g, " "); // string values inside the SQL
        // Aliases right after a known table name ("FROM users u", "JOIN users AS u") are not schema names.
        const aliases = new Set();
        const aliasRe = /\b([a-z_][\w.]*)\s+(?:as\s+)?([a-z_]\w*)/gi;
        let a;
        while ((a = aliasRe.exec(sql))) {
            if (facts.schemaNames.has(a[1].toLowerCase()) && !SQL_WORDS.has(a[2].toLowerCase())) {
                aliases.add(a[2].toLowerCase());
            }
        }
        const word = /[A-Za-z_][A-Za-z0-9_]*/g;
        let w;
        while ((w = word.exec(sql))) {
            const name = w[0];
            const lower = name.toLowerCase();
            const before = sql.slice(0, w.index);
            const after = sql.slice(w.index + name.length);
            if (SQL_WORDS.has(lower) || aliases.has(lower)) continue;
            if (/^\s*\(/.test(after)) continue; // function call: count(...), coalesce(...)
            if (/^\s*\./.test(after)) continue; // qualifier: u.name, excluded.name, public.users
            if (/\bas\s+$/i.test(before) || /::\s*$/.test(before)) continue; // alias or ::type
            if (/"\s*$/.test(before) && /^\s*"/.test(after)) continue; // "quotedAlias"
            if (facts.schemaNames.has(lower)) continue;
            unknown.add(name);
        }
    }
    return [...unknown];
}

/** ORM names in a fix (the tool's scope is raw `pg`). Always checkable: returns [] when none. */
function ormMentions(text) {
    const found = new Set();
    for (const m of String(text || "").matchAll(ORMS)) found.add(m[1].toLowerCase());
    return [...found];
}

/**
 * Packages a fix requires or imports that the project does not depend on (Node built-ins and relative paths are fine).
 * Returns [] when all are known, null when it cannot check (the project has no package.json).
 */
function unknownPackages(code, facts) {
    if (!facts || !facts.packages) return null;
    const unknown = new Set();
    const spec = /\brequire\(\s*['"]([^'"]+)['"]\s*\)|\bfrom\s+['"]([^'"]+)['"]|\bimport\s+['"]([^'"]+)['"]/g;
    for (const m of String(code || "").matchAll(spec)) {
        const target = m[1] || m[2] || m[3];
        if (/^[./]/.test(target) || target.startsWith("node:")) continue;
        const parts = target.split("/");
        const name = target.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
        if (builtinModules.includes(name) || facts.packages.has(name)) continue;
        unknown.add(name);
    }
    return [...unknown];
}

/** Text without SQL and JS comments (--, /* *\/, //), so commented-out statements are not read as a fix. */
function withoutComments(text) {
    return String(text || "")
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/--[^\n]*/g, " ")
        .replace(/(^|[^:])\/\/[^\n]*/g, "$1 "); // JS line comments, not the // in "http://"
}

/**
 * A fix that changes the database schema: ALTER TABLE, RENAME COLUMN or CREATE TABLE in the fix (comments ignored), or
 * the quoted code is in a .sql file (a schema or migration). Other queries may depend on what it changes.
 */
function schemaChange(text, quotedFile) {
    if (quotedFile && /\.sql$/i.test(String(quotedFile))) return true;
    return /\balter\s+table\b|\brename\s+column\b|\bcreate\s+table\b/i.test(withoutComments(text));
}

/**
 * SQL in a fix that deletes data or schema objects: DROP TABLE, DROP COLUMN, ALTER TABLE ... DROP, TRUNCATE, or
 * DELETE FROM without WHERE. Case-insensitive; text inside comments (--, /* *\/, //) is ignored. Returns the kinds
 * found, [] when none. A warning for a person, not proof: prose that names such a statement is flagged too.
 */
function destructiveSql(text) {
    const s = withoutComments(text);
    const found = [];
    if (/\bdrop\s+table\b/i.test(s)) found.push("DROP TABLE");
    if (/\bdrop\s+column\b/i.test(s)) found.push("DROP COLUMN");
    if (/\balter\s+table\s+[\w."]+\s+drop\b/i.test(s) && !found.includes("DROP COLUMN")) found.push("ALTER TABLE ... DROP");
    // TRUNCATE as SQL ("TRUNCATE users;", "TRUNCATE TABLE x"), not the English word ("truncate the string")
    if (/\btruncate\s+table\b/i.test(s) || /\btruncate\s+[a-z_"][\w."]*\s*(;|$|[`'")])/im.test(s)) found.push("TRUNCATE");
    // DELETE FROM <table> with no WHERE before the statement ends (; or the end of the string literal)
    for (const m of s.matchAll(/\bdelete\s+from\s+[\w."]+/gi)) {
        const rest = s.slice(m.index + m[0].length);
        const end = rest.search(/[;`'"]/);
        if (!/\bwhere\b/i.test(end === -1 ? rest : rest.slice(0, end))) {
            found.push("DELETE FROM without WHERE");
            break;
        }
    }
    return found;
}

/**
 * Files of a finding that no longer exist under the project root: its own file, and the Express handler's file for
 * cross-layer findings. [] when they are all there. Without them the AI would get no code to quote.
 */
function missingFiles(finding, root) {
    const files = [...new Set([finding && finding.sourceFile, finding && finding.handlerFile].filter(Boolean))];
    return files.filter((f) => !fs.existsSync(path.resolve(root || ".", f)));
}

/**
 * The AI's opinion on whether a finding is a real problem: "yes" / "no" / "unsure", or null for anything else (never
 * guessed) and when no AI answered. ADVICE ONLY (TRD D4): it never hides a finding and never feeds Precision/Recall.
 */
const CONFLICT_VERDICTS = ["yes", "no", "unsure"];
function conflictVerdict(answer) {
    if (!answer || answer.provider === "none") return null;
    const v = String(answer.isRealConflict || "")
        .trim()
        .toLowerCase();
    return CONFLICT_VERDICTS.includes(v) ? v : null;
}

module.exports = {
    projectFacts,
    unknownSchemaNames,
    ormMentions,
    unknownPackages,
    readPackages,
    unescapeQuotes,
    conflictVerdict,
    CONFLICT_VERDICTS,
    missingFiles,
    destructiveSql,
    schemaChange,
};
