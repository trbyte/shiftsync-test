"use strict";
/**
 * src/ui/welcome.js — the welcome screen's choice (fancy mode only, see spinner.js isFancy): a centered menu
 * moved with the arrow keys, like the start screen of a game.
 *   ↑/↓ (or k/j, Tab) move the highlighted bar, Enter chooses, q or Esc chooses "exit", Ctrl+C cancels.
 * It reads keys in raw mode and gives the keyboard back (raw mode off, its listener removed, stdin paused) before
 * it resolves, so the readline prompt that follows never competes with it. Display only: nothing here changes what
 * is checked, sent to the model, logged or returned by the checker.
 */
const readline = require("readline");
const { grey, bold, cyan } = require("../report/terminal");
const { visibleLength, hideCursor, showCursor, cutText } = require("./banner");

/** Spaces that center something `width` columns wide in `columns` (0 when it does not fit). */
function leftPad(width, columns) {
    return " ".repeat(Math.max(0, Math.floor(((columns || 80) - width) / 2)));
}

/** One line centered in the terminal width (escape codes do not count toward its width). */
function centerLine(text, columns) {
    return `${leftPad(visibleLength(text), columns)}${text}`;
}

/** The keys line in the menu's footer (Exit is an option, so quitting needs no hint; q and Esc still choose it). */
const MENU_HINT = "↑/↓ move · Enter choose";
const HINT_FULL = [["↑/↓", "move"], ["Enter", "choose"]];
const HINT_SHORT = [["↑/↓", ""], ["Enter", ""]]; // for terminals too narrow for the words
const hintPlain = (pairs) => pairs.map(([k, d]) => (d ? `${k} ${d}` : k)).join(" · ");
const hintPainted = (pairs) =>
    pairs.map(([k, d]) => (d ? `${bold(cyan(k))} ${grey(d)}` : bold(cyan(k)))).join(grey(" · "));

/**
 * The menu lines for one frame, without drawing anything (used by chooseOption and the tests). A centered rounded box
 * that adapts to the terminal width: the options on a reversed bar for the selected one, then a rule and a footer with
 * the keys (bold cyan, so they are not overlooked).
 *   ╭──────────────────────────╮
 *   │ ❯ Review issues          │
 *   │   Exit                   │
 *   ├──────────────────────────┤
 *   │   ↑/↓ move · Enter choose│
 *   ╰──────────────────────────╯
 * options: [{ label, value }]; color false gives plain text (the tests). Under 14 columns it falls back to bare rows.
 */
function menuLines(options, selected, columns, { color = true } = {}) {
    const cols = columns || 80;
    const labelW = Math.max(...options.map((o) => visibleLength(o.label)));
    const hint = cols - 2 >= visibleLength(MENU_HINT) + 4 ? HINT_FULL : HINT_SHORT;
    const hintW = visibleLength(hintPlain(hint));
    const inner = Math.min(Math.max(labelW + 6, hintW + 4, 30), cols - 2);
    const edge = (t) => (color ? grey(t) : t);

    if (inner < 12) {
        // too narrow for a frame: bare rows, like the old menu
        const rows = options.map((o, i) => {
            const text = cutText(`${i === selected ? "❯" : " "} ${o.label}`, Math.max(1, cols - 1));
            return !color ? text : i === selected ? `\x1b[7m${bold(text)}\x1b[27m` : grey(text);
        });
        return [...rows, "", centerLine(color ? hintPainted(hint) : hintPlain(hint), cols)];
    }

    const pad = leftPad(inner + 2, cols);
    const barW = inner - 2; // one space of margin inside each border
    const rows = options.map((o, i) => {
        const text = `${i === selected ? "❯" : " "} ${cutText(o.label, barW - 3)}`;
        const bar = `${text}${" ".repeat(Math.max(0, barW - visibleLength(text)))}`;
        const body = !color ? bar : i === selected ? `\x1b[7m${bold(bar)}\x1b[27m` : grey(bar);
        return `${pad}${edge("│")} ${body} ${edge("│")}`;
    });
    const left = Math.max(0, Math.floor((inner - hintW) / 2));
    const hintRow = `${pad}${edge("│")}${" ".repeat(left)}${color ? hintPainted(hint) : hintPlain(hint)}${" ".repeat(Math.max(0, inner - left - hintW))}${edge("│")}`;
    return [
        `${pad}${edge(`╭${"─".repeat(inner)}╮`)}`,
        ...rows,
        `${pad}${edge(`├${"─".repeat(inner)}┤`)}`,
        hintRow,
        `${pad}${edge(`╰${"─".repeat(inner)}╯`)}`,
    ];
}

