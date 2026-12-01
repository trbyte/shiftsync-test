#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const readline = require("readline");

// Auto-load root .env file if present (only when run as the CLI: a test that requires this file never reads it)
const rootEnv = path.join(__dirname, "..", ".env");
if (require.main === module && fs.existsSync(rootEnv)) {
    const content = fs.readFileSync(rootEnv, "utf8");
    for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith("#")) {
            const idx = trimmed.indexOf("=");
            if (idx !== -1) {
                const key = trimmed.slice(0, idx).trim();
                const val = trimmed
                    .slice(idx + 1)
                    .trim()
                    .replace(/^["']|["']$/g, "");
                // Real environment variables win over .env, so one run can switch provider:
                //   LLM_PROVIDER=ollama node bin/shiftsync.js check <path>
                if (process.env[key] === undefined) process.env[key] = val;
            }
        }
    }
}

const { check, resolveTargets, exitCodeFor } = require("../src/check");
const {
    report,
    formatFinding,
    formatWatchDelta,
    formatNotices,
    collectNotices,
    menuOrder,
    summarize,
    skippedCount,
    parseTip,
    filterIncomplete,
} = require("../src/report/terminal");
const {
    isFancy,
    animateBanner, animateSummary, formatFoundLine,
    noticePanel,
    MARK, gradientText, colorDepth,
    welcomeScreen, exitScreen, cancelFancy, layerOfFinding, logSessionStart, aiModeLine, TOOL_VERSION,
} = require("../src/ui");
const { createProjectWatcher } = require("../src/report/file-watch");
const {
    createEntries,
    activeInMenuOrder,
    changedFiles,
    incompleteInputs,
    newSkipFiles,
    reconcile,
    deriveParseFailures,
} = require("../src/report/menu-session");
const { promptInteractive } = require("../src/report/menu-interactive");
const { queryAiAdvisor, warmUpOllama, geminiKeyConfigured, logEvent, PROMPT_ID } = require("../src/ai/client");
const { projectFacts, missingFiles } = require("../src/ai/verify");
const { buildPromptPayloadForFinding, withSourceSnippet, findingTerms } = require("../src/ai/prompts");
const chokidar = require("chokidar");

/** --ollama / --gemini / --auto choose the AI for one run (see main). */
const AI_FLAGS = ["--ollama", "--gemini", "--auto"];

/**
 * --model <provider>[:<model>] pins ONE model for an evaluation run: no other tier, no auto-pick, no
 * GEMINI_FALLBACK_MODELS. A failed call then counts against that model, and no answer from another model can be
 * scored as this one's. Returns an error message, or null when the pin was applied.
 *   --model ollama:qwen3.5:4b   --model ollama (uses OLLAMA_MODEL)   --model gemini   --model gemini:gemini-3.5-flash
 */
function applyModelPin(value) {
    const match = /^(ollama|gemini)(?::(.+))?$/i.exec(String(value).trim());
    if (!match) return `--model needs ollama[:<model>] or gemini[:<model>], got '${value}'.`;
    const provider = match[1].toLowerCase();
    let model = match[2] ? match[2].trim() : "";
    if (provider === "ollama") {
        model = model || String(process.env.OLLAMA_MODEL || "").trim();
        if (!model) return "--model ollama needs a model name (e.g. --model ollama:qwen3.5:4b) or OLLAMA_MODEL in .env.";
        process.env.OLLAMA_MODEL = model;
    } else {
        model = model || String(process.env.GEMINI_MODEL || "").trim() || "gemini-3.5-flash";
        process.env.GEMINI_MODEL = model;
    }
    process.env.LLM_PROVIDER = provider;
    process.env.LLM_MODEL_PINNED = `${provider}:${model}`;
    return null;
}

