"use strict";
/**
 * src/ai/mttr.js — MTTR/TSR study instrumentation (SOP#4).
 * Active only when SHIFTSYNC_TEST_DEV=1; never affects detection, the AI prompt, or existing logs.
 */
const fs = require("fs");
const { findingKey } = require("../report/menu-session");
const { boxWidth, visibleLength, boxLines, cutText } = require("../ui/banner");
const { grey, bold, green, red, yellow } = require("../report/terminal");

const CAP_MS = 15 * 60 * 1000;
const LOG_FILE = "mttr-log.jsonl";

class MttrSession {
    constructor(participantId, set) {
        this._id = participantId;
        this._set = set;
        this._starts     = new Map(); // num -> { finding, startedAt (ISO), startedMs }
        this._resolved   = new Map(); // num -> { resolvedAt (ISO), elapsedMs }
        this._unresolved = new Map(); // num -> { reason: "capped"|"enter"|"quit", at (ISO), elapsedMs }
        this._neverPicked = new Map(); // num -> { finding, at (ISO) } — filled by endSession
        this._aiCalls    = new Map(); // num -> [{ at, provider, ms }]
        this._timers     = new Map();
        this._locked     = null;      // currently-locked issue num, or null
        this._unlockCb   = null;      // set by menu while waiting at the locked prompt
    }

    /**
     * Lock this issue: start its clock, set it as the session lock.
     * Idempotent — a second call for the same num is a no-op.
     */
    lockIssue(num, finding) {
        if (this._starts.has(num)) return;
        const startedAt = new Date().toISOString();
        this._starts.set(num, { finding, startedAt, startedMs: Date.now() });
        this._locked = num;
        this._log(this._base("issue-start", num, finding, { at: startedAt }));
        const timer = setTimeout(() => this._onCap(num), CAP_MS);
        if (timer.unref) timer.unref();
        this._timers.set(num, timer);
    }

    /** Append one AI-call record for the given issue number. */
    recordAiCall(num, callInfo) {
        if (!this._aiCalls.has(num)) this._aiCalls.set(num, []);
        this._aiCalls.get(num).push(callInfo);
    }

    /**
     * Called from reconcile's goneNow: the finding is no longer reported — counts as resolved.
     * Clears the lock and fires the unlock callback so the locked prompt wakes up.
     */
    resolveIssue(num, finding) {
        if (this._resolved.has(num) || this._unresolved.has(num)) return;
        const start = this._starts.get(num);
        if (!start) return;
        const resolvedAt = new Date().toISOString();
        const elapsedMs = Date.now() - start.startedMs;
        this._resolved.set(num, { resolvedAt, elapsedMs });
        clearTimeout(this._timers.get(num));
        this._timers.delete(num);
        const aiCalls = this._aiCalls.get(num) || [];
        this._log(this._base("issue-resolved", num, finding || start.finding, {
            at: resolvedAt, elapsedMs,
            askedAI: aiCalls.length > 0, aiCalls,
        }));
        if (this._locked === num) {
            this._locked = null;
            this._fireUnlock("resolved");
        }
    }

    /**
     * Mark a picked issue as unresolved (reason: "enter" | "capped" | "quit").
     * Clears the lock and fires the unlock callback.
     */
    markUnresolved(num, reason) {
        if (this._resolved.has(num) || this._unresolved.has(num)) return;
        const start = this._starts.get(num);
        if (!start) return;
        const at = new Date().toISOString();
        const elapsedMs = Date.now() - start.startedMs;
        this._unresolved.set(num, { reason, at, elapsedMs });
        clearTimeout(this._timers.get(num));
        this._timers.delete(num);
        const aiCalls = this._aiCalls.get(num) || [];
        this._log(this._base("issue-unresolved", num, start.finding, {
            at, elapsedMs, reason,
            askedAI: aiCalls.length > 0, aiCalls,
        }));
        if (this._locked === num) {
            this._locked = null;
            this._fireUnlock(reason);
        }
    }

    /** The menu sets this callback while waiting at the locked prompt; fires when cap/resolve/unresolved. */
    setUnlockCb(cb) { this._unlockCb = cb; }
    clearUnlockCb()  { this._unlockCb = null; }

