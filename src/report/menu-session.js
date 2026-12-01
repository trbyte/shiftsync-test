"use strict";
/**
 * report/menu-session.js — keeps each finding's menu number and AI answer for the whole session while the developer
 * edits and the project is re-checked. Pure functions (no files, no screen), so they are tested directly.
 *
 * Menu entry: { num, finding, ai, state, codeChanged, notRechecked, isNew, firstSeen, goneAt }
 *   num           kept while the finding is reported (it never moves); once it is gone, a new finding may take it
 *   state         "active" (reported by the last check) | "gone" (not reported, seen at goneAt) | "held" (from a
 *                 layer that could not be parsed: absent from the list, number kept, comes back when layer recovers)
 *   ai            the stored AI answer
 *   codeChanged   the finding's file (or its Express handler's) changed after the AI answered: selecting asks again
 *   notRechecked  its file could not be parsed this time, so it is kept as it was
 *   isNew         first reported by the latest re-check
 *   firstSeen, goneAt   ISO times: when it was first reported, and when it stopped being reported (while gone)
 *   skipped       when it left, its file had gained a skip note (not statically resolvable), so it may be skipped,
 *                 not gone
 * A finding the last check does not report becomes "gone" (its old number is kept on the record, with the time it
 * left); reported again, it gets that number back if still free. The tool never claims it was fixed: it only knows
 * the last check does not report it.
 */

/**
 * What identifies a finding across re-checks. Not the line: an edit above it moves it. The message is included
 * (it tells "INSERT omits a column" from "explicit NULL" on the same column) with any ":<line>" removed, because
 * some messages name the handler's line.
 */
const KEY_FIELDS = ["rule", "sourceFile", "table", "column", "method", "path", "field", "kind", "value"];

function findingKey(f) {
    const parts = KEY_FIELDS.map((k) => (f[k] === undefined || f[k] === null ? "" : String(f[k])));
    parts.push(String(f.message || "").replace(/:\d+/g, ""));
    return parts.join("|");
}

/** First entries, numbered 1..n in the order given (the caller passes the menu order). */
function createEntries(findings, now = new Date().toISOString()) {
    return findings.map((finding, i) => ({
        num: i + 1,
        finding,
        ai: finding.ai || null,
        state: "active",
        codeChanged: false,
        notRechecked: false,
        isNew: false,
        firstSeen: now,
        goneAt: null,
        skipped: false,
    }));
}

/** Skip notes: something the checker could not resolve statically and therefore did not check (D3). */
const SKIP_NOTE_KINDS = [
    "unverifiable-call",
    "unverifiable-query",
    "unresolved-request-body",
    "unresolved-body-contract",
    "unresolved-response-use",
    "unresolved-response-shape",
];

/** Files with more skip notes now than in the previous check: a finding there may have become skipped, not gone. */
function newSkipFiles(notes = [], previousNotes = []) {
    const count = (list) => {
        const m = new Map();
        for (const n of list) {
            if (SKIP_NOTE_KINDS.includes(n.kind) && n.sourceFile) m.set(n.sourceFile, (m.get(n.sourceFile) || 0) + 1);
        }
        return m;
    };
    const before = count(previousNotes);
    return new Set([...count(notes)].filter(([file, c]) => c > (before.get(file) || 0)).map(([file]) => file));
}

/** The entries the last check reports, in menu order: errors first, then warnings, each by number. */
function activeInMenuOrder(entries) {
    const active = entries.filter((e) => e.state === "active").sort((a, b) => a.num - b.num);
    const isWarning = (e) => e.finding.severity === "warning";
    return [...active.filter((e) => !isWarning(e)), ...active.filter(isWarning)];
}

/** Files added, removed or saved between two snapshots ({ file: modified time }). */
function changedFiles(before, after) {
    if (!before || !after) return [];
    const names = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...names].filter((name) => before[name] !== after[name]).sort();
}

const FILE_PARSE_KINDS = ["unparseable-js", "unparseable-route-file", "unparseable-react-file"];
const NO_PROBLEMS = { files: new Set(), schema: false, problems: [] };

/**
 * Inputs whose results cannot be trusted after a re-check:
 *   a JS/JSX file that could not be parsed (its findings would all vanish),
 *   a file with a query that could not be parsed now but could before (a query that never parsed has nothing to lose),
 *   the schema (unparseable-ddl): then every DR/XR finding is affected, whatever file it is in.
 */