const USAGE = `PERN Stack API Validator

Usage:
  shiftsync check <path> [options]
  shiftsync watch <path> [options]

Options:
  --ollama          Use only the local model (Ollama) for AI answers in this run
  --gemini          Use only the cloud model (Gemini, needs GEMINI_API_KEY) in this run
  --auto            Local model first, Gemini as the backup (the default)
  --model <m>       Pin one model for an evaluation run, no fallback: ollama:<model> | ollama | gemini[:<model>]
  --schema <file>   Use this .sql file as the database schema (default: db/migrations/, db/schema.sql,
                    else any .sql file in the project that contains CREATE TABLE)
  --backend <dir>   Use this folder as the Express backend (default: server/, backend/, back-end/, api/)
  --frontend <dir>  Use this folder as the React frontend (default: client/, frontend/, front-end/, src/)
                    Folders are absolute or relative to <path>. Test and build folders/files are never scanned.
  --no-ai           Turn off the AI advisor only. All 10 rules still run: detection is always static.
  --interactive     Force interactive mode (choose which issue to diagnose)
  --no-interactive  Disable interactive prompt (print all findings directly)
  --verbose         Show every skip-with-note and internal note (unverifiable calls, guards)
  --json            Emit findings as JSON instead of formatted output
  --full            (watch) Print the whole report on every save, not only what changed
  --help            Show this message

Exit code: 1 when at least one error-severity finding exists; warnings alone exit 0.
`;

/** file -> last-modified time for every file check() reads, so the menu knows when to re-check. null if unreadable. */
function fileSnapshot(target, targetOptions = {}) {
    try {
        const { root, schemaFiles, serverFiles, clientFiles } = resolveTargets(target, targetOptions);
        const snap = {};
        for (const file of [...schemaFiles, ...serverFiles, ...clientFiles]) {
            try {
                snap[path.relative(root, file) || path.basename(file)] = fs.statSync(file).mtimeMs;
            } catch {
                /* deleted meanwhile: missing from the snapshot, so it counts as changed */
            }
        }
        return snap;
    } catch {
        return null;
    }
}

