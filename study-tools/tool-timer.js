"use strict";
/**
 * study-tools/tool-timer.js — MTTR/TSR study instrumentation (SOP#4).
 * Active only when SHIFTSYNC_TEST_DEV=1; never affects detection, the AI prompt, or existing logs.
 */
const fs = require("fs");
const { findingKey } = require("../src/report/menu-session");
// --- self-contained UI helpers (study-tools owns its own presentation layer,
//     independent of src/ui and src/report/terminal, by design — see CLAUDE.md context) ---
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const visibleLength = (s) => [...String(s).replace(ANSI, "")].length;
const boxWidth = (columns) => Math.min(80, Math.max(20, (columns || 80) - 2));
const padEnd = (s, w) => `${s}${" ".repeat(Math.max(0, w - visibleLength(s)))}`;
const cutText = (s, max) => {
    const chars = [...String(s)];
    return chars.length <= max ? String(s) : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
};
const cutRow = (r, max) => (visibleLength(r) <= max ? r : cutText(r.replace(ANSI, ""), max));
function boxLines(rows, width) {
    const title = "─ Session summary ";
    const top = `╭${title}${"─".repeat(Math.max(0, width - 2 - title.length))}╮`;
    const body = rows.map((r) => `│ ${padEnd(cutRow(r, width - 4), width - 4)} │`);
    return [top, ...body, `╰${"─".repeat(width - 2)}╯`];
}

const useColor =
    process.env.NO_COLOR === undefined &&
    process.env.FORCE_COLOR !== "0" &&
    (process.env.FORCE_COLOR !== undefined || process.stdout.isTTY);
const paint = (code) => (text) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : String(text));
const red = paint(31);
const green = paint(32);

const CAP_MS = 15 * 60 * 1000;
const LOG_FILE = "mttr-log.jsonl";

class MttrSession {
    constructor(participantId, set) {
        this._id = participantId;
        this._set = set;
        this._starts     = new Map(); // num -> { finding, startedAt (ISO), startedMs }
        this._resolved   = new Map(); // num -> { resolvedAt (ISO), elapsedMs }
        this._unresolved = new Map(); // num -> { reason: "capped"|"enter"|"quit", at (ISO), elapsedMs }
        this._neverPicked = new Map(); // num -> { finding, at (ISO) }
        this._aiCalls    = new Map(); // num -> [{ at, provider, ms }]
        this._timers     = new Map();
        this._locked     = null; // currently-locked issue num, or null
        this._unlockCb   = null; // set by menu while waiting at the locked prompt
    }

    /** Lock an issue: start the clock and the 15-minute cap timer. Idempotent for the same num. */
    lockIssue(num, finding) {
        if (this._starts.has(num)) return;
        const startedAt = new Date().toISOString();
        this._starts.set(num, { finding, startedAt, startedMs: Date.now() });
        this._locked = num;
        const line = this._base("issue-start", num, finding, { at: startedAt });
        this._log(line);
        const timer = setTimeout(() => this._onCap(num), CAP_MS);
        if (timer.unref) timer.unref();
        this._timers.set(num, timer);
    }

    /** Append one AI-call record for the given issue number. */
    recordAiCall(num, callInfo) {
        if (!this._aiCalls.has(num)) this._aiCalls.set(num, []);
        this._aiCalls.get(num).push(callInfo);
    }

    /** Called when a finding is no longer reported; maps to "issue-resolved" in the log. */
    resolveIssue(num, finding) {
        if (this._resolved.has(num)) return;
        const start = this._starts.get(num);
        if (!start) return; // never selected
        const resolvedAt = new Date().toISOString();
        const elapsedMs = Date.now() - start.startedMs;
        this._resolved.set(num, { resolvedAt, elapsedMs });
        clearTimeout(this._timers.get(num));
        this._timers.delete(num);
        if (this._locked === num) this._locked = null;
        const aiCalls = this._aiCalls.get(num) || [];
        const line = this._base("issue-resolved", num, finding || start.finding, {
            at: resolvedAt,
            elapsedMs,
            askedAI: aiCalls.length > 0,
            aiCalls,
        });
        this._log(line);
        this._fireUnlock("resolved");
    }

