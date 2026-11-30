"use strict";
/**
 * src/ui/spinner.js — a live status line while the menu waits (for the AI, or for a re-check).
 *
 * Display only: it reads the clock for its own elapsed time and never measures anything that is logged (meta.ms is
 * measured in src/ai/client.js). It animates only in "fancy mode" (isFancy). Outside it, it writes nothing while
 * running and only the final line; the menu then prints its plain lines instead, exactly as before.
 */
const { grey, progressBar } = require("../report/terminal"); // progressBar lives there (no circular require); re-exported

const BRAILLE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ASCII = ["|", "/", "-", "\\"];
const INTERVAL_MS = 80;
const live = new Set(); // spinners still drawing: stopped on exit and on Ctrl+C

/** Windows Terminal sets WT_SESSION; the old Command Prompt fonts show braille and blocks as boxes. */
const wideGlyphs = (env) => Boolean(env.WT_SESSION);

/**
 * "Fancy mode": animation, boxes and gradients only on a real terminal with NO_COLOR, CI and SHIFTSYNC_NO_ANIM unset.
 * Everywhere else (pipes, --json, --no-interactive, CI) callers print exactly the plain output they always printed.
 */
function isFancy(stream = process.stdout, env = process.env) {
    return Boolean(stream.isTTY) && [env.NO_COLOR, env.CI, env.SHIFTSYNC_NO_ANIM].every((v) => v === undefined);
}

/**
 * start(text, above) / update(text, above): `above` is an optional line drawn above the spinner (the 'all' progress
 * line); both lines are redrawn in place. succeed / fail / stop clear them and leave only the final line.
 */
function createSpinner(stream = process.stdout, { env = process.env } = {}) {
    const animate = isFancy(stream, env);
    const frames = wideGlyphs(env) ? BRAILLE : ASCII;
    let text = "";
    let above = "";
    let aboveDrawn = false; // the line above is on screen, so redraws go up one line first
    let startedAt = 0;
    let frame = 0;
    let timer = null;
    const draw = () => {
        const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
        const line = `${frames[frame++ % frames.length]} ${text} ${grey(`${secs}s`)}\x1b[K`;
        if (above) {
            stream.write(`${aboveDrawn ? "\x1b[1A" : ""}\r${above}\x1b[K\n\r${line}`);
            aboveDrawn = true;
        } else {
            stream.write(`\r${line}`);
        }
    };
    const end = (finalLine) => {
        const wasDrawing = live.has(api);
        if (timer) clearInterval(timer);
        timer = null;
        live.delete(api);
        if (wasDrawing) stream.write(aboveDrawn ? "\r\x1b[K\x1b[1A\r\x1b[K" : "\r\x1b[K");
        aboveDrawn = false;
        if (finalLine !== undefined) stream.write(`${finalLine}\n`);
    };
    const api = {
        start(t, a = "") {
            text = t;
            above = a;
            startedAt = Date.now();
            if (!animate) return api;
            live.add(api);
            draw();
            timer = setInterval(draw, INTERVAL_MS);
            timer.unref();
            return api;
        },
        update(t, a) {
            text = t;
            if (a !== undefined) above = a;
            return api;
        },
        succeed: (t) => end(`✓ ${t}`),
        fail: (t) => end(`✗ ${t}`),
        stop: () => end(),
    };
    return api;
}

/** Clear every running spinner's lines (process exit, Ctrl+C), so no half-drawn line is left behind. */
function stopAll() {
    for (const s of [...live]) s.stop();
}
process.on("exit", stopAll);

module.exports = { createSpinner, progressBar, stopAll, isFancy };
