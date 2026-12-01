"use strict";
/**
 * study-tools/manual-timer.js — Manual-condition timer for the MTTR/TSR study (SOP#4).
 * Run as: node study-tools/manual-timer.js <project>
 * Does not go through bin/shiftsync.js; never prints checker output to the participant.
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { check, resolveTargets } = require("../src/check");
const { findingKey } = require("../src/report/menu-session");
const { createProjectWatcher } = require("../src/report/file-watch");

const LOG_FILE = "manual-log.jsonl";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fmtTime(iso) {
    const d = new Date(iso);
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

function fmtElapsed(ms) {
    const s = Math.round(Math.abs(ms) / 1000);
    const m = Math.floor(s / 60);
    return m > 0 ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

function appendLog(obj) {
    try {
        fs.appendFileSync(LOG_FILE, JSON.stringify(obj) + "\n");
    } catch {
        // never crash the session over a log write failure
    }
}

function ask(rl, prompt) {
    return new Promise((resolve) => rl.question(prompt, resolve));
}

/** Build a plain-text box from an array of content strings. No color, no bold. */
function plainBox(title, contentRows) {
    const cols = process.stdout.columns || 80;
    const inner = Math.min(80, Math.max(60, cols - 2));
    const top = "╭─ " + title + " " + "─".repeat(Math.max(0, inner - title.length - 3)) + "╮";
    const bottom = "╰" + "─".repeat(inner) + "╯";
    const lines = [top];
    for (const row of contentRows) {
        const text = String(row);
        const pad = Math.max(0, inner - 2 - text.length);
        lines.push("│ " + text + " ".repeat(pad) + " │");
    }
    lines.push(bottom);
    return lines.join("\n");
}

function divider(inner) {
    return " " + "─".repeat(inner - 4) + " ";
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
    const projectArg = process.argv[2];
    if (!projectArg) {
        process.stderr.write("Usage: node study-tools/manual-timer.js <project>\n");
        process.exit(1);
    }
    const projectPath = path.resolve(projectArg);
    if (!fs.existsSync(projectPath)) {
        process.stderr.write(`Error: project path not found: ${projectPath}\n`);
        process.exit(1);
    }

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

    // --- Collect ID and Set (same validation shape as the tool-assisted timer) ---
    let participantId = "";
    while (!participantId) {
        participantId = (await ask(rl, "\nParticipant ID: ")).trim();
        if (!participantId) process.stdout.write("  ID cannot be blank.\n");
    }
    let set = "";
    while (!set || !/^[AB]$/i.test(set)) {
        if (set) process.stdout.write("  Enter A or B.\n");
        set = (await ask(rl, "Set (A or B): ")).trim();
    }
    set = set.toUpperCase();

    // --- Baseline scan (silent) ---
    let lastFindings;
    try {
        const result = check(projectPath, {});
        lastFindings = new Map((result.findings || []).map((f) => [findingKey(f), f]));
    } catch {
        lastFindings = new Map();
    }

    // --- Session state ---
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    let lastLapMs = startMs;
    const laps = []; // { lapNumber, rule, key, splitMs, at }

    appendLog({ event: "session-start", participant: participantId, condition: "manual", set, at: startedAt });

    // --- File watcher: re-runs checker silently on every save ---
    const targets = resolveTargets(projectPath, {});
    const watcher = createProjectWatcher(targets, {
        onChange: async () => {
            let newFindings;
            try {
                const result = check(projectPath, {});
                newFindings = new Map((result.findings || []).map((f) => [findingKey(f), f]));
            } catch {
                return; // parse errors don't count as resolutions
            }
            const now = Date.now();
            for (const [key, finding] of lastFindings) {
                if (!newFindings.has(key)) {
                    const splitMs = now - lastLapMs;
                    lastLapMs = now;
                    const lap = {
                        lapNumber: laps.length + 1,
                        rule: finding.rule || "",
                        key,
                        splitMs,
                        at: new Date(now).toISOString(),
                    };
                    laps.push(lap);
                    appendLog({ event: "lap", ...lap });
                }
            }
            lastFindings = newFindings;
        },
        onError: () => {}, // silent
    });

    // --- Participant-facing prompt ---
    process.stdout.write(
        "\nSession started. Work normally — this won't interrupt you.\n" +
        "Type q then Enter when you're done.\n\n",
    );

    // --- Wait for quit ---
    let confirmed = false;
    while (!confirmed) {
        const input = (await ask(rl, "❯ ")).trim().toLowerCase();
        if (input !== "q" && input !== "quit" && input !== "exit") continue;
        const confirm = (await ask(
            rl,
            "\nQuit the session? Type your Participant ID to confirm, or press Enter to cancel: ",
        )).trim();
        if (confirm === participantId) confirmed = true;
        else process.stdout.write("↩  Cancelled — session still running.\n\n");
    }

    watcher.close();
    rl.close();

    // --- Log session-end ---
    const endMs = Date.now();
    const totalElapsedMs = endMs - startMs;
    const sumLapMs = laps.reduce((s, l) => s + l.splitMs, 0);
    const trailingMs = totalElapsedMs - sumLapMs;
    const endedAt = new Date(endMs).toISOString();
    appendLog({ event: "session-end", totalLaps: laps.length, sumLapMs, trailingMs, totalElapsedMs, at: endedAt });

    // --- Plain-text summary box ---
    const cols = process.stdout.columns || 80;
    const inner = Math.min(80, Math.max(60, cols - 2));
    const div = divider(inner);
    const header = `participant ${participantId} · set: ${set} · condition: manual`;

    const colW = { lap: 4, rule: 6, resolved: 20, split: 20 };
    const tableHeader =
        "Lap".padEnd(colW.lap + 1) +
        "Rule".padEnd(colW.rule + 1) +
        "Resolved".padEnd(colW.resolved + 1) +
        "Split";

    const tableRows = laps.map((l) => {
        const at = fmtTime(l.at);
        return (
            String(l.lapNumber).padEnd(colW.lap + 1) +
            l.rule.padEnd(colW.rule + 1) +
            at.padEnd(colW.resolved + 1) +
            fmtElapsed(l.splitMs)
        );
    });

    const mttrMs = laps.length > 0 ? sumLapMs / laps.length : null;

    const contentRows = [
        header,
        div,
        tableHeader,
        div,
        ...(tableRows.length ? tableRows : ["(no laps recorded)"]),
        div,
        "",
        `Total laps: ${laps.length}`,
        `Sum of lap times: ${laps.length > 0 ? fmtElapsed(sumLapMs) : "—"}`,
        `MTTR = ${mttrMs !== null ? fmtElapsed(sumLapMs) + " ÷ " + laps.length + " = " + fmtElapsed(mttrMs) : "—"}`,
        "",
        `Trailing time (still running at quit): ${fmtElapsed(trailingMs)}`,
        `Total session time: ${fmtElapsed(totalElapsedMs)}`,
    ];

    process.stdout.write("\n" + plainBox("Manual session summary", contentRows) + "\n");
}

main().catch((err) => {
    process.stderr.write(`Fatal: ${err.message}\n`);
    process.exit(1);
});
