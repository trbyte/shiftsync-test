"use strict";
/**
 * src/ai/redact.js — masks secrets in code before it goes to an AI or into the AI log (LLM_LOG_FILE).
 *
 * Pure (no files, no network). maskSecrets(text, { keep }) -> { text, count }. Each secret becomes "[masked]"; in a
 * database URL only the password, in an assignment only the value. Never masked: SQL placeholders ($1), template
 * parts (${...}), names in `keep` (the schema's table and column names) and values under 6 characters.
 * A multi-line private key keeps its line count (each line becomes "[masked]"), so snippet line numbers stay right.
 */

const MASK = "[masked]";
const MIN_SECRET = 6;

/** Applied in this order. Each has a named group "secret"; the optional "pre" and "post" groups are kept as written. */
const SECRET_PATTERNS = [
    // A whole key block, or a block cut by the snippet window (its END or its BEGIN is outside the lines sent).
    {
        name: "private key",
        re: /(?<secret>-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$))/g,
    },
    { name: "private key (begin outside)", re: /^(?<secret>[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)/g },
    { name: "bearer token", re: /(?<pre>\bBearer\s+)(?<secret>[A-Za-z0-9._~+/=-]{16,})/g },
    { name: "JWT", re: /(?<secret>\beyJ[\w-]+\.[\w-]+\.[\w-]+)/g },
    { name: "Google key", re: /(?<secret>AIza[0-9A-Za-z_-]{35})/g },
    { name: "sk- key", re: /(?<secret>\bsk-[A-Za-z0-9_-]{20,})/g },
    { name: "GitHub token", re: /(?<secret>\bgh[pousr]_[A-Za-z0-9]{30,})/g },
    { name: "Slack token", re: /(?<secret>\bxox[abprs]-[A-Za-z0-9-]{10,})/g },
    { name: "database URL password", re: /(?<pre>\bpostgres(?:ql)?:\/\/[^:\s/@'"`]+:)(?<secret>[^@\s'"`]+)(?=@)/gi },
    // No \b before the name, so JWT_SECRET, DB_PASSWORD, accessToken and apiKey are caught too; == and === as well.
    {
        name: "assignment",
        re: /(?<pre>(?:password|passwd|pwd|secret|token|api[_-]?key)["'`]?\s*[:=]=?=?\s*(?<q>["'`]))(?<secret>[^"'`\r\n]*)(?<post>\k<q>)/gi,
    },
];

/** A literal worth masking: not short, not already masked, not a $1 placeholder or ${...} part, not a schema name. */
function worthMasking(value, keep) {
    if (value.length < MIN_SECRET || value.includes(MASK)) return false;
    if (/^\$\d+$/.test(value) || value.includes("${")) return false;
    return !(keep && keep.has(value.toLowerCase()));
}

/** `text` with every secret replaced by "[masked]", and how many were replaced. */
function maskSecrets(text, options = {}) {
    let out = String(text == null ? "" : text);
    let count = 0;
    for (const p of SECRET_PATTERNS) {
        out = out.replace(p.re, (...args) => {
            const g = args[args.length - 1];
            if (!worthMasking(g.secret, options.keep)) return args[0];
            count++;
            const masked = g.secret
                .split("\n")
                .map(() => MASK)
                .join("\n"); // one "[masked]" per line: the line count stays the same
            return `${g.pre || ""}${masked}${g.post || ""}`;
        });
    }
    return { text: out, count };
}

module.exports = { maskSecrets, SECRET_PATTERNS, MASK };
