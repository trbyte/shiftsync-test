"use strict";
/**
 * src/ui/index.js — all fancy-mode / TUI code in one place. Import via require("../src/ui").
 * Display only: nothing here changes what is checked, sent to the AI, logged or returned.
 * This folder can be deleted after testing; the tool then runs in plain output mode automatically.
 */
const path = require("path");
const fs = require("fs");
const { resolveTargets } = require("../check");
const { logEvent, PROMPT_ID, geminiKeyConfigured } = require("../ai/client");
const { grey } = require("../report/terminal");

const spinner = require("./spinner");
const logo = require("./logo");
const banner = require("./banner");
const welcome = require("./welcome");

/** The tool's version for the banner; "?" when package.json cannot be read (the tool must still run). */
const TOOL_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")).version || "?";
    } catch {
        return "?";
    }
})();

/** One line above the menu saying which AI will answer, so a demo audience can see it. */
function aiModeLine() {
    if (process.env.LLM_MODEL_PINNED) {
        return `AI Advisor: pinned to ${process.env.LLM_MODEL_PINNED} (evaluation run, no fallback) — chosen with --model\n`;
    }
    const mode = String(process.env.LLM_PROVIDER || "auto").toLowerCase();
    const label =
        {
            ollama: "local model only (Ollama)",
            gemini: "cloud model only (Gemini)",
        }[mode] || "local model first (Ollama), cloud backup (Gemini)";
    const source = process.env.LLM_PROVIDER_FROM_FLAG ? ` — chosen with ${process.env.LLM_PROVIDER_FROM_FLAG}` : "";
    // Gemini is the secondary option and uses the person's own key: say so once when it is missing.
    const keyHint =
        mode !== "ollama" && !geminiKeyConfigured()
            ? "Tip: no Gemini key set — add your own GEMINI_API_KEY to .env to enable the cloud model.\n"
            : "";
    return `AI Advisor: ${label}${source}\n${keyHint}`;
}

/** Ctrl+C in fancy mode: no animation; stop any status line, show the cursor, say what happened. */
function cancelFancy() {
    spinner.stopAll();
    banner.restoreCursors();
    process.stdout.write(`\n\n${banner.formatCancelled({ logFile: process.env.LLM_LOG_FILE })}\n`);
    process.exit(0);
}

/**
 * finding -> "client" | "server" | null, from the files resolveTargets lists (paths relative to the project root,
 * as findings name them). For the summary's "Where things stand" line.
 */
function layerOfFinding(target, targetOptions) {
    let t;
    try {
        t = resolveTargets(target, targetOptions);
    } catch {
        return () => null;
    }
    const rel = (files) => new Set(files.map((f) => path.relative(t.root, f)));
    const client = rel(t.clientFiles);
    const server = rel(t.serverFiles);
    return (f) => {
        const file = String(f.sourceFile || "");
        if (client.has(file)) return "client";
        if (server.has(file)) return "server";
        return null;
    };
}

/**
 * The welcome screen (fancy mode, keyboard on a terminal): the centered banner, what was found, any AI tip, then an
 * arrow-key choice. Resolves "review" or "exit". With no issues the only option is Exit.
 */
async function welcomeScreen(result, targets, { onReady = null } = {}) {
    const [aiLine, ...aiRest] = aiModeLine().replace(/\n$/, "").split("\n");
    const bannerResult = await banner.animateBanner(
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
            foundLine: banner.formatWelcomeFound(result.findings),
        },
        { onCancel: cancelFancy, center: true },
    );
    const columns = process.stdout.columns || 80;
    for (const tip of aiRest) process.stdout.write(`${welcome.centerLine(grey(tip), columns)}\n`);
    process.stdout.write("\n");
    const testDev = /^(1|true|yes)$/i.test(String(process.env.SHIFTSYNC_TEST_DEV || "").trim());
    const buildOptions = (n) =>
        n && testDev
            ? [
                //   { label: "Test", value: "test", keepsKeyboard: true },
                  { label: "Dev", value: "dev", keepsKeyboard: true },
                  { label: "Exit", value: "exit", quit: true },
              ]
            : n
            ? [
                  { label: `Review ${n} issue${n === 1 ? "" : "s"}`, value: "review", keepsKeyboard: true },
                  { label: "Exit", value: "exit", quit: true },
              ]
            : [{ label: "Exit", value: "exit", quit: true }];
    // bannerResult: { buildFoundRow(text), linesAfterFound } when the banner drew a found line, else null.
    // linesAbovePicker: lines from the found row down to the top of the picker area (tips + blank).
    const { buildFoundRow = null, linesAfterFound = 0 } = bannerResult || {};
    // linesAfterFound lines sit below the found row; aiRest.length tip lines then a blank precede the picker.
    // +2: one for the blank line (process.stdout.write("\n") before chooseOption), one because moving from
    // the picker top back through linesAbovePicker lines overshoots by one without it.
    const linesAbovePicker = linesAfterFound + aiRest.length + 2;
    let pickerUpdate = null;
    let getPickerDrawn = null;
    if (onReady) onReady((newResult) => {
        if (!pickerUpdate) return;
        // Cursor-up into the banner box, overwrite the found line, cursor back down, then update the picker.
        if (buildFoundRow && getPickerDrawn) {
            const totalUp = getPickerDrawn() + linesAbovePicker;
            const newRow = buildFoundRow(banner.formatWelcomeFound(newResult.findings));
            process.stdout.write(`\x1b[${totalUp}A\r\x1b[K${newRow}\x1b[${totalUp}B`);
        }
        pickerUpdate(buildOptions(newResult.findings.length));
    });
    return welcome.chooseOption(buildOptions(result.findings.length), {
        onCancel: cancelFancy,
        onUpdate: onReady ? (updateFn, getDrawn) => { pickerUpdate = updateFn; getPickerDrawn = getDrawn; } : null,
    });
}

/**
 * Leaving from the welcome screen: nothing was reviewed, so no summary and no issue counts, only the goodbye. The
 * exit code itself is unchanged (exitCodeFor, as always), so scripts see the same result.
 */
async function exitScreen() {
    await banner.animateGoodbye(process.stdout, { onCancel: cancelFancy });
}

/**
 * Log line for timing studies (MTTR): the moment the person starts working on the issues — "Review" chosen on the
 * welcome screen, or the menu opening when there is no welcome screen. Only with LLM_LOG_FILE; readers skip "event"
 * lines. Nothing on screen changes.
 */
function logSessionStart(mode, result) {
    logEvent({ event: "session-start", at: new Date().toISOString(), mode, issues: result.findings.length });
}

module.exports = {
    ...spinner,
    ...logo,
    ...banner,
    ...welcome,
    TOOL_VERSION,
    aiModeLine,
    cancelFancy,
    layerOfFinding,
    welcomeScreen,
    exitScreen,
    logSessionStart,
};