function incompleteInputs(notes = [], previousNotes = []) {
    const sqlBefore = new Set(previousNotes.filter((n) => n.kind === "unparseable-sql").map((n) => n.sourceFile));
    const files = new Set();
    const problems = [];
    let schema = false;
    const add = (note, scope) => {
        if (!problems.some((p) => p.file === note.sourceFile)) {
            problems.push({ file: note.sourceFile, detail: note.detail || note.kind, scope });
        }
    };
    for (const n of notes) {
        if (FILE_PARSE_KINDS.includes(n.kind) && n.sourceFile) {
            files.add(n.sourceFile);
            add(n, "file");
        } else if (n.kind === "unparseable-sql" && n.sourceFile && !sqlBefore.has(n.sourceFile)) {
            files.add(n.sourceFile);
            add(n, "file");
        } else if (n.kind === "unparseable-ddl") {
            schema = true;
            add(n, "schema");
        }
    }
    return { files, schema, problems };
}

/**
 * Scan result.notes for the four parse-failure kinds and produce { file, layer, reason } per broken layer entry.
 * Server: unparseable-js and unparseable-route-file both fire for the same file — deduplicated by sourceFile.
 * Schema: sourceFile may be a comma-joined display path covering several .sql files — kept as one entry.
 */
function deriveParseFailures(notes = []) {
    const seen = new Set();
    const result = [];
    for (const n of notes) {
        if (!n.sourceFile) continue;
        let layer = null;
        if (n.kind === "unparseable-react-file") layer = "client";
        else if (n.kind === "unparseable-js" || n.kind === "unparseable-route-file") layer = "server";
        else if (n.kind === "unparseable-ddl") layer = "schema";
        if (!layer) continue;
        const key = `${layer}:${n.sourceFile}`;
        if (!seen.has(key)) {
            seen.add(key);
            result.push({ file: n.sourceFile, layer, reason: "parse error" });
        }
    }
    return result;
}

/** The finding's file or its Express handler's file is among `set`. */
function inFiles(finding, set) {
    return set.has(finding.sourceFile) || Boolean(finding.handlerFile && set.has(finding.handlerFile));
}

/** A finding that cannot be judged this time: its file (or the schema, for DR/XR) could not be parsed. */
function cannotRecheck(finding, incomplete) {
    return inFiles(finding, incomplete.files) || (incomplete.schema && /^(DR|XR)-/.test(finding.rule));
}

/** A finding whose layer reported a parse failure: held (absent from the list) until the layer recovers. */
function isHeld(finding, held) {
    return inFiles(finding, held.files) || (held.schema && /^(DR|XR)-/.test(finding.rule));
}

/**
 * Match the latest findings (in menu order) to the session's entries:
 *   same key (not the line)       same entry and number; AI answer kept; line updated; "code changed" if its file changed
 *   several with one key          paired in line order
 *   reported again after "gone"   its old number back if no reported finding uses it, else the lowest free number
 *                                 (with its answer, marked "code changed")
 *   new                           the lowest number no reported finding uses (gaps are filled), marked isNew
 *   not reported any more         "gone" with goneAt, number kept; unless it cannot be re-checked (kept, notRechecked)
 * A number is only ever used by one reported finding at a time. A gone entry keeps its old number for the record,
 * so the same number can appear on a gone entry and on a reported one: reports show it with the time it left.
 * Returns { entries (reported by number, then gone by the time they left), dropped, added, returned } (lists of
 * numbers). The input is not changed.
 */
