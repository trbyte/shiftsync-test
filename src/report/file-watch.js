"use strict";
/**
 * src/report/file-watch.js — one project watcher shared by the interactive menu and watch mode.
 * It only TRIGGERS: the caller's onChange still decides what changed (fileSnapshot / changedFiles in
 * bin/shiftsync.js), so a save outside the scanned files prints nothing.
 *   - watches the project root, plus --backend / --frontend / --schema paths that lie outside it
 *   - ignores node_modules, dot-folders and dot-files, and the test/build folders the checker skips
 *   - reacts only to source and SQL files (add / change / unlink), after the write has settled
 *   - debounces a burst of events into one call, with the union of the changed paths
 *   - single flight: never two onChange calls at once; events during a call give exactly one more call afterwards
 *   - an error in onChange goes to onError, and the watcher keeps running
 *   - pause() collects events without delivering them; resume() delivers what was collected as one burst
 *   - once chokidar has finished its first scan ("ready"), onChange runs once with no paths: a save made during the
 *     scan raises no event, so the caller's snapshot comparison catches it (and prints nothing when nothing changed)
 */
const path = require("path");

/**
 * Keep in sync with src/check.js (SKIPPED_DIRS and SKIPPED_FILE_RE, not exported there): folders and files the
 * checker never scans, so a save in them can never change a finding.
 */
const SKIPPED_DIRS = new Set([
    "test",
    "tests",
    "__tests__",
    "__mocks__",
    "e2e",
    "cypress",
    "dist",
    "build",
    "coverage",
]);
const SKIPPED_FILE_RE = /\.(test|spec|stories)\./i;
/** Only these files can change what the checker reports. */
const WATCHED_EXTS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".sql"]);

/** True when `p` lies outside `root` (or on another drive). */
function isOutside(root, p) {
    const rel = path.relative(root, p);
    return rel.startsWith("..") || path.isAbsolute(rel);
}

/** What to watch: the project root, plus the --backend / --frontend folders and schema files outside it. */
function watchBases(targets) {
    const root = path.resolve(targets.root);
    const bases = [root];
    const extra = [targets.serverDir, targets.clientDir, ...(targets.schemaFiles || [])].filter(Boolean);
    for (const p of extra.map((x) => path.resolve(x))) {
        if (isOutside(root, p) && !bases.some((b) => !isOutside(b, p))) bases.push(p);
    }
    return bases;
}

/**
 * True for a path the watcher must skip. Only the part BELOW the watched base is looked at, so a project that itself
 * lies in a folder named "test" or ".projects" is still watched. Works for folders and files alike (chokidar asks
 * about folders before it enters them), so no extension test here: that is done on the event.
 */
function isIgnoredPath(p, bases) {
    const abs = path.resolve(p);
    const base = bases
        .filter((b) => !isOutside(b, abs))
        .sort((a, b) => b.length - a.length)[0];
    if (!base) return false;
    const rel = path.relative(base, abs);
    if (!rel) return false;
    const parts = rel.split(/[\\/]+/);
    if (parts.some((s) => s.startsWith(".") || s === "node_modules" || SKIPPED_DIRS.has(s))) return true;
    return SKIPPED_FILE_RE.test(parts[parts.length - 1]);
}

/** True for a file whose change can matter to the checker (right extension, not ignored). */
function isWatchedFile(p, bases) {
    return WATCHED_EXTS.has(path.extname(p).toLowerCase()) && !isIgnoredPath(p, bases);
}

/**
 * Start watching. onChange(changedPaths) is called with the absolute paths of one burst (sorted, no duplicates) and
 * awaited; onError(err) gets its errors and chokidar's. Returns { close(), pause(), resume() }.
 */
function createProjectWatcher(targets, { onChange, onError = () => {}, debounceMs = 350, chokidar } = {}) {
    const lib = chokidar || require("chokidar");
    const bases = watchBases(targets);
    const pending = new Set();
    let timer = null;
    let running = false;
    let paused = false;
    let closed = false;
    let catchUp = false; // one run after chokidar's first scan, even without an event (see the top of the file)

    const report = (err) => {
        try {
            onError(err);
        } catch {
            /* an error handler that throws must not stop the watcher */
        }
    };

    async function flush() {
        timer = null;
        if (closed || paused || running || (pending.size === 0 && !catchUp)) return;
        catchUp = false;
        const changed = [...pending].sort();
        pending.clear();
        running = true;
        try {
            await onChange(changed);
        } catch (err) {
            report(err);
        } finally {
            running = false;
        }
        // Events that came in during the call: exactly one more call, with all of them.
        if (pending.size > 0) schedule(debounceMs);
    }

    function schedule(ms) {
        if (closed || paused || running) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(flush, ms);
    }

    const watcher = lib.watch(bases, {
        ignored: (p) => isIgnoredPath(p, bases),
        persistent: true,
        ignoreInitial: true,
        awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
    });
    const onEvent = (file) => {
        if (closed || !isWatchedFile(file, bases)) return;
        pending.add(path.resolve(file));
        schedule(debounceMs);
    };
    for (const event of ["add", "change", "unlink"]) watcher.on(event, onEvent);
    watcher.on("error", report);
    watcher.on("ready", () => {
        catchUp = true;
        schedule(0);
    });

    return {
        close() {
            closed = true;
            if (timer) clearTimeout(timer);
            timer = null;
            pending.clear();
            return Promise.resolve(watcher.close()).catch(() => {});
        },
        pause() {
            paused = true;
            if (timer) clearTimeout(timer);
            timer = null;
        },
        resume() {
            paused = false;
            if (pending.size > 0 || catchUp) schedule(0);
        },
    };
}

module.exports = { createProjectWatcher, watchBases, isIgnoredPath, isWatchedFile, WATCHED_EXTS, SKIPPED_DIRS };