    /** Mark an issue unresolved (participant gave up, hit cap, or quit). */
    markUnresolved(num, reason) {
        if (this._resolved.has(num) || this._unresolved.has(num)) return;
        const start = this._starts.get(num);
        const at = new Date().toISOString();
        const elapsedMs = start ? Date.now() - start.startedMs : 0;
        this._unresolved.set(num, { reason, at, elapsedMs });
        clearTimeout(this._timers.get(num));
        this._timers.delete(num);
        if (this._locked === num) this._locked = null;
        const line = this._base("issue-unresolved", num, start ? start.finding : null, { at, elapsedMs, reason });
        this._log(line);
        this._fireUnlock(reason);
    }

    setUnlockCb(cb) { this._unlockCb = cb; }
    clearUnlockCb() { this._unlockCb = null; }
    isLocked(num) { return this._locked === num; }
    hasBeenPicked(num) { return this._starts.has(num); }

    /** Call on quit or session end. Marks never-picked issues, writes session-end log, prints summary. */
    endSession(openEntries) {
        for (const [, t] of this._timers) clearTimeout(t);
        this._timers.clear();
        if (this._locked !== null) {
            this.markUnresolved(this._locked, "quit");
        }
        const at = new Date().toISOString();
        for (const e of openEntries) {
            const num = e.num;
            if (!this._starts.has(num) && !this._neverPicked.has(num)) {
                this._neverPicked.set(num, { finding: e.finding, at });
                const line = this._base("issue-unresolved", num, e.finding, { at, elapsedMs: 0, reason: "quit" });
                this._log(line);
            }
        }
        this._log({
            event: "session-end",
            participant: this._id,
            condition: "tool",
            set: this._set,
            at,
            openIssues: openEntries.map((e) => e.num),
        });
        this._printSummary();
    }

    /** One-line elapsed-time summary for all started-but-unresolved issues, or null if none. */
    timingLine() {
        const now = Date.now();
        const parts = [];
        for (const [num, start] of this._starts) {
            if (this._resolved.has(num) || this._unresolved.has(num)) continue;
            parts.push(`#${num} ${_fmtElapsed(now - start.startedMs)}`);
        }
        return parts.length ? `⏱  Timing: ${parts.join("  ")}` : null;
    }

    _onCap(num) {
        if (!this._starts.has(num) || this._resolved.has(num) || this._unresolved.has(num)) return;
        this.markUnresolved(num, "capped");
    }

    _fireUnlock(reason) {
        const cb = this._unlockCb;
        this._unlockCb = null;
        if (cb) cb(reason);
    }

    _base(event, num, finding, extra) {
        return {
            event,
            participant: this._id,
            condition: "tool",
            set: this._set,
            issue: num,
            rule: (finding || {}).rule || "",
            key: finding ? findingKey(finding) : "",
            ...extra,
        };
    }

    _log(obj) {
        try {
            fs.appendFileSync(LOG_FILE, JSON.stringify(obj) + "\n");
        } catch {
            // never crash the session over a log write failure
        }
    }

