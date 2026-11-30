"use strict";
/**
 * report/terminal.js — Finding[] -> stdout
 *
 * Severity drives presentation and the exit code (TRD §4.4): errors red, warnings yellow.
 * Certainty is shown as a small marker: [deterministic] or [best-effort] (heuristic). It never changes the icon.
 * Skipped-with-note items (D3) and unparseable input are shown as notices, never as problems.
 */

const useColor =
    process.env.NO_COLOR === undefined &&
    process.env.FORCE_COLOR !== "0" &&
    (process.env.FORCE_COLOR !== undefined || process.stdout.isTTY);

const path = require("path");
const { conflictVerdict, destructiveSql, schemaChange } = require("../ai/verify");
const { reasonText, howToGetAi, selfCheck } = require("../ai/hints");

const paint = (code) => (text) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : String(text));
const red = paint(31);
const green = paint(32);
const yellow = paint(33);
const cyan = paint(36);
const grey = paint(90);
const bold = paint(1);

/** True in terminals known to render OSC 8 hyperlinks: Windows Terminal, VS Code, iTerm2, WezTerm. Never in CI. */
function supportsHyperlinks(env = process.env) {
    if (!useColor || env.CI) return false;
    return Boolean(
        env.WT_SESSION ||
        env.TERM_PROGRAM === "vscode" ||
        env.TERM_PROGRAM === "iTerm.app" ||
        env.TERM_PROGRAM === "WezTerm",
    );
}

/**
 * A source location: "path:line:1". When root is set and the terminal supports OSC 8 hyperlinks, wraps in a
 * file:// link so the path is clickable. Falls back to plain text in CI, --json, piped output, etc.
 */
function fileLink(relPath, line, { root = null, env = process.env } = {}) {
    const display = `${relPath}:${line}:1`;
    if (!root || !supportsHyperlinks(env)) return grey(display);
    const abs = path.resolve(root, relPath).replace(/\\/g, "/");
    // VS Code understands vscode://file/path:line:col; other terminals get a plain file:// URI (no line in the URI —
    // appending :line to a file:// path makes it invalid on Windows).
    const uri = env.TERM_PROGRAM === "vscode"
        ? `vscode://file/${abs}:${line}:1`
        : `file:///${abs.replace(/^\//, "")}`;
    return grey(`\x1b]8;;${uri}\x1b\\${display}\x1b]8;;\x1b\\`);
}

/**
 * Lines shown when no AI answered:
 *   Why: <short reason per wanted tier>
 *   To get an AI answer: <steps for exactly those reasons>, then "select this issue again"
 *   Check it yourself: <one manual check for the rule>   (a checklist, not an AI answer)
 *   Details: <raw error text, for bug reports>
 */
function formatNoAi(ai, meta, finding) {
    const out = [];
    out.push(`    ${yellow("AI unavailable — the static finding above still applies.")}`);
    const unavailable = Array.isArray(ai.unavailable) ? ai.unavailable : [];
    const why = unavailable.length ? unavailable.map(reasonText).join(" · ") : "no AI provider configured";
    out.push(`    ${yellow(`Why: ${why}`)}`);
    out.push(`    ${bold("To get an AI answer:")}`);
    for (const step of howToGetAi(unavailable, meta.providerMode, meta.pinned)) out.push(`      ${cyan("•")} ${step}`);
    const check = selfCheck(finding);
    if (check) out.push(`    ${bold("Check it yourself:")} ${check}`);
    // Raw error text, for bug reports. Left out when the only reasons are settings (already explained above).
    const settingsOnly = unavailable.length > 0 && unavailable.every((u) => ["off", "no-key"].includes(u.kind));
    if (ai.fallbackReason && ai.fallbackReason !== "no AI provider configured" && !settingsOnly) {
        const details = String(ai.fallbackReason).replace(/\s+/g, " ").slice(0, 160);
        out.push(`    ${grey(`Details: ${details}`)}`);
    }
    return out;
}

/** [deterministic] or [best-effort]: the certainty axis, separate from severity. */
function certaintyMarker(finding) {
    if (!finding.certainty) return "";
    return grey(finding.certainty === "deterministic" ? "[deterministic]" : "[best-effort]");
}

/**
 * The automatic checks that failed, as short sentences ([] = none failed). Shown in one line even without --verbose:
 * an invented line of code is the main mistake a small model makes, and nothing else on screen would say so.
 */
function failedChecks(c) {
    const failed = [];
    if (c.quotedCodeFound === false) failed.push("the quoted code was not found in the file (the AI may have invented it)");
    if (c.onTopic === false) failed.push("the answer does not mention the names in this finding");
    if (c.changesCode === false) failed.push("the suggested fix changes nothing");
    if (Array.isArray(c.unknownSchemaNames) && c.unknownSchemaNames.length) {
        failed.push(`the fix uses names not in the schema: ${c.unknownSchemaNames.join(", ")}`);
    }
    if (Array.isArray(c.ormSuggested) && c.ormSuggested.length) {
        failed.push(`the fix suggests an ORM (${c.ormSuggested.join(", ")}); this project uses raw pg`);
    }
    if (Array.isArray(c.unknownPackages) && c.unknownPackages.length) {
        failed.push(`the fix uses packages not in package.json: ${c.unknownPackages.join(", ")}`);
    }
    return failed;
}

/**
 * One finding, with the AI answer when there is one. Default: finding details, the AI header, cause and fix.
 * options.verbose (--verbose) adds the AI opinion, every automatic check and why the model was picked.
 */