    /** True when num is the currently-locked issue. */
    isLocked(num) { return this._locked === num; }

    /** True when this num has been started (regardless of outcome). */
    hasBeenPicked(num) { return this._starts.has(num); }

    /** Call on quit; prints the summary box and writes the session-end log line. */
    endSession(openEntries) {
        for (const [, t] of this._timers) clearTimeout(t);
        this._timers.clear();
        // Any still-locked issue is implicitly quit.
        if (this._locked !== null) this.markUnresolved(this._locked, "quit");
        // Every active issue that was never picked also counts as unresolved (session ended).
        const at = new Date().toISOString();
        for (const e of openEntries) {
            if (!this._starts.has(e.num) && !this._resolved.has(e.num)) {
                this._neverPicked.set(e.num, { finding: e.finding, at });
                this._log(this._base("issue-unresolved", e.num, e.finding, {
                    at, elapsedMs: 0, reason: "quit", askedAI: false, aiCalls: [],
                }));
            }
        }
        const resolvedNums = [...this._resolved.keys()];
        const unresolvedRows = [
            ...[...this._unresolved.entries()].map(([n, v]) => ({ num: n, reason: v.reason })),
            ...[...this._neverPicked.keys()].map((n) => ({ num: n, reason: "quit" })),
        ];
        const total = resolvedNums.length + unresolvedRows.length;
        const tsr = total > 0 ? resolvedNums.length / total : null;
        this._log({
            event: "session-end",
            participant: this._id,
            condition: "tool",
            set: this._set,
            at,
            openIssues: openEntries.map((e) => e.num),
            resolved: resolvedNums.length,
            unresolved: unresolvedRows,
            tsr: tsr !== null ? Math.round(tsr * 1000) / 1000 : null,
        });
        this._printSummary();
    }

    _onCap(num) {
        if (!this._starts.has(num) || this._resolved.has(num) || this._unresolved.has(num)) return;
        process.stdout.write(`\n⏱  Issue #${num} reached the 15-minute cap — marking as unresolved.\n`);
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
        try { fs.appendFileSync(LOG_FILE, JSON.stringify(obj) + "\n"); } catch { /* never crash */ }
    }

    _printSummary() {
        const columns = (process.stdout.columns || 80);
        const width = boxWidth(columns);
        const inner = width - 4; // space between │ and │ minus 2-space margin each side
        const vl = visibleLength;
        const fit = (s, max) => vl(s) <= max ? s : cutText(String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""), max);

        // Build table rows — picked issues (with times) + never-picked (dashes)
        const tableRows = [];
        for (const [num, start] of this._starts) {
            const res   = this._resolved.get(num);
            const unres = this._unresolved.get(num);
            const aiCalls = this._aiCalls.get(num) || [];
            let elapsedMs, resolvedAt, capLabel, outcome, still;
            if (res) {
                elapsedMs  = res.elapsedMs;
                resolvedAt = fmtTime(res.resolvedAt);
                capLabel   = "—";
                outcome    = `${green("✓")} resolved`;
                still      = false;
            } else if (unres) {
                elapsedMs  = unres.elapsedMs;
                resolvedAt = "—";
                capLabel   = unres.reason === "capped" ? "hit @15m" : "—";
                still      = false;
                if (unres.reason === "capped")       outcome = `${yellow("✖")} unresolved (15-min cap)`;
                else if (unres.reason === "enter")   outcome = `${yellow("✖")} unresolved (gave up)`;
                else                                 outcome = `${yellow("✖")} unresolved (session ended)`;
            } else {
                elapsedMs  = Date.now() - start.startedMs;
                resolvedAt = "—";
                capLabel   = "—";
                outcome    = `${yellow("✖")} unresolved (session ended)`;
                still      = true;
            }
            tableRows.push({
                num,
                rule: start.finding.rule || "",
                startedAt: fmtTime(start.startedAt),
                resolvedAt,
                elapsed: fmtElapsed(elapsedMs) + (still ? "*" : ""),
                cap: capLabel,
                ai: aiCalls.length > 0 ? "yes" : "no",
                outcome,
            });
        }
        for (const [num, np] of this._neverPicked) {
            tableRows.push({
                num,
                rule: np.finding.rule || "",
                startedAt: "—",
                resolvedAt: "—",
                elapsed: "—",
                cap: "—",
                ai: "no",
                outcome: `${yellow("✖")} unresolved (session ended)`,
            });
        }
        tableRows.sort((a, b) => a.num - b.num);

