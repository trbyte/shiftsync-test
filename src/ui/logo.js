"use strict";
/**
 * src/ui/logo.js — the SHIFTSYNC logo for fancy mode (see spinner.js isFancy): the "ANSI Shadow" block letters
 * with a teal -> blue -> purple gradient per column, and a compact "◆ shiftsync" mark for narrow terminals.
 * Pure: returns strings, writes nothing.
 */

// "ANSI Shadow" letters, 6 rows each. S H I F T S Y N C = 71 columns.
const LETTERS = {
    S: ["███████╗", "██╔════╝", "███████╗", "╚════██║", "███████║", "╚══════╝"],
    H: ["██╗  ██╗", "██║  ██║", "███████║", "██╔══██║", "██║  ██║", "╚═╝  ╚═╝"],
    I: ["██╗", "██║", "██║", "██║", "██║", "╚═╝"],
    F: ["███████╗", "██╔════╝", "█████╗  ", "██╔══╝  ", "██║     ", "╚═╝     "],
    T: ["████████╗", "╚══██╔══╝", "   ██║   ", "   ██║   ", "   ██║   ", "   ╚═╝   "],
    Y: ["██╗   ██╗", "╚██╗ ██╔╝", " ╚████╔╝ ", "  ╚██╔╝  ", "   ██║   ", "   ╚═╝   "],
    N: ["███╗   ██╗", "████╗  ██║", "██╔██╗ ██║", "██║╚██╗██║", "██║ ╚████║", "╚═╝  ╚═══╝"],
    C: [" ██████╗", "██╔════╝", "██║     ", "██║     ", "╚██████╗", " ╚═════╝"],
};
const WORD = "SHIFTSYNC";
const SHADOW = /[╔╗╚╝═║]/; // dimmed, so the solid █ stands out
const STOPS = [
    [29, 158, 117], // teal
    [55, 138, 221], // blue
    [127, 119, 221], // purple
];
const MARK = "◆ shiftsync";
/** Narrower terminals than this get the compact mark (the logo is 71 columns plus a margin). */
const LOGO_MIN_COLUMNS = 76;
const RESET = "\x1b[0m";

/** The 6 plain rows of the logo, all the same width. */
function logoRows() {
    return Array.from({ length: 6 }, (_, r) => [...WORD].map((ch) => LETTERS[ch][r]).join(""));
}

/**
 * Color depth of the terminal: "truecolor" when COLORTERM says truecolor/24bit or in Windows Terminal; "256" when TERM
 * says so or on Windows 10+ consoles (which take 256-color codes); else "16" (plain cyan).
 */
function colorDepth(env = process.env, platform = process.platform) {
    if (/^(truecolor|24bit)$/i.test(String(env.COLORTERM || "")) || env.WT_SESSION) return "truecolor";
    if (/256/.test(String(env.TERM || "")) || platform === "win32") return "256";
    return "16";
}

/** The gradient color at t (0 = left, 1 = right). */
function gradientAt(t) {
    const x = Math.min(1, Math.max(0, t)) * (STOPS.length - 1);
    const i = Math.min(STOPS.length - 2, Math.floor(x));
    const f = x - i;
    return STOPS[i].map((c, k) => Math.round(c + (STOPS[i + 1][k] - c) * f));
}

/** The foreground escape code for an [r, g, b] color at the given depth. */
function colorCode([r, g, b], depth) {
    if (depth === "truecolor") return `\x1b[38;2;${r};${g};${b}m`;
    if (depth === "256") {
        const q = (v) => Math.round((Math.min(255, Math.max(0, v)) / 255) * 5);
        return `\x1b[38;5;${16 + 36 * q(r) + 6 * q(g) + q(b)}m`;
    }
    return "\x1b[36m";
}

/**
 * One logo row in color. `shine` = [from, to): columns lifted by +90 per channel (bold in 16 colors), for the one
 * shine pass. `width` is the full logo width, so every row uses the same gradient positions.
 */
function paintLogoRow(row, { depth = "truecolor", shine = null, width = row.length } = {}) {
    let out = "";
    [...row].forEach((ch, c) => {
        if (ch === " ") {
            out += " ";
            return;
        }
        const lit = shine && c >= shine[0] && c < shine[1];
        const rgb = gradientAt(width > 1 ? c / (width - 1) : 0).map((v) => (lit ? Math.min(255, v + 90) : v));
        const extra = (SHADOW.test(ch) ? "\x1b[2m" : "") + (lit && depth === "16" ? "\x1b[1m" : "");
        out += `${RESET}${colorCode(rgb, depth)}${extra}${ch}`;
    });
    return `${out}${RESET}`;
}

/** Text with the gradient across its letters (for the "◆ shiftsync" mark). `upTo` shows only the first n letters. */
function gradientText(text, depth = "truecolor", upTo = Infinity) {
    const chars = [...text];
    const at = (i) => colorCode(gradientAt(i / Math.max(1, chars.length - 1)), depth);
    const shown = chars.slice(0, upTo).map((ch, i) => (ch === " " ? " " : `${at(i)}${ch}`));
    return `${shown.join("")}${RESET}`;
}

module.exports = {
    LETTERS,
    MARK,
    LOGO_MIN_COLUMNS,
    logoRows,
    colorDepth,
    gradientAt,
    colorCode,
    paintLogoRow,
    gradientText,
};
