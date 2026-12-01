"use strict";
/**
 * src/ui/banner.js — fancy-mode screens (see spinner.js isFancy): the opening banner, the "Found N issues" line,
 * the session summary on quit, and the Ctrl+C message. Callers use these only in fancy mode; plain mode prints the
 * old lines byte for byte. Display only: nothing here changes what is checked, sent to the model, logged or returned.
 *
 * Animations are short (banner about 1 s, summary about 1.4 s); any key skips to the final frame. The cursor is
 * hidden while they run and always shown again (on finish, on skip, on exit and on Ctrl+C).
 */
const { grey, cyan, red, green, yellow, bold, formatNumberRanges, wrapText } = require("../report/terminal");
const L = require("./logo");

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const RESET = "\x1b[0m";

/** Width of a string on screen (escape codes do not count). */
const visibleLength = (s) => [...String(s).replace(ANSI, "")].length;
/** Box width: the terminal width minus 2, between 60 and 80 columns. */
const boxWidth = (columns) => Math.min(80, Math.max(20, (columns || 80) - 2));
const padEnd = (s, w) => `${s}${" ".repeat(Math.max(0, w - visibleLength(s)))}`;

/** Plain text cut to `max` characters with "…". */
function cutText(s, max) {
    const chars = [...String(s)];
    return chars.length <= max ? String(s) : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

/** A path cut from the left with "…" so the file name stays: "…\routes\users.js". */
function shortenPath(p, max) {
    const s = String(p);
    if ([...s].length <= max) return s;
    const base = s.split(/[\\/]/).pop();
    if ([...base].length + 1 >= max) return cutText(base, max);
    let tail = s.slice(s.length - (max - 1));
    const sep = tail.search(/[\\/]/);
    if (sep > 0) tail = tail.slice(sep);
    return `…${tail}`;
}

/** Spaces that center something `width` columns wide in `columns` (none when it does not fit). */
const centerPad = (width, columns) => " ".repeat(Math.max(0, Math.floor(((columns || 80) - width) / 2)));

/**
 * A full-width section divider (fancy mode): "═════ Title ═════", at most 100 columns, centered in the terminal.
 * Without a title it is a plain closing rule.
 */
function divider(columns, title = "") {
    const cols = columns || 80;
    const w = Math.max(10, Math.min(cols - 2, 100));
    const pad = centerPad(w, cols);
    if (!title) return `${pad}${grey("═".repeat(w))}`;
    // a titled divider is a section header: "═══ ◆ Title ◆ ═══", the title in bold cyan so it stands out
    const room = Math.max(1, w - 10);
    const text = [...title].length > room ? cutText(title, room) : title;
    const plain = ` ◆ ${text} ◆ `;
    const left = Math.floor((w - plain.length) / 2);
    const shown = ` ${cyan("◆")} ${bold(cyan(text))} ${cyan("◆")} `;
    return `${pad}${grey("═".repeat(left))}${shown}${grey("═".repeat(w - plain.length - left))}`;
}

/** Text with every "--flag" painted bold cyan, the rest in `paint` (so a flag stands out inside a grey sentence). */
function paintFlags(text, paint) {
    return text
        .split(/(--[a-z][\w-]*|(?<=[Tt]ype )v\b)/)
        .map((part, i) => (!part ? "" : i % 2 ? bold(cyan(part)) : paint(part)))
        .join("");
}

/**
 * The notices (skipped constructs, unchecked contracts, unparsable input) as one framed section, wrapped to the
 * terminal width so it never runs off the edge:
 *   ╭─ Notes · 2 ───────────────────────────────╮
 *   │ ◇ Skipped 2 constructs I couldn't validate │
 *   │   … Run --verbose for the list.            │
 *   ╰────────────────────────────────────────────╯
 * items: collectNotices() from terminal.js ({ tone: "warn" | "info", text }). Returns "" when there are none.
 */
function noticePanel(items, columns, { title = "Notes" } = {}) {
    if (!items || !items.length) return "";
    const total = Math.min(100, Math.max(14, (columns || 80) - 2));
    const inner = total - 2;
    const room = inner - 2;
    const rows = [];
    for (const item of items) {
        const sub = /^\s{4,}/.test(item.text);
        const plain = item.text.trim();
        const paint = item.tone === "warn" ? yellow : grey;
        const text = sub || item.tone === "warn" ? plain : `◇ ${plain}`;
        const prefix = sub ? "  " : "";
        const hang = `${prefix}  `;
        const wrapped = wrapText(text, Math.max(8, room - hang.length));
        wrapped.forEach((line, i) => {
            const shown = `${i ? hang : prefix}${line}`;
            rows.push(`${grey("│")} ${padEnd(paintFlags(shown, paint), room)} ${grey("│")}`);
        });
    }
    const label = `${title} · ${items.filter((x) => !/^\s{4,}/.test(x.text)).length}`;
    const top = `${grey("╭─ ")}${bold(label)}${grey(` ${"─".repeat(Math.max(0, inner - 3 - [...label].length))}╮`)}`;
    const bottom = grey(`╰${"─".repeat(inner)}╯`);
    return [top, ...rows, bottom].map((l) => ` ${l}`).join("\n");
}

/** Streams whose cursor is hidden by an animation, so it can always be shown again. */
const hidden = new Set();
/** Hide the cursor (the welcome menu, the animations); restoreCursors() shows it again on exit or Ctrl+C. */
function hideCursor(stream) {
    hidden.add(stream);
    stream.write("\x1b[?25l");
}
function showCursor(stream) {
    if (!hidden.has(stream)) return;
    hidden.delete(stream);
    stream.write("\x1b[?25h");
}
/** Show every hidden cursor again (exit, Ctrl+C). */
function restoreCursors() {
    for (const s of [...hidden]) showCursor(s);
}
process.on("exit", restoreCursors);

/**
 * Runs one animation: hides the cursor, makes pauses skippable by any key (raw mode, only when stdin is a terminal,
 * so piped input is never eaten), and always restores everything in end(). Ctrl+C in raw mode arrives as a key: it
 * calls onCancel (the caller prints the cancel message and exits), and nothing more is drawn.
 */
function createAnimator(stream, { stdin = process.stdin, sleep = null, onCancel = null } = {}) {
    let skipped = false;
    let cancelled = false;
    let wake = null;
    let raw = false;
    const listening = Boolean(stdin && stdin.isTTY);
    const onKey = (buf) => {
        if (String(buf).includes("\u0003")) {
            cancelled = true;
            skipped = true;
            end();
            if (onCancel) onCancel();
            return;
        }
        skipped = true;
        if (wake) wake();
    };
    const realSleep = (ms) =>
        new Promise((resolve) => {
            const t = setTimeout(resolve, ms);
            wake = () => {
                clearTimeout(t);
                resolve();
            };
        });
    function end() {
        if (listening) {
            stdin.removeListener("data", onKey);
            // pause BEFORE leaving raw mode: on Windows, leaving raw mode while stdin is still read restarts the read
            // in line mode, and that read then holds the keyboard until Enter (the next prompt "needs Enter first")
            stdin.pause();
            if (raw) stdin.setRawMode(false);
            raw = false;
        }
        showCursor(stream);
    }
    return {
        begin() {
            hideCursor(stream);
            if (listening) {
                if (typeof stdin.setRawMode === "function") {
                    stdin.setRawMode(true);
                    raw = true;
                }
                stdin.on("data", onKey);
                stdin.resume();
            }
        },
        async pause(ms) {
            if (!skipped) await (sleep || realSleep)(ms);
        },
        skip() {
            skipped = true;
            if (wake) wake();
        },
        get skipped() {
            return skipped;
        },
        get cancelled() {
            return cancelled;
        },
        end,
    };
}

/**
 * "● React 1 ━━━━ ● Express 3 ━━━━ ● PostgreSQL 1", the first `lit` layers lit in the gradient color of their
 * position, the rest grey (○ and ┄). parts: [{ name, text }] with text already colored by the caller.
 */
function layerLine(parts, lit, depth, link = 4) {
    return parts
        .map((p, i) => {
            const on = i < lit;
            const dot = on ? `${L.colorCode(L.gradientAt(i / (parts.length - 1)), depth)}●${RESET}` : grey("○");
            const name = on ? `${p.name} ${p.text}` : grey(`${p.name} ${String(p.text).replace(ANSI, "")}`);
            const linkColor = L.colorCode(L.gradientAt((i + 0.5) / (parts.length - 1)), depth);
            const next =
                i === parts.length - 1
                    ? ""
                    : i + 1 < lit
                      ? ` ${linkColor}${"━".repeat(link)}${RESET} `
                      : ` ${grey("┄".repeat(link))} `;
            return `${dot} ${name}${next}`;
        })
        .join("");
}

/** Draw a line in place over `steps` (0..n lit), one step per pause. */
async function lightUp(stream, a, render, steps, ms) {
    stream.write(render(0));
    for (let k = 1; k <= steps; k++) {
        await a.pause(ms);
        if (a.cancelled) return;
        stream.write(`\r${render(k)}\x1b[K`);
    }
    stream.write("\n");
}

/**
 * The opening banner. info: { projectPath, aiLine, promptId, version, counts: { client, server, schema } }.
 * opts: { stdin, sleep, onCancel, env, depth, center }. Resolves when it is drawn (or skipped); about 1 s.
 * center: the welcome screen — everything centered in the terminal width, with "Welcome to the PERN Stack API
 * Validator" as the title. Without it, the banner is drawn as before (left-aligned).
 */
async function animateBanner(stream, info, opts = {}) {
    const depth = opts.depth || L.colorDepth(opts.env || process.env);
    const columns = stream.columns || 80;
    const width = boxWidth(columns);
    const center = Boolean(opts.center);
    const lead = (w) => (center ? centerPad(w, columns) : " "); // left margin of a line `w` columns wide
    const a = createAnimator(stream, opts);
    a.begin();
    try {
        stream.write("\n");
        if (center) stream.write(`${divider(columns, "Welcome")}\n\n`); // a blank line, so the logo is not crowded
        if (columns >= L.LOGO_MIN_COLUMNS) {
            const rows = L.logoRows();
            const w = [...rows[0]].length;
            const pad = lead(w);
            for (const row of rows) {
                stream.write(`${pad}${L.paintLogoRow(row, { depth, width: w })}\n`);
                await a.pause(50);
                if (a.cancelled) return;
            }
            // One shine pass: a 4-column band, 4 columns per ~16 ms step, redrawn in place.
            if (!a.skipped) {
                for (let x = -4; x <= w && !a.skipped; x += 4) {
                    stream.write(`\x1b[${rows.length}A`);
                    for (const row of rows) {
                        stream.write(`\r${pad}${L.paintLogoRow(row, { depth, width: w, shine: [x, x + 4] })}\x1b[K\n`);
                    }
                    await a.pause(16);
                }
                if (a.cancelled) return;
                stream.write(`\x1b[${rows.length}A`);
                for (const row of rows) stream.write(`\r${pad}${L.paintLogoRow(row, { depth, width: w })}\x1b[K\n`);
            }
        } else {
            stream.write(`${lead(visibleLength(L.MARK))}${L.gradientText(L.MARK, depth)}\n`);
        }
        const subtitle = grey(`v${info.version} · cross-layer static analysis`);
        if (center) {
            return await welcomeBox(stream, a, info, { columns, width, depth, subtitle });
        }
        stream.write(` ${bold("PERN Stack API Validator")}  ${subtitle}\n`);
        const label = (s) => grey(padEnd(s, 9));
        const rowsInfo = [
            `${label("Project")}${shortenPath(info.projectPath, width - 12)}`,
            `${label("AI")}${cutText(info.aiLine, width - 12)}`,
            `${label("Prompt")}${info.promptId}`,
        ];
        for (const r of rowsInfo) {
            await a.pause(60);
            if (a.cancelled) return;
            stream.write(`   ${r}\n`);
        }
        const parts = layerParts(info.counts);
        stream.write("   ");
        await lightUp(stream, a, (k) => `${k ? "   " : ""}${layerLine(parts, k, depth)}`, parts.length, 80);
    } finally {
        a.end();
    }
}

/** The three layers with their file counts, for the layer line. */
function layerParts(counts) {
    const c = counts || {};
    return [
        { name: "React", text: String(c.client ?? 0) },
        { name: "Express", text: String(c.server ?? 0) },
        { name: "PostgreSQL", text: String(c.schema ?? 0) },
    ];
}

/**
 * The welcome screen's text in a centered rounded box, under the logo: the title, the version, the Project / AI /
 * Prompt rows (one left-aligned block, so the labels stay in a column), the layer line lighting up, and what the check
 * found (info.foundLine). Drawn row by row with the banner's animator (any key skips, Ctrl+C cancels).
 */
async function welcomeBox(stream, a, info, { columns, width, depth }) {
    const fit = (s, max) => (visibleLength(s) <= max ? s : cutText(String(s).replace(ANSI, ""), max));
    const parts = layerParts(info.counts);
    const found = info.foundLine || "";
    const titleFull = "Welcome to the PERN Stack API Validator";
    const titleShort = "PERN Stack API Validator";
    const subFull = `v${info.version} · cross-layer static analysis`;
    const subShort = `v${info.version}`;
    const compact = parts.map((p) => ({ ...p, name: p.name === "PostgreSQL" ? "PG" : p.name })); // very narrow
    const layerWidth = (link, list = parts) => visibleLength(layerLine(list, list.length, depth, link));

    // Size the box to the widest content, then fit the content to the box (so any terminal width works).
    const maxInner = Math.max(10, columns - 4);
    const widest = Math.max(titleFull.length, subFull.length, layerWidth(4), visibleLength(found), 34);
    const inner = Math.min(Math.max(widest + 6, 50), maxInner);
    const room = inner - 4; // what a row may use between the borders (2 spaces of margin each side)
    const title = bold(fit(titleFull.length <= room ? titleFull : titleShort, room));
    const subtitle = grey(fit(subFull.length <= room ? subFull : subShort, room));
    const link = [4, 2, 1, 0].find((l) => layerWidth(l) <= room);
    const layers = link === undefined ? compact : parts; // too narrow even without links: "PG" for PostgreSQL
    const labelW = 9;
    const valueRoom = Math.max(6, room - labelW);
    const label = (s) => grey(padEnd(s, labelW));
    const rowsInfo = [
        `${label("Project")}${shortenPath(info.projectPath, valueRoom)}`,
        `${label("AI")}${cutText(info.aiLine, valueRoom)}`,
        `${label("Prompt")}${cutText(String(info.promptId), valueRoom)}`,
    ];
    const blockWidth = Math.max(...rowsInfo.map(visibleLength));
    const pad = centerPad(inner + 2, columns);
    const edge = (s) => grey(s);
    // one box row: `content` centered in the box, or starting at column `left`
    const boxRow = (content, left = null) => {
        const c = fit(content, room);
        const w = visibleLength(c);
        const l = left === null ? Math.max(0, Math.floor((inner - w) / 2)) : left;
        return `${pad}${edge("│")}${" ".repeat(l)}${c}${" ".repeat(Math.max(0, inner - l - w))}${edge("│")}`;
    };
    const blockLeft = Math.max(0, Math.floor((inner - blockWidth) / 2));
    const put = async (line, ms = 40) => {
        await a.pause(ms);
        if (a.cancelled) return false;
        stream.write(`${line}\n`);
        return true;
    };
    const rule = (l, r) => `${pad}${edge(`${l}${"─".repeat(inner)}${r}`)}`;
    const lines = [
        `\n${rule("╭", "╮")}`,
        boxRow(""),
        boxRow(title),
        boxRow(subtitle),
        boxRow(""),
        rule("├", "┤"),
        boxRow(""),
        ...rowsInfo.map((r) => boxRow(r, blockLeft)),
        boxRow(""),
    ];
    for (const line of lines) if (!(await put(line))) return;
    await lightUp(stream, a, (k) => boxRow(layerLine(layers, k, depth, link ?? 0)), layers.length, 80);
    if (a.cancelled) return;
    const tail = found ? [rule("├", "┤"), boxRow(""), boxRow(found)] : [];
    for (const line of [...tail, boxRow(""), rule("╰", "╯")]) {
        if (!(await put(line, 30))) return;
    }
    await put("", 30);
    await put(`${divider(columns, "Start")}\n`, 30); // spaced above and below: it is where the choice begins
    // blank row + bottom border + blank + divider + blank-after-divider = 5 lines after the found row
    return found ? { buildFoundRow: (text) => boxRow(text), linesAfterFound: 5 } : null;
}

/**
 * An open outline around a prompt (fancy mode): a titled top border and a hint row; the person types on the closing
 * corner, so readline can redraw the input line without breaking a border.
 *   ╭─ Choose an issue ──────────────────────────╮
 *   │ 1-11 AI explanation · all · Enter list · q quit │
 *   ╰─❯ _
 * Returns { lines, prompt }: the lines to print before the question, and the question text itself.
 */
function promptFrame(titleText, hint, columns) {
    // hint: a string, or [[command, description], …]: the commands are painted bold cyan so they stand out
    const pairs = Array.isArray(hint) ? hint : [[null, hint]];
    const piece = ([c, d]) => (c ? `${c}: ${d}` : d);
    const paintPiece = ([c, d]) => (c ? `${bold(cyan(c))}${grey(`: ${d}`)}` : grey(d));
    const joined = (list) => list.map(piece).join(" · ");
    const title = cutText(titleText, Math.max(4, Math.min(boxWidth(columns), (columns || 80) - 1) - 8));
    const cap = Math.max(14, Math.min(boxWidth(columns), (columns || 80) - 1));
    const total = Math.min(cap, Math.max(30, visibleLength(joined(pairs)) + 4, [...title].length + 8));
    const inner = total - 2;
    const room = inner - 2;
    // pack the commands into as many rows as the width needs, so a narrow terminal wraps instead of cutting
    const rows = [];
    let cur = [];
    for (const p of pairs) {
        if (cur.length && visibleLength(joined([...cur, p])) > room) {
            rows.push(cur);
            cur = [p];
        } else cur = [...cur, p];
    }
    if (cur.length) rows.push(cur);
    const bodies = rows.map((list) => {
        const text = joined(list);
        const shown = visibleLength(text) <= room ? list.map(paintPiece).join(grey(" · ")) : cutText(text, room);
        return `${grey("│")} ${padEnd(shown, room)} ${grey("│")}`;
    });
    const top = `${grey("╭─ ")}${bold(title)}${grey(` ${"─".repeat(Math.max(0, inner - 3 - [...title].length))}╮`)}`;
    return { lines: [top, ...bodies], prompt: `${grey("╰─")}${bold(cyan("❯"))} ` };
}

/** The goodbye when the person leaves from the welcome screen: nothing was reviewed, so no summary, just the mark. */
async function animateGoodbye(stream, opts = {}) {
    const depth = opts.depth || L.colorDepth(opts.env || process.env);
    const columns = stream.columns || 80;
    const a = createAnimator(stream, opts);
    a.begin();
    try {
        const pad = centerPad(visibleLength(L.MARK), columns);
        stream.write("\n");
        const letters = [...L.MARK].length;
        for (let k = 1; k <= letters; k++) {
            stream.write(`\r${pad}${L.gradientText(L.MARK, depth, k)}\x1b[K`);
            await a.pause(30);
            if (a.cancelled) return;
        }
        const bye = grey("See you at the next check.");
        stream.write(`\n${centerPad(visibleLength(bye), columns)}${bye}\n\n${divider(columns)}\n`);
    } finally {
        a.end();
    }
}

/**
 * The welcome screen's result line: "● 10 errors  ● 1 warning found" or "✓ No issues found"; centered in `columns`
 * when given (the welcome box centers it itself).
 */
function formatWelcomeFound(findings, columns = null) {
    const place = (text) => (columns ? `${centerPad(visibleLength(text), columns)}${text}` : text);
    if (!findings.length) return place(green("✓ No issues found"));
    const errors = findings.filter((f) => f.severity !== "warning").length;
    const warnings = findings.length - errors;
    const s = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
    return place(`${red("●")} ${s(errors, "error")}  ${yellow("●")} ${s(warnings, "warning")} found`);
}

/** "Found 11 issues  ● 10 errors  ● 1 warning" and the grey tip line (wrapped to `columns` when given). */
function formatFoundLine(findings, columns = null) {
    const errors = findings.filter((f) => f.severity !== "warning").length;
    const warnings = findings.length - errors;
    const s = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
    const counts = `${red("●")} ${s(errors, "error")}  ${yellow("●")} ${s(warnings, "warning")}`;
    const tip = "Pick a number for an AI explanation · Enter refreshes · q quits";
    const tipLines = columns ? wrapText(tip, Math.max(20, columns - 2)) : [tip];
    return `\n${bold(`Found ${s(findings.length, "issue")}`)}  ${counts}\n${tipLines.map((l) => grey(l)).join("\n")}`;
}

/** "4 m 12 s" (or "12 s"). */
function formatElapsed(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s} s`;
    return `${Math.floor(s / 60)} m ${String(s % 60).padStart(2, "0")} s`;
}

const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const median = (xs) => {
    const v = xs.filter((x) => typeof x === "number").sort((p, q) => p - q);
    if (!v.length) return null;
    const m = Math.floor(v.length / 2);
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const isAnswer = (e) => Boolean(e.ai && e.ai.provider && e.ai.provider !== "none");

/** A finding's message for one line: ":<line>" removed, so the line number is not repeated. */
const shortMessage = (f) => String(f.message || "").replace(/:\d+/g, "");

/** One detail line inside the box: "  ● [1] CR-1  <message…>        <file>" (right part kept whole). */
function detailLine(marker, entry, right, inner) {
    const left = `  ${marker} [${entry.num}] ${entry.finding.rule}  `;
    const rightWidth = Math.min(visibleLength(right), Math.floor(inner / 2));
    const r = visibleLength(right) > rightWidth ? shortenPath(right, rightWidth) : right;
    const room = inner - visibleLength(left) - visibleLength(r) - 1;
    const msg = cutText(shortMessage(entry.finding), Math.max(1, room));
    return `${left}${padEnd(msg, room)} ${r}`;
}

/**
 * The summary rows (plain strings, colors included) and the layer statuses, without drawing anything: used by
 * animateSummary and by the tests. data: { active, gone, startedAt, now, exitCode, logFile, layerOf, width }.
 *   active   still-reported entries in menu order; gone: entries no longer reported
 *   layerOf  finding -> "client" | "server" | null (from the files resolveTargets lists)
 */
function summaryModel(data) {
    const width = data.width || 80;
    const inner = width - 4;
    const active = data.active || [];
    const gone = [...(data.gone || [])].sort((p, q) => String(p.goneAt).localeCompare(String(q.goneAt)));
    const all = [...active, ...gone];
    const rows = [];
    const row = (lbl, value) => rows.push(`${padEnd(lbl, 16)}${value}`);
    row("Time", formatElapsed((data.now || Date.now()) - data.startedAt));

    const answers = all.filter(isAnswer);
    if (answers.length && !data.noAi) {
        const local = answers.filter((e) => e.ai.provider === "ollama").length;
        const med = median(answers.map((e) => e.ai.meta && e.ai.meta.ms));
        const medText = med === null ? "" : ` · median ${(med / 1000).toFixed(1)} s`;
        row("AI answers", `${answers.length} (local ${local}, cloud ${answers.length - local})${medText}`);
    }

    const errors = active.filter((e) => e.finding.severity !== "warning").length;
    const warnings = active.length - errors;
    const stillText = `${red(plural(errors, "error"))} · ${yellow(plural(warnings, "warning"))}`;
    row("Still reported", active.length ? stillText : "0");
    for (const e of active.slice(0, 5)) {
        const dot = e.finding.severity === "warning" ? yellow("●") : red("●");
        rows.push(detailLine(dot, e, grey(String(e.finding.sourceFile)), inner));
    }
    // noList: the person left from the welcome screen, so no list is on screen to point to
    const seeAbove = data.noList ? "" : " (see the list above)";
    if (active.length > 5) rows.push(grey(`  +${active.length - 5} more${seeAbove}`));
    if (active.length && !data.noAi) {
        // (watch mode passes noAi: it never asks the AI, so the AI rows would only say "none asked")
        const groups = [
            ["AI answered", active.filter(isAnswer)],
            ["no AI answer", active.filter((e) => e.ai && e.ai.provider === "none")],
            ["not asked yet", active.filter((e) => !e.ai)],
        ].filter(([, list]) => list.length);
        let text;
        if (groups.length === 1 && groups[0][0] === "AI answered") text = "AI answered all";
        else if (groups.length === 1 && groups[0][0] === "not asked yet") text = "none asked the AI";
        else text = groups.map(([w, list]) => `${w} ${formatNumberRanges(list.map((e) => e.num))}`).join(" · ");
        rows.push(grey(`  ↳ ${cutText(text, inner - 4)}`));
    }

    row("Not reported", `${gone.length} (the last check no longer finds them)`);
    for (const e of gone.slice(0, 5)) {
        const secs = Math.max(0, Math.round((new Date(e.goneAt).getTime() - data.startedAt) / 1000));
        const after = `after ${Math.floor(secs / 60)} m ${String(secs % 60).padStart(2, "0")} s`;
        rows.push(grey(detailLine("○", e, after, inner)));
    }
    if (gone.length > 5) rows.push(grey(`  +${gone.length - 5} more${seeAbove}`));
    const skipped = gone.filter((e) => e.skipped);
    if (skipped.length) {
        const nums = formatNumberRanges(skipped.map((e) => e.num));
        rows.push(grey(`  ↳ ${nums} now skipped: not statically resolvable`));
    }
    if (data.logFile) row("Log", shortenPath(data.logFile, inner - 16));

    // Where things stand: React from client files, Express from server files, PostgreSQL from the DR rules (they are
    // about the schema, though they point to the server file that holds the query).
    const layerOf = data.layerOf || (() => null);
    const status = (list) => {
        const e = list.filter((x) => x.finding.severity !== "warning").length;
        if (e) return red(plural(e, "error"));
        if (list.length) return yellow(plural(list.length, "warning"));
        return green("clear");
    };
    const layers = [
        { name: "React", text: status(active.filter((e) => layerOf(e.finding) === "client")) },
        { name: "Express", text: status(active.filter((e) => layerOf(e.finding) === "server")) },
        { name: "PostgreSQL", text: status(active.filter((e) => /^DR-/.test(e.finding.rule))) },
    ];
    return { rows, layers, clear: active.length === 0, exitCode: data.exitCode };
}

/** The summary box lines: "╭─ Session summary ─…─╮", "│ row │", "╰─…─╯". */
function boxLines(rows, width) {
    const title = "─ Session summary ";
    const top = `╭${title}${"─".repeat(Math.max(0, width - 2 - title.length))}╮`;
    const body = rows.map((r) => `│ ${padEnd(cutRow(r, width - 4), width - 4)} │`);
    return [top, ...body, `╰${"─".repeat(width - 2)}╯`];
}
/** A row that still does not fit (very narrow box) is cut; colors are dropped only then. */
function cutRow(r, max) {
    return visibleLength(r) <= max ? r : cutText(r.replace(ANSI, ""), max);
}

/**
 * The session summary on quit (fancy mode). data: see summaryModel, plus exitCode. opts: { stdin, sleep, onCancel,
 * env, depth }. About 1.4 s; any key skips to the final frame. Never says "fixed".
 */
async function animateSummary(stream, data, opts = {}) {
    const depth = opts.depth || L.colorDepth(opts.env || process.env);
    const columns = stream.columns || 80;
    const width = boxWidth(columns);
    const model = summaryModel({ ...data, width });
    const lines = boxLines(model.rows, width);
    // opts.center: the exit screen — every line centered, then "See you at the next check." (left-aligned without)
    const lead = (w) => (opts.center ? centerPad(w, columns) : "");
    const centered = (text) => `${lead(visibleLength(text))}${text}`;
    const a = createAnimator(stream, opts);
    a.begin();
    try {
        stream.write("\n");
        const perRow = Math.min(60, Math.floor(600 / lines.length));
        const boxPad = lead(width);
        for (const line of lines) {
            stream.write(`${boxPad}${line}\n`);
            await a.pause(perRow);
            if (a.cancelled) return;
        }
        if (model.clear) {
            stream.write(`${centered(green("✓ The last check reports no issues."))}\n`);
            const reminder = grey("Re-run before you push: the checker only sees what it can resolve statically.");
            stream.write(`${centered(reminder)}\n`);
        }
        stream.write(`${centered(grey("Where things stand"))}\n`);
        const layerPad = lead(visibleLength(layerLine(model.layers, model.layers.length, depth, 3)));
        await lightUp(
            stream,
            a,
            (k) => `${layerPad}${layerLine(model.layers, k, depth, 3)}`,
            model.layers.length,
            100,
        );
        if (a.cancelled) return;
        // Sign-off: the mark letter by letter, then the exit line fading in.
        const done = model.exitCode
            ? `Done. Exit code ${model.exitCode}: errors are still reported.`
            : "Done. Exit code 0.";
        const signPad = lead(visibleLength(`${L.MARK}  ${done}`));
        const letters = [...L.MARK].length;
        for (let k = 1; k <= letters; k++) {
            stream.write(`\r${signPad}${L.gradientText(L.MARK, depth, k)}\x1b[K`);
            await a.pause(25);
            if (a.cancelled) return;
        }
        stream.write(`\r${signPad}${L.gradientText(L.MARK, depth)}  \x1b[2m${done}${RESET}\x1b[K`);
        await a.pause(100);
        stream.write(`\r${signPad}${L.gradientText(L.MARK, depth)}  ${done}\x1b[K\n`);
        if (opts.center) stream.write(`${centered(grey("See you at the next check."))}\n\n${divider(columns)}\n`);
    } finally {
        a.end();
    }
}

/** Ctrl+C in fancy mode: no animation, just what happened. */
function formatCancelled({ logFile } = {}) {
    const log = logFile ? " The AI log keeps what was answered so far." : "";
    return `${red("✗ Cancelled.")}\n${grey(`  Nothing was changed in your project.${log}`)}`;
}

module.exports = {
    animateBanner,
    animateSummary,
    formatFoundLine,
    formatWelcomeFound,
    divider,
    wrapText,
    noticePanel,
    promptFrame,
    animateGoodbye,
    formatCancelled,
    summaryModel,
    boxLines,
    layerLine,
    shortenPath,
    cutText,
    visibleLength,
    boxWidth,
    formatElapsed,
    restoreCursors,
    hideCursor,
    showCursor,
    centerPad,
    createAnimator,
};