        // Column widths (fixed, matches spec shape)
        // Fixed left cols: #2 Rule4 St8 Res8 Ela6 Cap8 AI3 = 2+1+4+1+8+1+8+1+6+1+8+1+3 = 45 chars + 1 sep = 46
        // Leaves inner-46 = 74-46 = 28 for Outcome ("✖ unresolved (session ended)" = 28 visible — exact fit).
        const col = (n, rule, st, res, ela, cap, ai, out) => {
            const left = `${pads(String(n), 2)} ${pads(rule, 4)} ${pads(st, 8)} ${pads(res, 8)} ${pads(ela, 6)} ${pads(cap, 8)} ${pads(ai, 3)}`;
            return `${grey(left)} ${out}`;
        };
        const hdr = col("#", "Rule", "Started", "Resolved", "Elapsed", "Cap", "AI?", grey("Outcome"));

        // Stats
        const resolvedRows   = tableRows.filter((r) => r.startedAt !== "—" && this._resolved.has(r.num));
        const unresolvedRows = tableRows.filter((r) => !this._resolved.has(r.num));
        const totalResolvedMs = resolvedRows.reduce((s, r) => s + (this._resolved.get(r.num) || {}).elapsedMs, 0);
        const rCount = resolvedRows.length;
        const uCount = unresolvedRows.length;
        const total  = rCount + uCount;
        const tsrPct = total > 0 ? ((rCount / total) * 100).toFixed(1) : null;

        // Build the box rows
        const rows = [];
        const blank = () => rows.push("");
        const line  = (s) => rows.push(fit(s, inner));
        const sep   = () => rows.push(grey("─".repeat(inner)));

        line(bold(`participant ${this._id} · set: ${this._set} · condition: tool`));
        blank();
        sep();
        rows.push(hdr);
        sep();
        for (const r of tableRows) rows.push(col(r.num, r.rule, r.startedAt, r.resolvedAt, r.elapsed, r.cap, r.ai, r.outcome));
        sep();
        blank();
        line(`${green(`Resolved: ${rCount}`)} · ${yellow(`Unresolved: ${uCount}`)}`);
        blank();
        if (rCount > 0) {
            const mttrMs = totalResolvedMs / rCount;
            line(grey(`Total time (resolved only): ${fmtElapsed(totalResolvedMs)}`));
            line(grey(`Issues resolved: ${rCount}`));
            line(bold(`MTTR = ${fmtElapsed(totalResolvedMs)} ÷ ${rCount} issue${rCount === 1 ? "" : "s"} = ${fmtElapsed(mttrMs)}`));
        } else {
            line(grey("Total time (resolved only): —"));
            line(grey("Issues resolved: 0"));
            line(bold("MTTR = —"));
        }
        blank();
        line(grey(`Total issues: ${total}`));
        line(tsrPct !== null
            ? bold(`TSR = ${rCount} ÷ ${total} = ${tsrPct}%`)
            : bold("TSR = —"));
        blank();

        const bLines = boxLines(rows, width);
        const pad = " ".repeat(Math.max(0, Math.floor((columns - width) / 2)));
        process.stdout.write(`\n${bLines.map((l) => `${pad}${l}`).join("\n")}\n\n`);
    }
}

function fmtTime(iso) {
    const d = new Date(iso);
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

function fmtElapsed(ms) {
    const s = Math.round(ms / 1000);
    const m = Math.floor(s / 60);
    return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

/** Pad a plain string to width w (no ANSI — used for the grey column layout). */
function pads(s, w) {
    const plain = String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    return plain.length >= w ? plain : plain + " ".repeat(w - plain.length);
}

module.exports = { MttrSession };