function formatFinding(finding, options = {}) {
    const verbose = Boolean(options.verbose);
    const lines = [];
    const marker = finding.severity === "warning" ? yellow("▲") : red("✖");
    const label = finding.severity === "warning" ? yellow(finding.rule) : red(finding.rule);
    const certainty = certaintyMarker(finding);

    lines.push(`${marker} ${bold(label)}${certainty ? ` ${certainty}` : ""}  ${finding.message}`);

    const didYouMean = () => {
        if (!finding.suggestion) return;
        const score = typeof finding.similarity === "number" ? ` ${grey(`(similarity ${finding.similarity.toFixed(2)})`)}` : "";
        lines.push(`    ${cyan(`Did you mean '${finding.suggestion}'?`)}${score}`);
    };

    // Format depending on boundary (XR vs CR vs DR)
    if (finding.rule.startsWith("XR-")) {
        if (finding.method && finding.path) lines.push(`    Call   : ${finding.method} ${finding.path}`);
        if (finding.table) {
            lines.push(`    Table  : ${finding.table}`);
        }
        const clientField = finding.field || finding.clientField;
        if (clientField) {
            const column = finding.column || finding.targetColumn;
            lines.push(`    Field  : ${clientField}${column ? ` ➔ ${cyan(column)}` : ""}`);
        }
        didYouMean();
    } else if (finding.rule.startsWith("CR-")) {
        if (finding.method) {
            const methodDisplay = finding.expectedMethods
                ? `${finding.method} ${grey(`(expected: ${finding.expectedMethods.join("/")})`)}`
                : finding.method;
            lines.push(`    Method : ${methodDisplay}`);
        }
        if (finding.path) {
            lines.push(`    Path   : ${finding.path}`);
        }
        if (finding.expectedPath) {
            lines.push(`    Target : ${cyan(finding.expectedPath)}`);
        }
        if (finding.field) lines.push(`    Field  : ${finding.field}`);
        didYouMean();
    } else {
        lines.push(`    Table  : ${finding.table === null ? grey("(ambiguous scope)") : finding.table}`);
        lines.push(`    Column : ${finding.column}`);
        if (finding.suggestion) {
            lines.push(
                `    ${cyan(`Did you mean '${finding.suggestion}'?`)} ${grey(
                    `(similarity ${finding.similarity.toFixed(2)})`,
                )}`,
            );
        }
    }

    if (finding.lineage) {
        lines.push(`    Lineage: ${finding.lineage.join(" ➔ ")}`);
    }

    lines.push(`    Source : ${fileLink(finding.sourceFile, finding.line, { root: options.root })}`);

    if (finding.ai) {
        const ai = finding.ai;
        const meta = ai.meta || {};
        const who = meta.provider || ai.provider;
        let header = "";
        if (who === "none") header = " · no AI answered";
        else if (who) {
            const auto = meta.modelSource === "auto" ? ", auto" : "";
            header = ` · ${who}${meta.model ? ` (${meta.model}${auto})` : ""}`;
        }
        if (typeof meta.ms === "number" && who !== "none") header += ` · ${(meta.ms / 1000).toFixed(1)} s`;
        if (meta.gpuPercent === 100) header += " · 100% GPU";
        if (meta.pinned) header += " · pinned";
        if (meta.attempts > 1) header += ` · ${meta.attempts} tries`;
        if (meta.waitedMs > 0) header += ` · waited ${(meta.waitedMs / 1000).toFixed(1)} s`;
        if (meta.fallbackMs >= 100) header += ` · after ${(meta.fallbackMs / 1000).toFixed(1)} s on failed tiers`;
        if (ai.confidence) header += ` · confidence ${ai.confidence}`;
        // Shown from the session's memory, not asked again: the time above is from when it was asked.
        if (options.fromEarlier && who !== "none") header += " · from earlier in this session";
        lines.push("");
        lines.push(`    ${cyan("AI Advisor")}${grey(header)}`);
        // Secrets in the snippets were replaced by "[masked]" before anything was sent (src/ai/redact.js).
        if (meta.maskedSecrets > 0 && who !== "none") {
            const n = meta.maskedSecrets;
            lines.push(`    ${grey(`${n} ${n === 1 ? "secret" : "secrets"} masked before sending to the AI`)}`);
        }
        if (verbose && meta.modelSource === "auto" && meta.modelReason) {
            lines.push(`    ${grey(`Model picked automatically: ${meta.modelReason} (set OLLAMA_MODEL to choose)`)}`);
        }
        // Measured by Ollama after the answer: part of the model on the CPU means the machine is overloaded.
        if (typeof meta.gpuPercent === "number" && meta.gpuPercent < 100) {
            const where = meta.gpuPercent === 0 ? "runs on the CPU only" : `is only ${meta.gpuPercent}% on the GPU`;
            lines.push(
                `    ${yellow(`⚠ ${meta.model || "the model"} ${where}: answers will be slow. A smaller model fits better.`)}`,
            );
        }
        // No AI answered: degrade gracefully (TRD D4). The finding above is complete on its own; say why no AI
        // answered, how to get one, and what the person can check by hand. The tool never asks for a key itself (it
        // would show on screen, and would hang a CI run): the person decides in .env.
        if (who === "none") {
            lines.push(...formatNoAi(ai, meta, finding));
            return lines.join("\n");
        }
        // The AI's opinion on whether the finding is real. Advice for a person only: the finding is always kept.
        // Shown with --verbose only (it is always in the log, for the evaluation).
        const verdict = verbose ? conflictVerdict(ai) : null;
        if (verdict) {
            const why = ai.conflictReason ? ` — ${String(ai.conflictReason).replace(/\s+/g, " ").slice(0, 200)}` : "";
            const label = {
                yes: green("real problem"),
                no: yellow("probably a false alarm"),
                unsure: grey("unsure"),
            }[verdict];
            // A deterministic rule is an exact structural check: the AI's opinion can never outweigh it.
            const note =
                finding.certainty === "deterministic"
                    ? "advisory; the finding stays: exact structural check"
                    : verdict === "no"
                      ? "advisory only, the finding stays"
                      : "advisory only";
            lines.push(`    AI opinion: ${label}${why} ${grey(`(${note})`)}`);
        }
        if (ai.checks && !verbose) {
            // Default view: nothing when every check passed, one warning line when any failed.
            const failed = failedChecks(ai.checks);
            if (failed.length) {
                const label = failed.length === 1 ? "Check failed" : "Checks failed";
                lines.push(`    ${yellow(`⚠ ${label}: ${failed.join(" · ")}`)}`);
            }
        }
        if (ai.checks && verbose) {
            const c = ai.checks;
            const parts = [];
            if (c.quotedCodeFound === true) {
                // Name the file: for cross-layer findings the fix may belong in the server file, not the Source line.
                const where = c.quotedIn || "the file";
                parts.push(green(`✔ quoted code is in ${where}`));
            }
            if (c.quotedCodeFound === false) parts.push(yellow("⚠ quoted code NOT in the file (may be invented)"));
            if (c.onTopic === true) parts.push(green("✔ on topic"));
            if (c.onTopic === false) parts.push(yellow("⚠ does not mention the names in this finding"));
            if (c.changesCode === true) parts.push(green("✔ changes the code"));
            if (c.changesCode === false) parts.push(yellow("⚠ fix changes nothing"));
            // Checked against the scanned project: its schema, its package.json files, and raw-pg scope.
            if (Array.isArray(c.unknownSchemaNames) && c.unknownSchemaNames.length) {
                parts.push(yellow(`⚠ fix uses names not in the schema: ${c.unknownSchemaNames.join(", ")}`));
            } else if (Array.isArray(c.unknownSchemaNames)) {
                parts.push(green("✔ SQL names exist in the schema"));
            }
            if (Array.isArray(c.ormSuggested) && c.ormSuggested.length) {
                parts.push(yellow(`⚠ suggests an ORM (${c.ormSuggested.join(", ")}); this project uses raw pg`));
            }
            if (Array.isArray(c.unknownPackages) && c.unknownPackages.length) {
                parts.push(yellow(`⚠ fix uses packages not in package.json: ${c.unknownPackages.join(", ")}`));
            }
            if (parts.length) lines.push(`    Checks: ${parts.join(grey(" · "))}`);
        }
        lines.push(`    ${grey("─────────────────────────────────────────────────────────────")}`);
        const cause =
            ai.rootCause ||
            (ai.rootCauseAnalysis && (ai.rootCauseAnalysis.summary || ai.rootCauseAnalysis.description)) ||
            ai.cause ||
            ai.summary;
        if (cause) {
            lines.push(`    ${bold("Cause:")} ${cause}`);
        }

        const fixExp =
            (ai.fix && (ai.fix.explanation || ai.fix.description || ai.fix.summary)) ||
            (ai.remediation && (ai.remediation.description || ai.remediation.explanation || ai.remediation.summary)) ||
            (ai.repairSuggestion && (ai.repairSuggestion.explanation || ai.repairSuggestion.description)) ||
            (ai.fixSuggestion && (ai.fixSuggestion.description || ai.fixSuggestion.explanation)) ||
            ai.explanation ||
            ai.solution;
        if (fixExp) {
            lines.push(`    ${bold("Fix  :")} ${green(fixExp)}`);
        }
        // The quoted code is in another file than the finding's (e.g. the Express handler): say where to apply it.
        const fixFile = ai.checks && ai.checks.quotedIn;
        const sameFile = (a, b) => String(a).replace(/\\/g, "/") === String(b).replace(/\\/g, "/");
        if (fixFile && !sameFile(fixFile, finding.sourceFile)) {
            lines.push(`    ${bold("In   :")} ${fixFile}`);
        }

        const beforeCode =
            (ai.fix && (ai.fix.currentCode || ai.fix.before || ai.fix.original)) ||
            (ai.remediation &&
                ai.remediation.codeDiff &&
                (ai.remediation.codeDiff.original || ai.remediation.codeDiff.before)) ||
            (ai.fixSuggestion &&
                ai.fixSuggestion.codeDiff &&
                (ai.fixSuggestion.codeDiff.before || ai.fixSuggestion.codeDiff.original)) ||
            (ai.codeDiff && (ai.codeDiff.before || ai.codeDiff.original)) ||
            (ai.repairSuggestion && ai.repairSuggestion.currentCode);

        const afterCode =
            (ai.fix && (ai.fix.recommendedCode || ai.fix.after || ai.fix.replacement)) ||
            (ai.remediation &&
                ai.remediation.codeDiff &&
                (ai.remediation.codeDiff.replacement || ai.remediation.codeDiff.after)) ||
            (ai.fixSuggestion &&
                ai.fixSuggestion.codeDiff &&
                (ai.fixSuggestion.codeDiff.after || ai.fixSuggestion.codeDiff.replacement)) ||
            (ai.codeDiff && (ai.codeDiff.after || ai.codeDiff.replacement)) ||
            (ai.repairSuggestion && ai.repairSuggestion.recommendedCode);

        if (beforeCode && afterCode) {
            const beforeLines = String(beforeCode).split("\n");
            const afterLines = String(afterCode).split("\n");
            for (const b of beforeLines) {
                lines.push(`      ${red(`- ${b}`)}`);
            }
            for (const a of afterLines) {
                lines.push(`      ${green(`+ ${a}`)}`);
            }
        } else if (afterCode) {
            const afterLines = String(afterCode).split("\n");
            for (const a of afterLines) {
                lines.push(`      ${green(`+ ${a}`)}`);
            }
        } else if (beforeCode && ai.fix && ai.fix.recommendedCode === "") {
            // The model quoted a line and left the replacement empty: it suggests deleting the line.
            for (const b of String(beforeCode).split("\n")) {
                lines.push(`      ${red(`- ${b}`)}`);
            }
            lines.push(`      ${green("+ (delete this line)")}`);
        }

        // Always shown (not only with --verbose): a fix that deletes data or schema objects must be read before use.
        const fixText = `${afterCode || ""}\n${fixExp || ""}`;
        if (destructiveSql(fixText).length) {
            lines.push(`    ${yellow("⚠ This fix deletes data or schema objects. Check before applying.")}`);
        }
        // A schema change can break other queries that use the same table or column.
        if (schemaChange(fixText, ai.checks && ai.checks.quotedIn)) {
            lines.push("    This changes the database schema; other queries may use this column.");
        }
    }

    return lines.join("\n");
}