async function runCheck(target, flags, targetOptions = {}) {
    const useAi = !flags.includes("--no-ai");
    const isInteractive =
        useAi && !flags.includes("--no-interactive") && Boolean(process.stdin.isTTY || flags.includes("--interactive"));

    // Interactive location fallback: prompt for missing backend / frontend / schema before scanning.
    if (isInteractive && !flags.includes("--json")) {
        targetOptions = { ...targetOptions };
        let targets;
        try { targets = resolveTargets(target, targetOptions); } catch { targets = null; }

        if (targets) {
            const rlFallback = readline.createInterface({ input: process.stdin, output: process.stdout });
            const askFallback = (q) => new Promise((res) => rlFallback.question(q, res));

            const tryPath = async (prompt, retryPrompt) => {
                const raw = (await askFallback(prompt)).trim();
                if (!raw) return null;
                if (fs.existsSync(raw)) return raw;
                process.stdout.write(`That path doesn't exist.\n`);
                const raw2 = (await askFallback(retryPrompt)).trim();
                if (!raw2) return null;
                if (fs.existsSync(raw2)) return raw2;
                process.stdout.write(`That path doesn't exist — skipping.\n`);
                return null;
            };

            const confirmPath = (p) => {
                const isDir = fs.statSync(p).isDirectory();
                process.stdout.write(`\n✓  Using ${p}${isDir ? "/" : ""} as the ${isDir ? "folder" : "single file"}.\n\n`);
            };

            if (!targets.serverDir && !targets.serverFiles.length && !targetOptions.backend) {
                const p = await tryPath(
                    `⚠  Couldn't find a backend folder (looked for server/, backend/, back-end/, api/).\n` +
                    `   Where is it? Enter a folder or file path, or press Enter to skip backend checks: `,
                    `   Try again, or press Enter to skip: `,
                );
                if (p) { confirmPath(p); targetOptions.backend = path.resolve(p); }
                else process.stdout.write(`\n↷  Skipping backend checks — no backend given.\n   Cross-layer (CR-*) findings for the backend layer won't run.\n\n`);
            }

            if (!targets.clientDir && !targets.clientFiles.length && !targetOptions.frontend) {
                const p = await tryPath(
                    `⚠  Couldn't find a frontend folder (looked for client/, frontend/, front-end/, src/).\n` +
                    `   Where is it? Enter a folder or file path, or press Enter to skip frontend checks: `,
                    `   Try again, or press Enter to skip: `,
                );
                if (p) { confirmPath(p); targetOptions.frontend = path.resolve(p); }
                else process.stdout.write(`\n↷  Skipping frontend checks — no frontend given.\n   Cross-layer (CR-*) findings for the frontend layer won't run.\n\n`);
            }

            if (!targets.schemaFiles.length && !targetOptions.schema) {
                const p = await tryPath(
                    `⚠  Couldn't find a schema (looked for db/schema.sql, db/migrations/, or any .sql with CREATE TABLE).\n` +
                    `   Where is it? Enter a file path, or press Enter to skip database checks: `,
                    `   Try again, or press Enter to skip: `,
                );
                if (p) { confirmPath(p); targetOptions.schema = path.resolve(p); }
                else process.stdout.write(`\n↷  Skipping database checks — no schema given.\n\n`);
            }

            rlFallback.close();
        }
    }

    let result;
    try {
        // Detection never depends on the AI: --no-ai only turns off the advisor menu below.
        result = check(target, {
            ...targetOptions,
            verbose: flags.includes("--verbose"),
        });
    } catch (err) {
        process.stderr.write(`Error: ${err.message}\n`);
        return null;
    }

    if (flags.includes("--json")) {
        const jsonFailures = deriveParseFailures(result.notes);
        process.stdout.write(
            `${JSON.stringify(
                {
                    findings: result.findings,
                    unverifiable: result.unverifiable,
                    skipped: skippedCount(result.notes),
                    filesChecked: result.filesChecked,
                    stats: result.stats,
                    incomplete: jsonFailures.map(({ file, layer }) => ({ file, layer })),
                },
                null,
                2,
            )}\n`,
        );
        return result;
    }

    // The welcome screen needs the keyboard (arrow keys), so only with a terminal on stdin too.
    const welcome = isInteractive && isFancy() && Boolean(process.stdin.isTTY);

    if (result.findings.length === 0) {
        if (welcome) {
            await welcomeScreen(result, resolveTargets(target, targetOptions)); // only "Exit" to choose
            await exitScreen();
        } else {
            report(result, { verbose: flags.includes("--verbose"), root: path.resolve(target) });
        }
        return result;
    }

    if (isInteractive) {
        const warmUp = warmUpOllama(); // the local model loads while you read the list (never awaited)
        const targets = resolveTargets(target, targetOptions);
        let mttrMode = null;
        if (welcome) {
            // Temporary watcher: re-checks when files change during the welcome screen and updates the picker live.
            let notifyWelcome = null;
            const tempWatcher = createProjectWatcher(targets, {
                onChange: () => {
                    try { result = check(target, { ...targetOptions, verbose: flags.includes("--verbose") }); } catch {}
                    if (notifyWelcome) notifyWelcome(result);
                },
                onError: () => {},
            });
            const welcomeChoice = await welcomeScreen(result, targets, { onReady: (fn) => { notifyWelcome = fn; } });
            notifyWelcome = null;
            await tempWatcher.close();
            if (welcomeChoice === "exit") {
                warmUp.cancel();
                await exitScreen();
                return result;
            }
            if (welcomeChoice === "test") mttrMode = "test";
            logSessionStart("fancy", result); // the welcome box already showed the counts
            process.stdout.write("\n");
        } else if (isFancy()) {
            // The banner, then the "Found N issues" line; the menu prompts only after the banner has finished.
            const [aiLine, ...aiRest] = aiModeLine().replace(/\n$/, "").split("\n");
            logSessionStart("fancy", result);
            await animateBanner(
                process.stdout,
                {
                    projectPath: targets.root,
                    aiLine: aiLine.replace(/^AI Advisor: /, ""),
                    promptId: PROMPT_ID,
                    version: TOOL_VERSION,
                    counts: {
                        client: targets.clientFiles.length,
                        server: targets.serverFiles.length,
                        schema: targets.schemaFiles.length,
                    },
                },
                { onCancel: cancelFancy },
            );
            process.stdout.write(`${formatFoundLine(result.findings, process.stdout.columns || 80)}\n${aiRest.map((l) => `${l}\n`).join("")}`);
        } else {
            logSessionStart("plain", result);
            process.stdout.write(
                `\nPERN Stack API Validator\n` +
                    `Analyzed ${result.filesChecked} files across React, Express, and PostgreSQL.\n` +
                    `Found ${result.findings.length} cross-layer issue${result.findings.length === 1 ? "" : "s"}:\n` +
                    aiModeLine(),
            );
        }
        // fancy mode: the notices are their own framed section, wrapped to the terminal width; plain mode as before
        const noticeOptions = { verbose: flags.includes("--verbose"), interactive: true }; // "v" at the prompt lists them
        const notices = isFancy()
            ? noticePanel(collectNotices(result.notes, noticeOptions), process.stdout.columns || 80)
            : formatNotices(result.notes, { verbose: noticeOptions.verbose });
        if (notices) process.stdout.write((isFancy() ? "\n" : "") + notices + "\n");
        const verbose = flags.includes("--verbose");
        const final = await promptInteractive(result, targets.root, {
            verbose,
            revealList: welcome, // after "Review": the first list appears row by row
            recheck: () => check(target, { ...targetOptions, verbose }), // the same call as above, run again after edits
            snapshot: () => fileSnapshot(target, targetOptions),
            layerOf: () => layerOfFinding(target, targetOptions), // the files as they are when the person quits
            // a save is re-checked right away, while the menu waits at any prompt (src/report/file-watch.js)
            createWatcher: (handlers) => createProjectWatcher(targets, handlers),
            mttrMode,
        });
        warmUp.cancel(); // quitting never waits for the warm-up
        // Summary and exit code from the latest re-check: what the checker still reports when the person quits.
        // In fancy mode the session summary box already showed it.
        if (!final.summarized) process.stdout.write(summarize(final.findings, final.filesChecked) + "\n");
        return { ...result, findings: final.findings };
    } else {
        report(result, { verbose: flags.includes("--verbose"), root: path.resolve(target) });
    }

    return result;
}