/**
 * Let the person pick one option with the arrow keys. Resolves with the chosen option's value; q / Esc resolve with
 * the value of the option marked { quit: true } (else the last one). Ctrl+C calls onCancel (which prints the cancel
 * message and exits). Redraws in place, also when the window is resized. An option with { keepsKeyboard: true }
 * leaves the terminal in raw mode for the readline prompt that follows it.
 * opts: { stdin, stdout, onCancel, initial }.
 */
function chooseOption(options, { stdin = process.stdin, stdout = process.stdout, onCancel = null, initial = 0, onUpdate = null, header = null } = {}) {
    return new Promise((resolve) => {
        let currentOptions = options;
        let currentHeader = header;
        let selected = Math.min(Math.max(0, initial), currentOptions.length - 1);
        let drawn = 0; // lines of the last frame, to draw the next one over it
        let done = false;
        const marked = currentOptions.findIndex((o) => o.quit);
        const quitIndex = marked >= 0 ? marked : currentOptions.length - 1;
        const quitValue = currentOptions[quitIndex].value;

        const render = () => {
            const cols = stdout.columns || 80;
            const headerLines = currentHeader ? [centerLine(currentHeader, cols), ""] : [];
            const lines = menuLines(currentOptions, selected, cols);
            // back to the top of the last frame, clear it (a resize may have re-wrapped it), draw the new one
            const up = drawn ? `\x1b[${drawn}A` : "";
            stdout.write(`${up}\r\x1b[J${[...headerLines, ...lines].join("\n")}\n`);
            drawn = headerLines.length + lines.length;
        };
        const finish = (value) => {
            if (done) return;
            done = true;
            stdin.removeListener("keypress", onKey);
            if (typeof stdout.removeListener === "function") stdout.removeListener("resize", render);
            // Pause BEFORE leaving raw mode. On Windows, leaving raw mode while stdin is still read restarts the read
            // in line mode, and that read holds the keyboard until Enter: the next prompt would "need Enter first".
            // An option marked keepsKeyboard (Review, followed by the readline prompt, which wants raw mode anyway)
            // does not leave raw mode at all.
            stdin.pause();
            const chosen = options.find((o) => o.value === value);
            const keep = Boolean(chosen && chosen.keepsKeyboard);
            if (!keep && stdin.isTTY && typeof stdin.setRawMode === "function") stdin.setRawMode(false);
            showCursor(stdout);
            resolve(value);
        };
        const onKey = (str, key = {}) => {
            if (done) return;
            if (key.ctrl && key.name === "c") {
                finish(quitValue);
                if (onCancel) onCancel();
                return;
            }
            const name = key.name || str;
            if (name === "up" || name === "k") selected = (selected - 1 + currentOptions.length) % currentOptions.length;
            else if (name === "down" || name === "j" || name === "tab") selected = (selected + 1) % currentOptions.length;
            else if (name === "return" || name === "enter") return finish(currentOptions[selected].value);
            else if (name === "escape" || name === "q") {
                selected = quitIndex;
                render();
                return finish(quitValue);
            } else return;
            render();
        };

        // onUpdate(updateFn, getDrawn): caller gets the update function and a live getter for the current drawn count,
        // so it can cursor-up into the banner box to overwrite the found line before calling updateFn.
        if (onUpdate) onUpdate(
            (newOptions, newHeader) => {
                if (done) return;
                currentOptions = newOptions;
                if (newHeader !== undefined) currentHeader = newHeader;
                selected = Math.min(selected, newOptions.length - 1);
                render();
            },
            () => drawn,
        );

        readline.emitKeypressEvents(stdin);
        if (stdin.isTTY && typeof stdin.setRawMode === "function") stdin.setRawMode(true);
        stdin.on("keypress", onKey);
        if (typeof stdout.on === "function") stdout.on("resize", render);
        stdin.resume();
        hideCursor(stdout);
        render();
    });
}

module.exports = { chooseOption, menuLines, centerLine, leftPad, MENU_HINT };