function summarize(findings, filesChecked) {
    const errors = findings.filter((f) => f.severity !== "warning").length;
    const warnings = findings.filter((f) => f.severity === "warning").length;
    const fileWord = filesChecked === 1 ? "file" : "files";
    return `${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${
        warnings === 1 ? "" : "s"
    } — ${filesChecked} ${fileWord} checked`;
}

/**
 * One tip line per broken-layer entry, naming the editor's error panel.
 * parseFailures: [{ file, layer, reason }] from deriveParseFailures().
 * Schema layer: file may be a comma-joined display path, so wording refers to "your schema files."
 */
function parseTip(parseFailures = [], env = process.env) {
    if (!parseFailures.length) return "";
    const isVSCode = Boolean(env.TERM_PROGRAM === "vscode" || env.VSCODE_PID || env.VSCODE_INJECTION_FLAG);
    const isJetBrains = Boolean(env.IDEA_INITIAL_DIRECTORY || env.TERMINAL_EMULATOR === "JetBrains-JediTerm");
    const panel = isVSCode
        ? "Problems panel (Ctrl+Shift+M)"
        : isJetBrains
          ? "Problems tool window (Alt+6)"
          : "your editor's error list";
    const lines = [];
    for (const { file, layer } of parseFailures) {
        if (layer === "schema") {
            lines.push(yellow(`⚠ Your schema files have a parse error — schema findings are on hold. Check ${panel}.`));
        } else {
            lines.push(yellow(`⚠ ${file} has a parse error — findings from this layer are on hold. Check ${panel}.`));
        }
    }
    return lines.join("\n");
}