/** "⚠ Check failed: <message> — waiting for the next save" (the stack only with --verbose). */
function watchFailLine(err, verbose) {
    const stack = verbose && err && err.stack ? `\n${err.stack}` : "";
    return `⚠ Check failed: ${err && err.message ? err.message : String(err)} — waiting for the next save${stack}`;
}

/**
 * Watch mode. The first check prints the full report, as before. After that each save prints one line with what
 * changed, then the full details of each NEW finding only; numbers stay the same across saves (the menu's
 * createEntries / reconcile). --full: the whole report on every save (the old output); --json: the full JSON on every
 * save. No AI calls. A check that throws prints one line and the watcher keeps running. Ctrl+C closes the watcher,
 * shows the session summary in fancy mode (no AI rows), and exits 0.
 * deps (tests only): createWatcher, chokidar, debounceMs, check, onStop, exit.
 */
async function runWatch(target, flags, targetOptions = {}, deps = {}) {
    let targets;
    try {
        targets = resolveTargets(target, targetOptions);
    } catch (err) {
        process.stderr.write(`Error: ${err.message}\n`);
        return 2;
    }
    if (!targets.schemaFiles.length && !targets.serverDir && !targets.clientDir) {
        console.error("No valid paths to watch found.");
        return 2;
    }
    const write = (text) => process.stdout.write(text);
    const verbose = flags.includes("--verbose");
    const full = flags.includes("--full") || flags.includes("--json"); // the whole report (or JSON) on every save
    // Ensure watcher runs non-interactively to avoid blocking terminal input on file saves
    const watchFlags = flags.includes("--no-interactive") ? flags : [...flags, "--no-interactive"];
    const runChecker = deps.check || ((opts) => check(target, opts));
    const exit = deps.exit || ((code) => process.exit(code));
    const fancy = isFancy();
    const waiting = "Waiting for changes… (Ctrl+C to stop)";

    if (fancy) {
        write(`\n${gradientText(MARK, colorDepth())}  watch mode\n`);
        write(`Watching ${targets.root} for saves… (Ctrl+C to stop)\n\n`);
    } else {
        console.log(`\nPERN Stack API Validator [Watch Mode]`);
        console.log(`Watching for file changes in ${target}... (press Ctrl+C to exit)\n`);
    }

    const startedAt = Date.now();
    let snapshot = fileSnapshot(target, targetOptions); // before the first check, so a save during it is caught
    let entries = null; // the session, as in the menu (null until a check has worked)
    let latest = null;
    const firstReport = (result) => {
        latest = result;
        report(result, { verbose, root: path.resolve(target) });
        entries = createEntries(menuOrder(result.findings));
        write(`\n${waiting}\n`);
    };

    // Initial check on startup
    if (full) {
        await runCheck(target, watchFlags, targetOptions);
    } else {
        try {
            firstReport(runChecker({ ...targetOptions, verbose }));
        } catch (err) {
            write(`${watchFailLine(err, verbose)}\n`);
        }
    }

    // A save: what changed is decided by the snapshot (the watcher only triggers), so a save outside the scanned
    // files prints nothing.
    const onChange = async () => {
        const now = fileSnapshot(target, targetOptions);
        if (!now) {
            write(`\n${watchFailLine(new Error("the project folders could not be read"), verbose)}\n`);
            return;
        }
        const changed = changedFiles(snapshot || {}, now);
        if (!changed.length) return;
        if (full) {
            // the old output: the event, the whole report (or JSON), "Ready"
            const rel = changed[0];
            const abs = path.join(targets.root, rel);
            const event = !(rel in now) ? "unlink" : !(snapshot && rel in snapshot) ? "add" : "change";
            snapshot = now;
            const shown = path.relative(process.cwd(), abs) || path.basename(abs);
            console.log(`\n[Watcher] ${event.toUpperCase()}: ${shown} — Validating...`);
            await runCheck(target, watchFlags, targetOptions);
            console.log(`\n[Watcher] Ready. Waiting for file changes...`);
            return;
        }
        const startedCheck = Date.now();
        let result;
        try {
            result = runChecker({ ...targetOptions, verbose });
        } catch (err) {
            write(`\n${watchFailLine(err, verbose)}\n`);
            return; // the snapshot is kept, so the next save checks these files again
        }
        const ms = Date.now() - startedCheck;
        snapshot = now;
        if (!entries) {
            firstReport(result); // the first check had failed: this one is the full report
            return;
        }
        const incomplete = incompleteInputs(result.notes, latest.notes);
        const skippedFiles = newSkipFiles(result.notes, latest.notes);
        const failures = deriveParseFailures(result.notes);
        const held = {
            files: new Set(failures.filter((p) => p.layer !== "schema").map((p) => p.file)),
            schema: failures.some((p) => p.layer === "schema"),
        };
        const visibleIncomplete = filterIncomplete(incomplete, held);
        const outcome = reconcile(entries, menuOrder(result.findings), { changed, incomplete: visibleIncomplete, skippedFiles, held });
        entries = outcome.entries;
        latest = result;
        const delta = formatWatchDelta(outcome, { changed, ms, incomplete: visibleIncomplete, color: fancy });
        const tip = parseTip(failures);
        write(`\n${tip ? `${delta}\n${tip}` : delta}\n`);
        const fresh = entries.filter((e) => e.state === "active" && outcome.added.includes(e.num));
        for (const e of fresh.sort((a, b) => a.num - b.num)) {
            write(`\n[${e.num}] ${formatFinding(e.finding, { verbose, root: path.resolve(target) })}\n`);
        }
        write(`\n${waiting}\n`);
    };

    const createWatcher =
        deps.createWatcher ||
        ((handlers) =>
            createProjectWatcher(targets, { ...handlers, chokidar: deps.chokidar, debounceMs: deps.debounceMs }));
    const watcher = createWatcher({
        onChange,
        onError: (err) => write(`\n${watchFailLine(err, verbose)}\n`),
    });

    // Ctrl+C: close the watcher; in fancy mode the session summary (no AI rows: watch mode never asks the AI).
    const stop = async () => {
        await watcher.close();
        if (fancy && entries) {
            await animateSummary(
                process.stdout,
                {
                    active: activeInMenuOrder(entries),
                    gone: entries.filter((e) => e.state === "gone"),
                    startedAt,
                    now: Date.now(),
                    exitCode: 0,
                    noAi: true,
                    layerOf: layerOfFinding(target, targetOptions),
                },
                { onCancel: () => exit(0) },
            );
        }
        exit(0);
    };
    (deps.onStop || ((fn) => process.once("SIGINT", fn)))(stop);
    return 0;
}