    _printSummary() {
        const columns = process.stdout.columns || 80;
        const bw = boxWidth(columns);
        const inner = bw - 2; // between the │ characters

        // Header line inside the box
        const header = `participant ${this._id} · set: ${this._set} · condition: tool`;
        const divLine = "─".repeat(inner - 4); // fits content area: inner - 2 usable, minus 2 surrounding spaces

        // Column widths: # 2, Rule 4, Started 8, Resolved 8, Elapsed 6, Cap 8, AI? 3 = 43 + 6 spaces = 49
        // Outcome gets the rest
        const fixedCols = 2 + 1 + 4 + 1 + 8 + 1 + 8 + 1 + 6 + 1 + 8 + 1 + 3 + 1; // 47
        const outcomeW = Math.max(10, inner - 2 - fixedCols);
        const col = (n, rule, st, res, ela, cap, ai, out) => {
            const nS = _pad(String(n), 2);
            const rS = _pad(rule, 4);
            const sS = _pad(st, 8);
            const resS = _pad(res, 8);
            const eS = _pad(ela, 6);
            const cS = _pad(cap, 8);
            const aS = _pad(ai, 3);
            const oS = cutText(out, outcomeW);
            return `${nS} ${rS} ${sS} ${resS} ${eS} ${cS} ${aS} ${oS}`;
        };

        const rows = [];
        for (const [num, start] of this._starts) {
            const res = this._resolved.get(num);
            const unres = this._unresolved.get(num);
            const aiCalls = this._aiCalls.get(num) || [];
            const capHit = unres && unres.reason === "capped";
            const elapsedMs = res ? res.elapsedMs : unres ? unres.elapsedMs : Date.now() - start.startedMs;
            let outcome;
            if (res) {
                outcome = green("✓") + " resolved";
            } else if (unres) {
                const reasons = { capped: "15-min cap", enter: "gave up", quit: "session ended" };
                outcome = red("✖") + ` unresolved (${reasons[unres.reason] || unres.reason})`;
            } else {
                outcome = "⏱ in progress";
            }
            rows.push({
                num,
                rule: start.finding.rule || "",
                startedAt: _fmtTime(start.startedAt),
                resolvedAt: res ? _fmtTime(res.resolvedAt) : "—",
                elapsed: _fmtElapsed(elapsedMs),
                cap: capHit ? "hit" : "—",
                ai: aiCalls.length > 0 ? "yes" : "no",
                outcome,
            });
        }
        // never-picked entries: shown in summary with no start/resolve times
        for (const [num, info] of this._neverPicked) {
            rows.push({
                num,
                rule: (info.finding && info.finding.rule) || "",
                startedAt: "—",
                resolvedAt: "—",
                elapsed: "—",
                cap: "—",
                ai: "no",
                outcome: red("✖") + " unresolved (session ended)",
            });
        }
        rows.sort((a, b) => a.num - b.num);

        const resolved = [...this._resolved.values()];
        const unresolved = [...this._unresolved.values()];
        const neverPicked = [...this._neverPicked.values()];
        const resolvedCount = resolved.length;
        const totalForTsr = resolvedCount + unresolved.length + neverPicked.length;
        const tsrPct = totalForTsr > 0 ? ((resolvedCount / totalForTsr) * 100).toFixed(1) : "0.0";
        const mttrMs = resolvedCount > 0 ? resolved.reduce((s, r) => s + r.elapsedMs, 0) / resolvedCount : null;

        const tableHeader = col("#", "Rule", "Started", "Resolved", "Elap.", "Cap", "AI?", "Outcome");
        const tableLines = [
            ` ${divLine} `,
            tableHeader,
            ` ${divLine} `,
            ...rows.map((r) => col(r.num, r.rule, r.startedAt, r.resolvedAt, r.elapsed, r.cap, r.ai, r.outcome)),
            ` ${divLine} `,
        ];

        const summaryLines = [
            "",
            `Resolved: ${resolvedCount} · Unresolved: ${unresolved.length + neverPicked.length}`,
            "",
            `Total time (resolved only): ${mttrMs !== null ? _fmtElapsed(mttrMs * resolvedCount) : "—"}`,
            `Issues resolved: ${resolvedCount}`,
            `MTTR = ${mttrMs !== null ? _fmtElapsed(mttrMs) : "—"}`,
            "",
            `Total issues: ${totalForTsr}`,
            `TSR = ${resolvedCount} ÷ ${totalForTsr} = ${tsrPct}%`,
        ];

        const contentRows = [header, ...tableLines, ...summaryLines];
        const lines = boxLines(contentRows, bw);
        process.stdout.write("\n" + lines.join("\n") + "\n");
    }
}

function _fmtTime(iso) {
    const d = new Date(iso);
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

function _fmtElapsed(ms) {
    const s = Math.round(Math.abs(ms) / 1000);
    const m = Math.floor(s / 60);
    return m > 0 ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

function _pad(s, w) {
    const str = String(s);
    return str.length >= w ? str : str + " ".repeat(w - str.length);
}

module.exports = { MttrSession };