/**
 * Remove from incomplete.problems any entry that is already covered by a held-layer entry, to avoid double-messaging
 * ("on hold" tip + "results incomplete" warning for the same file). Returns a new incomplete object.
 */
function filterIncomplete(incomplete, held) {
    if (!incomplete || !held) return incomplete;
    const problems = (incomplete.problems || []).filter((p) => {
        if (p.scope === "schema" && held.schema) return false;
        if (p.scope !== "schema" && p.file && held.files && held.files.has(p.file)) return false;
        return true;
    });
    const schema = incomplete.schema && !held.schema;
    const files = incomplete.files
        ? new Set([...incomplete.files].filter((f) => !(held.files && held.files.has(f))))
        : new Set();
    return { files, schema, problems };
}

/**
 * @param {object} result  { findings, notes, filesChecked }
 * @param {object} options { verbose, stream }
 */
function report(result, options = {}) {
    const { findings, notes = [], filesChecked = 0 } = result;
    const stream = options.stream || process.stdout;
    const out = (line) => stream.write(`${line}\n`);

    if (findings.length === 0) {
        out(
            green(`✔ No cross-layer conflicts detected — ${filesChecked} file${filesChecked === 1 ? "" : "s"} checked`),
        );
    } else {
        for (const finding of findings) {
            out(formatFinding(finding, { root: options.root }));
            out("");
        }
        out(summarize(findings, filesChecked));
    }

    const notices = formatNotices(notes, { verbose: options.verbose });
    if (notices) out(notices);

    if (options.verbose && notes.length > 0) {
        out("");
        out(grey("Notes:"));
        for (const note of notes) {
            const where = note.sourceFile ? `${note.sourceFile}:${note.line || 0}` : "-";
            out(grey(`  · ${note.kind}${note.reason ? ` (${note.reason})` : ""} ${note.detail || ""} ${where}`));
        }
    }
}

const PARSE_PROBLEM_KINDS = new Set([
    "unparseable-ddl",
    "unparseable-sql",
    "unparseable-js",
    "unparseable-route-file",
    "unparseable-react-file",
]);
/**
 * Per-construct skip notes: one construct the tool met but could not validate — an unresolved input (D3), or a
 * recognized out-of-scope pattern (external URL, unrecognised HTTP wrapper, ORM file). These, and only these, are
 * counted in the "Skipped N constructs" line. Internal detection guards (ambiguous-column, unknown-table-skip) and
 * the layer-missing notes are not counted: the latter print as their own message.
 */
const SKIPPED_CONSTRUCT_KINDS = new Set([
    "unverifiable-call",
    "unverifiable-query",
    "unparseable-react-file",
    "unparseable-js",
    "unparseable-sql",
    "unparseable-ddl",
    "unparseable-route-file",
    "unresolved-route-path",
    "catch-all-route-skip",
    "static-asset-skip",
    "external-url",
    "unrecognized-http-client",
    "orm-detected",
]);
/** One unparseable server file yields both unparseable-js (SQL pass) and unparseable-route-file (route pass). */
const SAME_FILE_PARSE_KINDS = new Set(["unparseable-js", "unparseable-route-file"]);
const LAYER_KINDS = new Set([
    "backend-not-located",
    "backend-no-routes",
    "no-schema",
    "schema-no-tables",
    "frontend-not-located",
]);
const CONTRACT_SKIP_KINDS = new Set([
    "unresolved-request-body",
    "unresolved-body-contract",
    "unresolved-response-use",
    "unresolved-response-shape",
]);

/** The skip notes counted as constructs, with an unparseable server file counted once. */
function skippedConstructs(notes = []) {
    const seenFiles = new Set();
    return notes.filter((note) => {
        if (!SKIPPED_CONSTRUCT_KINDS.has(note.kind)) return false;
        if (!SAME_FILE_PARSE_KINDS.has(note.kind)) return true;
        if (seenFiles.has(note.sourceFile)) return false;
        seenFiles.add(note.sourceFile);
        return true;
    });
}

/** N for the "Skipped N constructs" line and the --json "skipped" field. Not a coverage metric. */
function skippedCount(notes = []) {
    return skippedConstructs(notes).length;
}

/**
 * Notices shown in the normal output (not only with --verbose):
 *   - a missing layer (backend / schema / frontend not found): one prominent line each, saying how to point at it,
 *   - input that could not be parsed (an unparseable CREATE TABLE silently drops the table, so it must be visible),
 *   - one "Skipped N constructs" line for everything the tool met but could not validate (listed with --verbose),
 *   - field contracts (CR-4 / CR-5 / XR-1) not checked because a key set or response shape is unknowable.
 */