async function main(argv) {
    const args = argv.slice(2);

    if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
        process.stdout.write(USAGE);
        return 0;
    }

    const [command, ...rest] = args;
    if (command !== "check" && command !== "watch") {
        process.stderr.write(`Unknown command: ${command}\n\n${USAGE}`);
        return 2;
    }

    // --model takes a value ("--model ollama:qwen3.5:4b" or "--model=gemini"); take it out before finding the path.
    const args2 = [...rest];
    let modelPin = null;
    // --schema / --backend / --frontend: "--flag value" or "--flag=value"; null when absent.
    const valueFlags = { schema: null, backend: null, frontend: null };
    for (let i = 0; i < args2.length; i++) {
        const name = Object.keys(valueFlags).find((k) => args2[i] === `--${k}` || args2[i].startsWith(`--${k}=`));
        if (name) {
            if (args2[i] === `--${name}`) {
                valueFlags[name] = args2[i + 1] || "";
                args2.splice(i, 2);
            } else {
                valueFlags[name] = args2[i].slice(`--${name}=`.length);
                args2.splice(i, 1);
            }
            i--;
        } else if (args2[i] === "--model") {
            modelPin = args2[i + 1] || "";
            args2.splice(i, 2);
            i--;
        } else if (args2[i].startsWith("--model=")) {
            modelPin = args2[i].slice("--model=".length);
            args2.splice(i, 1);
            i--;
        }
    }
    const flags = args2.filter((arg) => arg.startsWith("--"));
    const target = args2.find((arg) => !arg.startsWith("--"));

    // Pick the AI for this run only (for demos: show the local model and the cloud model side by side).
    // A flag beats LLM_PROVIDER from .env or the shell.
    const providerFlags = AI_FLAGS.filter((flag) => flags.includes(flag));
    if (providerFlags.length + (modelPin !== null ? 1 : 0) > 1) {
        process.stderr.write(`Error: use only one of ${AI_FLAGS.join(", ")}, --model.\n\n${USAGE}`);
        return 2;
    }
    if (providerFlags.length === 1) {
        process.env.LLM_PROVIDER = providerFlags[0].slice(2);
        process.env.LLM_PROVIDER_FROM_FLAG = providerFlags[0];
    }
    if (modelPin !== null) {
        const pinError = applyModelPin(modelPin);
        if (pinError) {
            process.stderr.write(`Error: ${pinError}\n\n${USAGE}`);
            return 2;
        }
    }

    if (!target) {
        process.stderr.write(`Error: ${command} requires a path.\n\n` + USAGE);
        return 2;
    }
    const needs = { schema: "a .sql file path", backend: "a folder path", frontend: "a folder path" };
    for (const [name, value] of Object.entries(valueFlags)) {
        if (value !== null && !value) {
            process.stderr.write(`Error: --${name} needs ${needs[name]}.\n\n${USAGE}`);
            return 2;
        }
    }
    const targetOptions = {
        schema: valueFlags.schema || undefined,
        backend: valueFlags.backend || undefined,
        frontend: valueFlags.frontend || undefined,
    };

    if (command === "check") {
        const result = await runCheck(target, flags, targetOptions);
        if (!result) return 2;
        // TRD §4.4: exit 1 only on an error-severity finding; warnings are advisory.
        return exitCodeFor(result.findings);
    } else if (command === "watch") {
        return runWatch(target, flags, targetOptions);
    }
}

if (require.main === module) {
    main(process.argv)
        .then((exitCode) => {
            // watch returns 0 once it is watching (it keeps running); a non-zero code is a startup error.
            if (exitCode) process.exitCode = exitCode;
        })
        .catch((err) => {
            console.error(err);
            process.exitCode = 1;
        });
}

// For the tests (test/ai-client.test.js): the menu and watch mode, driven with a fake watcher, stdin and AI.
module.exports = { promptInteractive, runWatch };