function reconcile(
    entries,
    findings,
    {
        changed = [],
        incomplete = NO_PROBLEMS,
        skippedFiles = new Set(),
        held = NO_PROBLEMS,
        now = new Date().toISOString(),
    } = {},
) {
    const changedSet = new Set(changed);
    const lineOf = (f) => f.line || 0;

    // Held-layer recovery: upgrade held entries whose layer is now clear to "active" so they can be re-matched.
    const wasHeld = new Set();
    const liveEntries = entries.map((e) => {
        if (e.state === "held" && !isHeld(e.finding, held)) {
            wasHeld.add(e.num);
            return { ...e, state: "active" };
        }
        return e;
    });

    // Findings from held layers are invisible this check (don't appear as new, don't restore gone entries).
    const liveFindings = findings.filter((f) => !isHeld(f, held));

    // Per key: entries still reported first (line order), then gone ones (number order).
    const waiting = new Map();
    for (const e of liveEntries) {
        const key = findingKey(e.finding);
        if (!waiting.has(key)) waiting.set(key, []);
        waiting.get(key).push(e);
    }
    const byState = (a, b) => {
        if (a.state !== b.state) return a.state === "active" ? -1 : 1;
        return a.state === "active" ? lineOf(a.finding) - lineOf(b.finding) : a.num - b.num;
    };
    for (const list of waiting.values()) list.sort(byState);

    const current = new Map(); // key -> latest findings
    for (const f of liveFindings) {
        const key = findingKey(f);
        if (!current.has(key)) current.set(key, []);
        current.get(key).push(f);
    }
    const pairedWith = new Map(); // latest finding -> earlier entry
    for (const [key, list] of current) {
        const earlier = waiting.get(key) || [];
        for (const f of [...list].sort((a, b) => lineOf(a) - lineOf(b))) {
            const entry = earlier.shift();
            if (entry) pairedWith.set(f, entry);
        }
    }

    const next = [];
    const dropped = [];
    const added = [];
    const returned = [];
    const recovered = []; // held → active (layer recovered, finding still there)
    const nowHeld = []; // active → held (layer just failed)
    const goneNow = []; // entries that stopped being reported in this check (for the log)
    // 1. Entries without a match: they leave (their number is freed), or stay when they cannot be re-checked.
    const taken = new Set(); // numbers used by findings that are reported after this check
    for (const list of waiting.values()) {
        for (const e of list) {
            if (e.state === "gone") next.push({ ...e });
            else if (e.state === "held") {
                // Still held (the upgrade step would have set state to "active" if recovered): stay hidden.
                next.push({ ...e, isNew: false });
                taken.add(e.num);
            } else if (isHeld(e.finding, held)) {
                // Active entry whose layer just failed: hold it (not gone, not notRechecked).
                nowHeld.push(e.num);
                next.push({ ...e, state: "held", isNew: false, notRechecked: false });
                taken.add(e.num);
            } else if (cannotRecheck(e.finding, incomplete)) {
                next.push({ ...e, notRechecked: true, isNew: false });
                taken.add(e.num);
            } else {
                dropped.push(e.num);
                const gone = {
                    ...e,
                    state: "gone",
                    goneAt: now,
                    skipped: inFiles(e.finding, skippedFiles),
                    codeChanged: false,
                    notRechecked: false,
                    isNew: false,
                };
                next.push(gone);
                goneNow.push(gone);
            }
        }
    }
    // 2. Findings still reported keep their numbers.
    for (const f of liveFindings) {
        const e = pairedWith.get(f);
        if (e && e.state === "active") {
            const codeChanged = e.codeChanged || Boolean(e.ai && inFiles(f, changedSet));
            next.push({ ...e, finding: f, codeChanged, notRechecked: false, isNew: false });
            taken.add(e.num);
            if (wasHeld.has(e.num)) recovered.push(e.num);
        }
    }
    const lowestFree = () => {
        let n = 1;
        while (taken.has(n)) n++;
        taken.add(n);
        return n;
    };
    const claim = (n) => {
        taken.add(n);
        return n;
    };
    // 3. Findings reported again: their old number if free, else the lowest free one (the gone record is replaced).
    for (const f of liveFindings) {
        const e = pairedWith.get(f);
        if (!e || e.state !== "gone") continue;
        const num = taken.has(e.num) ? lowestFree() : claim(e.num);
        returned.push(num);
        next.push({
            ...e,
            num,
            finding: f,
            state: "active",
            codeChanged: Boolean(e.ai),
            notRechecked: false,
            isNew: false,
            goneAt: null,
            skipped: false,
        });
    }
    // 4. New findings: the lowest free number, in the order given.
    for (const f of liveFindings) {
        if (pairedWith.has(f)) continue;
        const num = lowestFree();
        added.push(num);
        next.push({
            num,
            finding: f,
            ai: null,
            state: "active",
            codeChanged: false,
            notRechecked: false,
            isNew: true,
            firstSeen: now,
            goneAt: null,
            skipped: false,
        });
    }
    // Active first (by number), then held (by number), then gone (by the time they left).
    const order = (a, b) => {
        if (a.state === b.state) {
            if (a.state === "active") return a.num - b.num;
            if (a.state === "gone") return String(a.goneAt).localeCompare(String(b.goneAt));
            return a.num - b.num; // held: by number
        }
        if (a.state === "active") return -1;
        if (b.state === "active") return 1;
        if (a.state === "held") return -1;
        return 1;
    };
    return { entries: next.sort(order), dropped, added, returned, recovered, nowHeld, goneNow };
}

/** The entry a typed number means: the reported finding with that number, else the gone one that had it last. */
function findByNumber(entries, num) {
    const active = entries.find((e) => e.state === "active" && e.num === num);
    if (active) return active;
    const gone = entries.filter((e) => e.state === "gone" && e.num === num);
    return gone.sort((a, b) => String(b.goneAt).localeCompare(String(a.goneAt)))[0] || null;
}

module.exports = {
    findingKey,
    createEntries,
    activeInMenuOrder,
    changedFiles,
    incompleteInputs,
    newSkipFiles,
    reconcile,
    findByNumber,
    isHeld,
    deriveParseFailures,
};