function collectNotices(notes = [], { verbose = false, interactive = false } = {}) {
    const items = []; // { tone: "warn" | "info", text } (text keeps its leading spaces)
    const add = (tone, text) => items.push({ tone, text });
    const where = (note) => (note.sourceFile ? `${note.sourceFile}${note.line ? `:${note.line}` : ""}` : "");

    for (const note of notes.filter((n) => LAYER_KINDS.has(n.kind))) {
        add("warn", `  ⚠ ${note.detail}`);
    }

    for (const note of notes.filter((n) => PARSE_PROBLEM_KINDS.has(n.kind))) {
        const what = note.statement ? ` — ${note.statement.replace(/\s+/g, " ").slice(0, 60)}` : "";
        add("warn", `  ⚠ could not parse ${where(note) || "input"}${what}: ${note.detail || note.kind}`);
    }

    const skipped = skippedConstructs(notes);
    if (skipped.length > 0) {
        const head = `  Skipped ${skipped.length} construct${skipped.length === 1 ? "" : "s"} I couldn't validate (unresolved inputs, or recognized out-of-scope patterns like external URLs and ORM).`;
        // interactive menu: the list is one key away ("v"), so say that instead of a flag the prompt would reject
        add("info", verbose ? head : `${head} ${interactive ? "Type v to list them." : "Run --verbose for the list."}`);
        if (verbose) {
            for (const note of skipped) add("info", `    · ${where(note)} ${note.detail || note.reason || note.kind}`);
        }
    }

    // Field contracts (CR-4 / CR-5 / XR-1) that could not be checked because a key set or response shape is not
    // statically knowable (D3). Counted in the normal output, listed with --verbose.
    const contracts = notes.filter((n) => CONTRACT_SKIP_KINDS.has(n.kind));
    if (contracts.length > 0) {
        const noun = contracts.length === 1 ? "field contract" : "field contracts";
        add(
            "info",
            `  ${contracts.length} ${noun} not checked (D3: request/response shape not statically known, not flagged)${
                verbose ? ":" : interactive ? " — type v for detail" : " — use --verbose for detail"
            }`,
        );
        if (verbose) for (const note of contracts) add("info", `    · ${where(note)} ${note.reason || note.kind}`);
    }

    return items;
}

const NOTICE_PAINT = { warn: yellow, info: grey };

/** The notices as plain colored lines (plain mode; the exact text it always printed). */
function formatNotices(notes = [], options = {}) {
    return collectNotices(notes, options)
        .map((item) => NOTICE_PAINT[item.tone](item.text))
        .join("\n");
}

/** Plain text wrapped to `width` columns (words kept whole; a word longer than the line is broken). */
function wrapText(text, width) {
    const out = [];
    let line = "";
    const len = (x) => [...x].length;
    for (const word of String(text).split(/\s+/).filter(Boolean)) {
        if (!line) line = word;
        else if (len(line) + 1 + len(word) <= width) line += ` ${word}`;
        else {
            out.push(line);
            line = word;
        }
        while (len(line) > width) {
            const c = [...line];
            out.push(c.slice(0, width).join(""));
            line = c.slice(width).join("");
        }
    }
    if (line) out.push(line);
    return out.length ? out : [""];
}

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const plainLength = (text) => [...String(text).replace(ANSI_RE, "")].length;

/** Menu order: errors first, then warnings, each in the order the rules found them. The input is not changed. */
function menuOrder(findings) {
    return [...findings.filter((f) => f.severity !== "warning"), ...findings.filter((f) => f.severity === "warning")];
}

/** A menu entry's status words: blank when there is nothing to say. Words, not symbols, so it reads without color. */
function entryStatus(entry) {
    const words = [];
    if (entry.notRechecked) words.push(grey("not re-checked"));
    if (entry.ai && entry.ai.provider === "none") words.push(yellow("no AI answer"));
    else if (entry.ai) words.push(green("AI answered"));
    if (entry.ai && entry.codeChanged) words.push(grey("code changed"));
    if (entry.isNew) words.push(grey("new"));
    if (entry.mttrTag) words.push(yellow(entry.mttrTag));
    return words.join(grey(" · "));
}

/**
 * The menu list (menu-session.js entries): errors, then warnings, each under a heading in its marker's color and in
 * number order. Each entry keeps its own number for the session, so there can be gaps; entries the last check does not
 * report ("gone") are not drawn here. Numbers are padded to one width ("  [9]", " [10]") so markers and rules stay in
 * straight columns; the status sits in one column, 4 spaces after the longest file:line, so it can be read straight
 * down. Nothing left: says so, with the words a clean check uses.
 */
function formatMenuList(entries, { columns = null } = {}) {
    const active = entries.filter((e) => e.state !== "gone").sort((a, b) => a.num - b.num);
    if (!active.length) return green("✔ No cross-layer conflicts detected.");
    const lines = [];
    const numWidth = `[${Math.max(...entries.map((e) => e.num))}]`.length;
    const indent = " ".repeat(2 + numWidth + 1); // the file line starts under the marker
    const where = (f) => `${f.sourceFile}:${f.line}`;
    const width = Math.max(0, ...active.map((e) => where(e.finding).length)) + 4;
    const row = (entry) => {
        const finding = entry.finding;
        const num = `[${entry.num}]`.padStart(numWidth);
        const marker = finding.severity === "warning" ? yellow("▲") : red("✖");
        const label = finding.severity === "warning" ? yellow(finding.rule) : red(finding.rule);
        const certainty = certaintyMarker(finding);
        let head = `  ${bold(num)} ${marker} ${bold(label)}${certainty ? ` ${certainty}` : ""}`;
        const status = entryStatus(entry);
        if (columns && plainLength(head) > Math.max(10, columns - 1)) head = `  ${bold(num)} ${marker} ${bold(label)}`;
        if (!columns) {
            lines.push(`${head}  ${finding.message}`);
            lines.push(`${indent}${status ? `${grey(where(finding).padEnd(width))}${status}` : grey(where(finding))}`);
            return;
        }
        // Responsive (fancy mode): the message wraps under itself, the file and status stack when they do not fit.
        const room = Math.max(10, columns - 1);
        const prefix = plainLength(head) + 2;
        if (room - prefix < 24) {
            lines.push(head); // too narrow beside the rule: the message gets its own lines
            for (const part of wrapText(finding.message, Math.max(10, room - indent.length))) lines.push(`${indent}${part}`);
        } else {
            const parts = wrapText(finding.message, room - prefix);
            lines.push(`${head}  ${parts[0]}`);
            for (const part of parts.slice(1)) lines.push(`${" ".repeat(prefix)}${part}`);
        }
        let file = where(finding);
        const fileRoom = Math.max(8, room - indent.length);
        if ([...file].length > fileRoom) file = `…${[...file].slice(-(fileRoom - 1)).join("")}`;
        if (!status) lines.push(`${indent}${grey(file)}`);
        else if (indent.length + Math.max(width, [...file].length + 4) + plainLength(status) <= room) {
            lines.push(`${indent}${grey(file.padEnd(width))}${status}`);
        } else {
            lines.push(`${indent}${grey(file)}`);
            if (indent.length + plainLength(status) <= room) lines.push(`${indent}${status}`);
            else for (const part of wrapText(status.replace(ANSI_RE, ""), Math.max(8, room - indent.length))) lines.push(`${indent}${grey(part)}`);
        }
    };
    const groups = [
        { title: "Errors", paint: red, test: (f) => f.severity !== "warning" },
        { title: "Warnings", paint: yellow, test: (f) => f.severity === "warning" },
    ];
    for (const group of groups) {
        const items = active.filter((e) => group.test(e.finding));
        if (!items.length) continue;
        if (lines.length) lines.push("");
        lines.push(bold(group.paint(`${group.title} (${items.length})`)));
        items.forEach(row);
    }
    return lines.join("\n");
}

/** The list for plain findings (numbered 1..n in the order given): callers without a menu session. */
function formatFindingsList(findings) {
    return formatMenuList(findings.map((finding, i) => ({ num: i + 1, finding, ai: finding.ai || null })));
}

/** "2, 4-11" for the prompt: runs of three or more numbers collapse to a range. */
function formatNumberRanges(nums) {
    const sorted = [...new Set(nums)].sort((a, b) => a - b);
    const parts = [];
    for (let i = 0; i < sorted.length; ) {
        let j = i;
        while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
        if (j - i >= 2) parts.push(`${sorted[i]}-${sorted[j]}`);
        else for (let k = i; k <= j; k++) parts.push(String(sorted[k]));
        i = j + 1;
    }
    return parts.join(", ");
}

/** Local time "HH:MM:SS" of an ISO time. */
function formatClock(iso) {
    return new Date(iso).toTimeString().slice(0, 8);
}

/** A few words that tell findings of one rule apart: the call (CR-1/2/3), the field (CR-4/CR-5/XR-1), the column. */
function shortId(f) {
    if (/^CR-[123]$/.test(f.rule)) return `${f.method || ""} ${f.path || ""}`.trim();
    if (["CR-4", "CR-5", "XR-1"].includes(f.rule) && f.field) return f.field;
    if (f.table && f.column) return `${f.table}.${f.column}`;
    if (f.table) return f.table;
    return String(f.message || "").slice(0, 40);
}

/**
 * One grey line per gone finding: "   [n · HH:MM:SS]  RULE  short id   file   (now skipped: …)", columns aligned.
 * The time tells apart two findings that had the same number in this session.
 */
function goneLines(list, limit) {
    const shown = limit ? list.slice(0, limit) : list;
    const label = (e) => `[${e.num} · ${formatClock(e.goneAt)}]`;
    const width = (fn) => Math.max(...shown.map((e) => fn(e).length));
    const wLabel = width(label);
    const wRule = width((e) => e.finding.rule);
    const wId = width((e) => shortId(e.finding));
    const wFile = width((e) => String(e.finding.sourceFile));
    const lines = shown.map((e) => {
        const file = String(e.finding.sourceFile).padEnd(wFile);
        let line = `   ${label(e).padEnd(wLabel)}  ${e.finding.rule.padEnd(wRule)}  ${shortId(e.finding).padEnd(wId)}   ${file}`;
        if (e.skipped) line += "   (now skipped: not statically resolvable)";
        return grey(line.trimEnd());
    });
    if (limit && list.length > limit) lines.push(grey(`   …and ${list.length - limit} more`));
    return lines;
}

/** Under the list: findings the last check does not report, by number (at most 5 lines). "" when there are none. */
function formatNotReported(entries) {
    const gone = entries
        .filter((e) => e.state === "gone")
        .sort((a, b) => a.num - b.num || String(a.goneAt).localeCompare(String(b.goneAt)));
    return gone.length ? [grey("Not reported in the last check:"), ...goneLines(gone, 5)].join("\n") : "";
}

/** "about 30 s" / "about 2 min" for an estimate in milliseconds. */
function formatDuration(ms) {
    const s = Math.max(1, Math.round(ms / 1000));
    return s < 90 ? `about ${s} s` : `about ${Math.round(s / 60)} min`;
}

/** The median of a list of numbers (null when empty): one slow first answer (model loading) does not skew it. */
function median(values) {
    const v = values.filter((x) => typeof x === "number").sort((a, b) => a - b);
    if (!v.length) return null;
    const mid = Math.floor(v.length / 2);
    return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/**
 * What `all` will cost, from this session's own answers by the AI that will answer:
 *   { count, total, provider: "ollama" | "gemini", sessionMs: [ms of earlier answers by that provider] }
 * Returns { text, needsConfirm }: confirmation above 10 issues. Never a number without session data behind it.
 */
function formatAllEstimate({ count, total, provider, sessionMs = [] }) {
    const who = provider === "gemini" ? "Gemini" : "the local model";
    const perAnswer = median(sessionMs);
    const known = perAnswer !== null;
    const time = known ? `${formatDuration(perAnswer * count)} with ${who}, from this session's answers` : "";
    const quota = provider === "gemini" ? " Each issue is one Gemini call; the free tier has a daily quota." : "";
    const needsConfirm = count > 10;
    if (needsConfirm) {
        const when = known
            ? `${time[0].toUpperCase()}${time.slice(1)}.`
            : "Time per answer is not known yet in this session.";
        return { text: `Ask the AI about ${count} of ${total} issues? ${when}${quota} [Y/n]: `, needsConfirm };
    }
    const when = known ? time : "time per answer not known yet";
    return { text: `Asking the AI about ${count} of ${total} issues (${when})...${quota}`, needsConfirm };
}

/** On quit: every finding this session that is no longer reported, in the order it stopped being reported. */
function formatSessionGone(entries) {
    const gone = entries
        .filter((e) => e.state === "gone")
        .sort((a, b) => String(a.goneAt).localeCompare(String(b.goneAt)));
    const held = entries.filter((e) => e.state === "held").sort((a, b) => a.num - b.num);
    const lines = [];
    if (held.length) lines.push(grey(`On hold (layer parse error): ${held.map((e) => `[${e.num}] ${e.finding.rule}`).join(", ")}`));
    if (gone.length) lines.push(grey("This session, no longer reported:"), ...goneLines(gone));
    return lines.join("\n");
}

/**
 * One line after a re-check: which files changed, and whether the list changed. It never says "fixed": the tool only
 * knows what the checker still reports. Then a warning for each input that could not be parsed.
 */
function formatRecheck(changed, outcome, incomplete) {
    const files = changedFilesText(changed);
    const count = (x) => (Array.isArray(x) ? x.length : x || 0);
    const changedList = count(outcome.dropped) || count(outcome.added) || count(outcome.returned);
    const what = changedList ? "list updated" : "no change in the list";
    const lines = [cyan(`Files changed: ${files} — re-checked, ${what}`)];
    lines.push(...incompleteLines(incomplete, yellow));
    return lines.join("\n");
}

/** "a.js, b.js, c.js and 2 more": at most 3 changed files by name (formatRecheck, formatSaveFeedback). */
function changedFilesText(changed) {
    return changed.length > 3 ? `${changed.slice(0, 3).join(", ")} and ${changed.length - 3} more` : changed.join(", ");
}

/** One warning per input that could not be parsed, in the given paint (formatRecheck, formatSaveFeedback). */
function incompleteLines(incomplete, paintWarning) {
    return ((incomplete && incomplete.problems) || []).map((p) => {
        const kept =
            p.scope === "schema" ? "database findings are kept as they were" : "its findings are kept as they were";
        return paintWarning(`⚠ results incomplete: ${p.file} could not be parsed (${p.detail}) — ${kept}`);
    });
}

/** A finding's message cut to `max` characters, for one-line mentions. */
function shortMessage(message, max = 70) {
    const text = String(message || "").replace(/\s+/g, " ").trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** How long a re-check took: "35 ms" under a second, else "1.2 s" ("0.0 s" would look like nothing ran). */
function formatCheckTime(ms) {
    return ms < 1000 ? `${Math.max(1, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/**
 * The feedback after a save the file watcher noticed (interactive menu), from reconcile()'s outcome. Every line is
 * tied to the save that caused it; number, rule and short id (as in the menu list) are aligned:
 *   ↻ client\UserDashboard.jsx saved — re-checked in 35 ms
 *     ✓ [4] DR-2  users.nam — no longer detected after this save          the issue shown last (focusNum) first
 *     ✗ [4] DR-2  users.nam — still detected after this save · code changed, select 4 to ask the AI again
 *     ✓ [3] CR-3  GET /api/users/:id — no longer detected after this save  other numbers that left
 *     ✗ [5] CR-1  GET /x — detected again after this save                  ... came back
 *     + [6] DR-2  users.emial — new after this save: <short message>      ... are new (at most 5, then "+ N more new")
 *     · 10 other issues: no change
 * It never says "fixed" or "resolved": the tool only knows what the last static check detects. Colors only when
 * `color` is true (fancy mode, spinner.js isFancy); otherwise plain text.
 */
function formatSaveFeedback(outcome, { focusNum = null, changed = [], ms = 0, incomplete = null, color = false } = {}) {
    const tint = (fn) => (text) => (color ? fn(text) : String(text));
    const [okMark, stillMark, newMark, dim, head] = [tint(green), tint(red), tint(yellow), tint(grey), tint(cyan)];
    const entries = outcome.entries || [];
    const dropped = new Set(outcome.dropped || []);
    const returned = new Set(outcome.returned || []);
    const added = new Set(outcome.added || []);
    const nowHeld = new Set(outcome.nowHeld || []);
    const recovered = new Set(outcome.recovered || []);
    const reported = entries.filter((e) => e.state === "active").sort((a, b) => a.num - b.num);
    // the record of a finding that left in this check (its number may already be taken by a new finding)
    const leftWith = (num) =>
        entries
            .filter((e) => e.state === "gone" && e.num === num)
            .sort((a, b) => String(b.goneAt).localeCompare(String(a.goneAt)))[0];

    // Which lines, in order: [mark, entry, status]. Built first, so the columns can be aligned over all of them.
    const rows = [];
    let focus = null;
    if (focusNum !== null && dropped.has(focusNum) && leftWith(focusNum)) {
        focus = leftWith(focusNum);
        rows.push([okMark("✓"), focus, "no longer detected after this save"]);
    } else if (focusNum !== null) {
        focus = reported.find((e) => e.num === focusNum && !added.has(e.num) && !returned.has(e.num)) || null;
        if (focus) {
            const askAgain =
                focus.ai && focus.codeChanged ? ` · code changed, select ${focus.num} to ask the AI again` : "";
            rows.push([stillMark("✗"), focus, `still detected after this save${askAgain}`]);
        }
    }
    for (const num of [...dropped].sort((a, b) => a - b)) {
        const e = leftWith(num);
        if (e && e !== focus) rows.push([okMark("✓"), e, "no longer detected after this save"]);
    }
    for (const e of reported.filter((x) => returned.has(x.num))) {
        rows.push([stillMark("✗"), e, "detected again after this save"]);
    }
    const fresh = reported.filter((x) => added.has(x.num));
    for (const e of fresh.slice(0, 5)) {
        rows.push([newMark("+"), e, `new after this save: ${shortMessage(e.finding.message)}`]);
    }

    const tag = (e) => `[${e.num}] ${e.finding.rule}`;
    const tagWidth = Math.max(0, ...rows.map(([, e]) => tag(e).length));
    const idWidth = Math.max(0, ...rows.map(([, e]) => shortId(e.finding).length));
    const lines = [head(`↻ ${changedFilesText(changed)} saved — re-checked in ${formatCheckTime(ms)}`)];
    for (const [mark, e, status] of rows) {
        const id = shortId(e.finding);
        const name = idWidth ? `${tag(e).padEnd(tagWidth)}  ${id.padEnd(idWidth)}` : tag(e).padEnd(tagWidth);
        lines.push(`  ${mark} ${name} — ${status}`);
    }
    if (fresh.length > 5) lines.push(`  ${newMark("+")} ${fresh.length - 5} more new (Enter shows the list)`);
    for (const num of [...nowHeld].sort((a, b) => a - b)) {
        const e = entries.find((x) => x.num === num && x.state === "held");
        if (e) lines.push(`  ${dim("·")} [${num}] ${e.finding.rule} — on hold (layer has a parse error)`);
    }
    for (const num of [...recovered].sort((a, b) => a - b)) {
        const e = entries.find((x) => x.num === num && x.state === "active");
        if (e) lines.push(`  ${okMark("✓")} [${num}] ${e.finding.rule} — back (layer recovered)`);
    }
    const others = reported.filter((e) => e !== focus && !added.has(e.num) && !returned.has(e.num) && !recovered.has(e.num)).length;
    if (others) {
        const what = `${rows.length ? " other" : ""} issue${others === 1 ? "" : "s"}`;
        lines.push(dim(`  · ${others}${what}: no change`));
    }
    lines.push(...incompleteLines(incomplete, (t) => `  ${tint(yellow)(t)}`));
    return lines.join("\n");
}

/**
 * Watch mode, one line per save (from reconcile()'s outcome, numbers as in the session), worded like the menu's
 * feedback:
 *   ↻ server\routes\users.js saved — re-checked in 35 ms · 1 no longer detected ([2] CR-2) · 1 new · 4 unchanged
 * then a warning per input that could not be parsed. Never "fixed". Colors only when `color` (fancy mode).
 */
function formatWatchDelta(outcome, { changed = [], ms = 0, incomplete = null, color = false } = {}) {
    const entries = outcome.entries || [];
    const dropped = outcome.dropped || [];
    const returned = outcome.returned || [];
    const added = outcome.added || [];
    const reported = entries.filter((e) => e.state === "active");
    const label = (num, state) => {
        const e = entries
            .filter((x) => x.num === num && x.state === state)
            .sort((p, q) => String(q.goneAt).localeCompare(String(p.goneAt)))[0];
        return e ? `[${num}] ${e.finding.rule}` : `[${num}]`;
    };
    const names = (nums, state) => {
        const shown = [...nums].sort((p, q) => p - q).map((n) => label(n, state));
        return shown.length > 3 ? `${shown.slice(0, 3).join(", ")}, …` : shown.join(", ");
    };
    const nowHeld = outcome.nowHeld || [];
    const recovered = outcome.recovered || [];
    const parts = [`↻ ${changedFilesText(changed)} saved — re-checked in ${formatCheckTime(ms)}`];
    if (dropped.length) parts.push(`${dropped.length} no longer detected (${names(dropped, "gone")})`);
    if (returned.length) parts.push(`${returned.length} detected again (${names(returned, "active")})`);
    if (added.length) parts.push(`${added.length} new`);
    if (nowHeld.length) parts.push(`${nowHeld.length} on hold`);
    if (recovered.length) parts.push(`${recovered.length} back`);
    const unchanged = reported.filter((e) => !added.includes(e.num) && !returned.includes(e.num) && !recovered.includes(e.num)).length;
    if (unchanged || parts.length === 1) parts.push(`${unchanged} unchanged`);
    const line = parts.join(" · ");
    const tint = (fn) => (text) => (color ? fn(text) : String(text));
    return [tint(cyan)(line), ...incompleteLines(incomplete, tint(yellow))].join("\n");
}

/** "[████░░░░] 2/5", or "[##......] 2/5" outside Windows Terminal (old Command Prompt fonts show boxes). */
function progressBar(done, total, width = 20, { env = process.env } = {}) {
    const filled = total > 0 ? Math.min(width, Math.round((done / total) * width)) : 0;
    const [on, off] = env.WT_SESSION ? ["█", "░"] : ["#", "."];
    return `[${on.repeat(filled)}${off.repeat(width - filled)}] ${done}/${total}`;
}

/**
 * The 'all' progress line in fancy mode: "[####......] 2/5 · ~6 s left". perMs is this session's median answer time
 * (the number formatAllEstimate uses); without it there is no "left" part.
 */
function formatAllProgress({ done, total, perMs = null, width = 10, env = process.env }) {
    const bar = progressBar(done, total, width, { env });
    const left = total - done;
    if (perMs === null || perMs === undefined || !left) return bar;
    return `${bar} · ~${formatDuration(perMs * left).replace(/^about /, "")} left`;
}

/**
 * A finished issue in 'all', fancy mode: { ok, text } for the spinner's succeed (✓) or fail (✗).
 *   "[1/11] Issue [1] CR-1 · ollama:qwen3.5:4b · 5.2 s"
 *   "[3/11] Issue [3] CR-3 · no AI answered · <why>"
 *   "[4/11] Issue [4] CR-3 · <file> no longer exists. Press Enter to re-check."
 */
function formatAllDone({ i, total, entry, gone = null, why = "" }) {
    const head = `[${i + 1}/${total}] Issue [${entry.num}] ${entry.finding.rule} · `;
    if (gone) return { ok: false, text: `${head}${gone}` };
    const ai = entry.ai || {};
    if (!ai.provider || ai.provider === "none") return { ok: false, text: `${head}no AI answered · ${why}` };
    const meta = ai.meta || {};
    return { ok: true, text: `${head}${ai.provider}:${meta.model} · ${((meta.ms || 0) / 1000).toFixed(1)} s` };
}

module.exports = {
    report,
    parseTip,
    filterIncomplete,
    progressBar,
    formatAllProgress,
    formatAllDone,
    // used by the spinner and the banner, so color stays decided in one place (useColor)
    grey,
    cyan,
    red,
    green,
    yellow,
    bold,
    formatFinding,
    formatFindingsList,
    formatMenuList,
    formatRecheck,
    formatSaveFeedback,
    formatWatchDelta,
    formatNotices,
    collectNotices,
    wrapText,
    formatNumberRanges,
    formatClock,
    formatNotReported,
    formatSessionGone,
    formatDuration,
    formatAllEstimate,
    median,
    shortId,
    menuOrder,
    summarize,
    skippedCount,
};