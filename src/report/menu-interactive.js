"use strict";
/**
 * src/report/menu-interactive.js — the interactive AI-advisor menu (promptInteractive).
 * Moved from bin/shiftsync.js; bin imports and re-exports it for the tests.
 */
const readline = require("readline");
const crypto = require("crypto");
const { exitCodeFor } = require("../check");
const {
    formatFinding,
    formatMenuList,
    formatRecheck,
    formatSaveFeedback,
    formatNotices,
    collectNotices,
    cyan,
    grey,
    formatNumberRanges,
    formatClock,
    formatNotReported,
    formatSessionGone,
    formatAllEstimate,
    formatAllProgress,
    formatAllDone,
    median,
    menuOrder,
    parseTip,
    filterIncomplete,
} = require("./terminal");
const {
    createSpinner,
    stopAll,
    isFancy,
    animateSummary,
    promptFrame,
    noticePanel,
    divider,
    cancelFancy,
} = require("../ui");
const { reasonText } = require("../ai/hints");
const {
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
} = require("./menu-session");
const { queryAiAdvisor, geminiKeyConfigured, logEvent } = require("../ai/client");
const { MttrSession } = require("../../study-tools/tool-timer");
const { projectFacts, missingFiles } = require("../ai/verify");
const { buildPromptPayloadForFinding, withSourceSnippet, findingTerms } = require("../ai/prompts");

/** The AI that will answer next: a pinned or chosen provider; in auto mode the local model unless it is turned off. */
function expectedProvider(entries) {
    const pinned = process.env.LLM_MODEL_PINNED;
    if (pinned) return pinned.split(":")[0];
    const mode = String(process.env.LLM_PROVIDER || "auto").toLowerCase();
    if (mode === "ollama" || mode === "gemini") return mode;
    // auto: the provider that answered most in this session, else Ollama unless OLLAMA_HOST=off and a key is set
    const counts = { ollama: 0, gemini: 0 };
    for (const e of entries) if (e.ai && counts[e.ai.provider] !== undefined) counts[e.ai.provider]++;
    if (counts.ollama || counts.gemini) return counts.gemini > counts.ollama ? "gemini" : "ollama";
    const ollamaOff = /^(off|none|false|0)$/i.test(String(process.env.OLLAMA_HOST || "").trim());
    return ollamaOff && geminiKeyConfigured() ? "gemini" : "ollama";
}

/**
 * The interactive menu. Before each prompt the project is re-checked when a scanned file changed, so the list always
 * shows what the checker still reports. Each finding keeps its number and AI answer for the whole session
 * (src/report/menu-session.js). Returns the findings still reported at the end, for the summary and the exit code.
 */
async function promptInteractive(firstResult, root, options = {}) {
    const sessionStartedAt = Date.now(); // for the summary's "Time" and "after m m ss s"
    let entries = createEntries(menuOrder(firstResult.findings));
    const active = () => activeInMenuOrder(entries); // what the last check reports, in list order
    let latest = firstResult;
    let snapshot = options.snapshot ? options.snapshot() : null;
    let facts = projectFacts(latest.registry, root); // schema names and package.json dependencies, to check AI fixes
    const show = (entry, fromEarlier = false) =>
        formatFinding({ ...entry.finding, ai: entry.ai }, { verbose: options.verbose, fromEarlier, root });
    const aiOptions = (finding) => ({ checkTerms: findingTerms(finding), project: root, facts });
    // What the AI receives for a finding, built exactly as it is sent (secrets masked); `sent` gets the mask count.
    const promptFor = (f, sent = {}) => {
        const base = f.rawPayload || buildPromptPayloadForFinding(f, latest.registry, { stats: sent });
        return withSourceSnippet(base, f, root, { keep: facts.schemaNames, stats: sent });
    };
    // A short fingerprint of that prompt. A stored answer is reused only while the prompt is unchanged.
    const fingerprint = (prompt) =>
        crypto.createHash("sha1").update(JSON.stringify(prompt)).digest("hex").slice(0, 12);
    const aiInputOf = (entry) => fingerprint(promptFor(entry.finding));
    // Ask (again) when there is no answer yet, no AI answered last time, or the code changed since the answer.
    const needsAi = (entry) => !entry.ai || entry.ai.provider === "none" || entry.codeChanged;
    const askAdvisor = options.queryAi || queryAiAdvisor; // tests pass a stub
    // Fancy mode (a real terminal, no NO_COLOR / CI / SHIFTSYNC_NO_ANIM): live status lines. Otherwise the plain
    // lines below, exactly as before.
    const fancy = isFancy();
    // What the status line says for each step the AI client reports (display only).
    const statusText = (phase, d = {}) =>
        ({
            asking: `Asking ${d.provider}:${d.model}…`,
            loading: `Loading ${d.model} on the GPU…`,
            checking: "Checking the answer…",
            fallback: "Local AI did not answer, trying Gemini…",
        })[phase];
    // onStatus for queryAiAdvisor: the spinner shows `head` and then the client's current step.
    const follow = (spin, head) => (phase, detail) => {
        const text = statusText(phase, detail);
        if (text) spin.update(`${head}${text}`);
    };
    // Why no AI answered, in the words of the no-AI view (hints.js).
    const whyNoAi = (ai) =>
        (ai.unavailable || []).map(reasonText).join(" · ") || ai.fallbackReason || "unknown reason";
    // The final line of a single wait: who answered and how long it took, or why no AI answered.
    const finish = (spin, ai) => {
        const meta = ai.meta || {};
        if (ai.provider === "none") {
            spin.fail(`No AI answered · ${whyNoAi(ai)}`);
        } else {
            spin.succeed(`Answered by ${ai.provider}:${meta.model} · ${(meta.ms / 1000).toFixed(1)} s`);
        }
    };
    // Asks the AI (onStatus follows its steps) and returns null. When a file of the finding no longer exists, returns
    // the message instead, with no AI call, so the caller stops its spinner with it; the entry stays unanswered.
    const askAi = async (entry, onStatus) => {
        const f = entry.finding;
        const missing = missingFiles(f, root);
        if (missing.length) {
            const verb = missing.length === 1 ? "no longer exists" : "no longer exist";
            return `${missing.join(", ")} ${verb}. Press Enter to re-check.`;
        }
        // Secrets in the message, a DR-3 value and the snippets are masked before anything is sent (the count is
        // shown under the AI header). The fingerprint comes from the same prompt, so the two can never differ.
        const sent = {};
        const prompt = promptFor(f, sent);
        entry.aiInput = fingerprint(prompt);
        entry.ai = await askAdvisor(prompt, { ...aiOptions(f), maskedSecrets: sent.maskedSecrets, onStatus });
        entry.codeChanged = false;
        return null;
    };
    // The scanned files saved, added or removed since the last check: { now, changed }, or null when there are none.
    // The file watcher only says "something was saved"; this decides what changed, so a save outside the scanned
    // files prints nothing, and a save already re-checked is never checked twice (the snapshot is up to date).
    const pendingChanges = () => {
        if (!options.recheck || !snapshot) return null;
        const now = options.snapshot();
        const changed = changedFiles(snapshot, now);
        return changed.length ? { now, changed } : null;
    };
    // Re-checks and updates the session. Returns { changed, outcome, incomplete, ms }, or { error } when the check
    // threw (the snapshot is then kept, so the next prompt or save tries again).
    const runRecheck = ({ now, changed }) => {
        let result;
        // check() is synchronous, so this line is drawn once and cleared; it cannot animate while the check runs.
        const files = `${changed.length} changed file${changed.length === 1 ? "" : "s"}`;
        const spin = createSpinner().start(`Re-checking ${files}…`);
        const startedAt = Date.now();
        try {
            result = options.recheck();
            spin.stop();
        } catch (err) {
            spin.stop();
            return { error: err };
        }
        const ms = Date.now() - startedAt;
        snapshot = now;
        const incomplete = incompleteInputs(result.notes, latest.notes);
        const skippedFiles = newSkipFiles(result.notes, latest.notes);
        const failures = deriveParseFailures(result.notes);
        const held = {
            files: new Set(failures.filter((p) => p.layer !== "schema").map((p) => p.file)),
            schema: failures.some((p) => p.layer === "schema"),
        };
        const visibleIncomplete = filterIncomplete(incomplete, held);
        const outcome = reconcile(entries, menuOrder(result.findings), { changed, incomplete: visibleIncomplete, skippedFiles, held });
        // One log line per finding that stopped being reported (the log keeps the session's history).
        for (const e of outcome.goneNow) {
            logEvent({
                event: "no-longer-reported",
                number: e.num,
                rule: e.finding.rule,
                sourceFile: String(e.finding.sourceFile).replace(/\\/g, "/"),
                key: findingKey(e.finding),
                firstSeen: e.firstSeen,
                goneAt: e.goneAt,
                skipped: e.skipped,
            });
            if (options.mttrCtx) options.mttrCtx.resolveIssue(e.num, e.finding);
        }
        entries = outcome.entries;
        latest = result;
        facts = projectFacts(result.registry, root);
        // A stored answer is reused only while the AI would get the same input. A fix in another file (schema.sql for
        // a DR finding, a route file for CR-1) keeps the finding's key but changes what the AI would see.
        for (const e of active()) {
            if (!e.ai || e.ai.provider === "none" || !e.aiInput || e.codeChanged) continue;
            let now = null;
            try {
                now = aiInputOf(e);
            } catch {
                // the prompt cannot be built (e.g. a file is gone): treat it as changed
            }
            if (now !== e.aiInput) e.codeChanged = true;
        }
        const tip = parseTip(failures);
        return { changed, outcome, incomplete: visibleIncomplete, ms, tip };
    };
    // Before each prompt: re-check when a scanned file changed (also covers systems where file events are missed).
    const recheckIfChanged = () => {
        const pending = pendingChanges();
        if (!pending) return;
        const r = runRecheck(pending);
        if (r.error) {
            process.stdout.write(`\n⚠ Re-check failed: ${r.error.message} — showing the previous results.\n`);
            return;
        }
        const recheckLine = formatRecheck(r.changed, r.outcome, r.incomplete);
        process.stdout.write(`\n${r.tip ? `${recheckLine}\n${r.tip}` : recheckLine}\n`);
    };

    let isClosed = false;
    let quitting = false; // the person typed q (the exit line is printed after the session report)
    let endedBySave = false; // a save left no reported issue: the menu ends as when the list is empty
    let focusNum = null; // the issue whose answer or details were shown last: its line comes first after a save
    let waiting = null; // { resolve } while a prompt waits for the person
    let watcher = null;
    const closeWatcher = () => {
        if (watcher) watcher.close();
        watcher = null;
    };
    const rl = readline.createInterface({
        input: options.input || process.stdin,
        output: process.stdout,
        ...(options.terminal === undefined ? {} : { terminal: options.terminal }),
    });
    rl.on("close", () => {
        isClosed = true;
        closeWatcher(); // stdin closed: nothing may keep the process alive
        process.stdout.removeListener("resize", onResize);
    });
    // Terminal resize: redraw the current prompt frame at the new width so the UI stays aligned.
    const onResize = () => {
        if (!fancy || !waiting || !rl.terminal) return;
        clearPromptLine();
        const newFrame = waiting.rebuild ? waiting.rebuild() : waiting.frame;
        if (newFrame) {
            waiting.frame = newFrame;
            process.stdout.write(`${newFrame.lines.join("\n")}\n`);
        }
        rl.prompt(true);
    };
    process.stdout.on("resize", onResize);
    rl.on("SIGINT", () => {
        closeWatcher();
        if (fancy) cancelFancy();
        stopAll(); // never leave a half-drawn status line
        process.stdout.write("\n\nOperation cancelled. Exiting PERN Stack API Validator.\n");
        isClosed = true;
        rl.close();
        process.exit(0);
    });
    // frame (fancy mode only, from promptFrame): an outline printed above the question, which is then asked on its
    // closing corner. Plain mode asks `query` exactly as before.
    const ask = (query, frame = null, rebuild = null) =>
        new Promise((resolve) => {
            if (isClosed) return resolve("q");
            const framed = fancy && frame ? frame : null;
            waiting = { resolve, frame: framed, rebuild: fancy && rebuild ? rebuild : null };
            if (framed) process.stdout.write(`${framed.lines.join("\n")}\n`);
            rl.question(framed ? framed.prompt : query, (ans) => {
                waiting = null;
                resolve(ans);
            });
        });
    // The outlines of the two prompts (fancy mode).
    const columnsNow = () => process.stdout.columns || 80;
    // the list wraps to the window in fancy mode; plain mode keeps its exact layout
    const listLayout = () => (fancy ? { columns: columnsNow() } : {});
    // notes that can be listed in full ("v"): skipped constructs and unchecked field contracts
    const hasNotes = () => collectNotices(latest.notes).some((item) => item.tone === "info");
    let notesVerbose = Boolean(options.verbose);
    const chooseFrame = (choices) =>
        promptFrame(
            "Choose an issue",
            [
                [choices, "AI explanation"],
                ...(options.mttrCtx ? [] : [["all", "every issue"]]),
                ["Enter", "list"],
                ...(hasNotes() ? [["v", notesVerbose ? "fewer notes" : "notes in detail"]] : []),
                ["q", "quit"],
            ],
            columnsNow(),
        );
    const nextFrame = () =>
        promptFrame(
            "Next",
            [
                ["Enter", "back to the list of issues"],
                ["q", "quit"],
            ],
            columnsNow(),
        );

    // Text above the waiting prompt: the prompt line (and its outline) is cleared, the text printed, and the question
    // drawn again with what the person had already typed (readline keeps it in rl.line), so typing is never lost.
    const clearPromptLine = () => {
        if (rl.terminal) {
            if (waiting && waiting.frame) readline.moveCursor(process.stdout, 0, -waiting.frame.lines.length);
            readline.cursorTo(process.stdout, 0);
            readline.clearScreenDown(process.stdout);
        } else {
            process.stdout.write("\n");
        }
    };
    const printAbovePrompt = (text) => {
        process.stdout.write(`${text}\n`);
        if (waiting && waiting.frame) process.stdout.write(`${waiting.frame.lines.join("\n")}\n`);
        if (waiting) rl.prompt(true); // during rl.question the prompt is the question; true keeps the cursor in the typed text
    };
    // The first list after "Review" on the welcome screen appears row by row (under a second in all), so the first
    // issues can be read as they come in. Later lists are printed at once.
    // Only that reveal waits: readline is paused meanwhile, so keys typed during it stay buffered for the prompt (a
    // line read while no question is pending would be lost). Every other list is written at once, as before.
    let revealNext = Boolean(options.revealList && fancy);
    const revealList = async (text) => {
        revealNext = false;
        rl.pause();
        const lines = text.split("\n");
        const ms = Math.min(45, Math.floor(900 / Math.max(1, lines.length)));
        for (const [i, line] of lines.entries()) {
            process.stdout.write(i < lines.length - 1 ? `${line}\n` : line);
            if (line.trim()) await new Promise((r) => setTimeout(r, ms));
        }
    };
    // A save the watcher noticed while a prompt waits: the same re-check as recheckIfChanged, then the feedback above
    // the prompt. Never an AI call. Not waiting at a prompt (cannot happen: the watcher is paused during AI calls):
    // nothing here, and the next recheckIfChanged picks the save up.
    const onSave = async () => {
        if (isClosed || !waiting) return;
        const pending = pendingChanges();
        if (!pending) return; // no scanned file changed (e.g. a .js file outside the scanned folders)
        clearPromptLine();
        const r = runRecheck(pending);
        if (r.error) {
            printAbovePrompt(`⚠ Re-check failed: ${r.error.message} — showing the previous results.`);
            return;
        }
        const feedbackText = formatSaveFeedback(r.outcome, {
            focusNum,
            changed: r.changed,
            ms: r.ms,
            incomplete: r.incomplete,
            color: fancy,
        });
        const text = r.tip ? `${feedbackText}\n${r.tip}` : feedbackText;
        if (focusNum !== null && r.outcome.dropped.includes(focusNum)) focusNum = null; // its number may be reused
        // fancy mode: a section of its own (header rule, the feedback, closing rule) with a blank line around it
        const framed = fancy ? `\n${divider(columnsNow(), "File saved")}\n${text}\n${divider(columnsNow())}\n` : text;
        if (!active().length) {
            // nothing left: the feedback, then the same ending as an empty list at the top of the menu loop
            process.stdout.write(`${framed}\n`);
            endedBySave = true;
            const w = waiting;
            waiting = null;
            w.resolve("");
            return;
        }
        printAbovePrompt(framed);
    };
    if (options.createWatcher) {
        watcher = options.createWatcher({
            onChange: onSave,
            onError: (err) => {
                if (waiting && !isClosed) {
                    clearPromptLine();
                    printAbovePrompt(`⚠ File watcher: ${err.message}`);
                }
            },
        });
    }

    // After an answer: wait for Enter, so the answer can be read (and the fix applied) before the list is shown.
    // Returns true when the person quits.
    const pause = async () => {
        const typed = await ask("Press Enter to continue to the list of issues (or q to quit): ", nextFrame(), nextFrame);
        if (isClosed) return true;
        if (endedBySave) return false; // the loop top prints the empty list and ends the menu
        if (/^(q|quit|exit)$/i.test(String(typed).trim())) {
            quitting = true;
            return true;
        }
        return false;
    };

    // Test mode (SHIFTSYNC_TEST_DEV=1 + "Test" on welcome screen): gather participant info now, using this same
    // readline so there is no second interface and no buffered-newline issue from closing a prior one.
    if (options.mttrMode === "test") {
        process.stdout.write("\n");
        let participantId = "";
        while (!participantId) {
            participantId = (await ask("Participant ID: ")).trim();
            if (!participantId) process.stdout.write("  ID cannot be blank.\n");
        }
        let set = "";
        while (!set || !/^[AB]$/i.test(set)) {
            if (set) process.stdout.write("  Enter A or B.\n");
            set = (await ask("Set (A or B): ")).trim();
        }
        options.mttrCtx = new MttrSession(participantId, set.toUpperCase());
        process.stdout.write("\n");
    }

    // The list is shown at the start, after the person pressed Enter, and when asked; never right after an answer,
    // which it would push off the screen.
    let showList = true;
    while (!isClosed) {
        recheckIfChanged();
        if (!active().length || endedBySave) {
            process.stdout.write(`\n${formatMenuList(entries, listLayout())}\n\n`); // nothing left to choose: the menu ends
            break;
        }
        if (showList) {
            // fancy mode: the list is its own section, under a divider
            const section = fancy ? `\n${divider(columnsNow(), "Issues")}` : "";
            const listText = `${section}\n\n${formatMenuList(entries, listLayout())}\n\n`;
            if (revealNext) { await revealList(listText); rl.resume(); }
            else process.stdout.write(listText);
            const notReported = formatNotReported(entries);
            if (notReported) process.stdout.write(notReported + "\n\n");
            if (options.mttrCtx) {
                const tl = options.mttrCtx.timingLine();
                if (tl) process.stdout.write(`${tl}\n\n`);
            }
            // fancy mode: the section ends with a rule, as it began with one
            if (fancy) process.stdout.write(`${divider(columnsNow())}\n\n`);
        }
        showList = false;
        const choices = formatNumberRanges(active().map((e) => e.num));
        const choosePrompt = options.mttrCtx
            ? `Choose an issue [${choices}] or 'q' to quit: `
            : `Choose an issue [${choices}], 'all', or 'q' to quit: `;
        const input = await ask(choosePrompt, chooseFrame(choices), () => chooseFrame(formatNumberRanges(active().map((e) => e.num))));
        if (isClosed) break;
        if (endedBySave) continue; // the loop top prints the empty list and ends the menu
        const trimmed = (input || "").trim().toLowerCase();

        if (!trimmed) {
            showList = true; // Enter: re-check if a file changed, and show the list
            // say so: with an unchanged list, a silent redraw looks like "Enter did nothing"
            if (fancy) process.stdout.write(`\n${cyan("↻ Enter pressed — re-checking and refreshing the list")}\n`);
            continue;
        }

        if (trimmed === "q" || trimmed === "quit" || trimmed === "exit") {
            if (options.mttrCtx) {
                const confirm = (await ask(
                    "Quit the session? Type your Participant ID to confirm, or press Enter to cancel: ",
                )).trim();
                if (confirm !== options.mttrCtx._id) {
                    process.stdout.write("↩  Quit cancelled — session still running.\n");
                    continue;
                }
            }
            quitting = true;
            break;
        }

        // v / verbose / --verbose: the notes in detail (and back). The same list the --verbose flag prints.
        if (/^(v|verbose|--verbose)$/.test(trimmed)) {
            if (!hasNotes() && !notesVerbose) {
                process.stdout.write(`${grey("No skipped constructs or unchecked contracts to list.")}\n`);
                continue;
            }
            notesVerbose = !notesVerbose;
            const noteOptions = { verbose: notesVerbose, interactive: true };
            const shown = fancy
                ? noticePanel(collectNotices(latest.notes, noteOptions), columnsNow())
                : formatNotices(latest.notes, noteOptions);
            process.stdout.write(`\n${shown}\n\n`);
            continue; // the list stays where it is; the prompt comes back
        }

        // A file may have been saved while the prompt waited: re-check now, so the choice uses the current code.
        recheckIfChanged();

        if (trimmed === "all") {
            if (options.mttrCtx) {
                process.stdout.write(`'all' is disabled in test mode — resolve one issue at a time.\n`);
                continue;
            }
            let todo = active().filter(needsAi);
            // An estimate from this session's own answers (fits this PC); above 10 issues, ask before starting.
            const provider = expectedProvider(entries);
            const sessionMs = entries
                .filter((e) => e.ai && e.ai.provider === provider && e.ai.meta)
                // answer time without the one-time model loading, so a cold first answer does not inflate it
                .map((e) => Math.max(0, e.ai.meta.ms - (e.ai.meta.loadMs || 0)));
            const estimate = formatAllEstimate({ count: todo.length, total: active().length, provider, sessionMs });
            if (estimate.needsConfirm) {
                const reply = String(await ask(`\n${estimate.text}`))
                    .trim()
                    .toLowerCase();
                if (isClosed) break;
                if (endedBySave) continue;
                if (reply === "q" || reply === "quit" || reply === "exit") {
                    quitting = true;
                    break;
                }
                if (reply === "n" || reply === "no") continue; // back to "Choose an issue", nothing asked
                todo = active().filter(needsAi); // a save during the question may have changed the list
                process.stdout.write(`\nAsking the AI about ${todo.length} of ${active().length} issues...\n\n`);
            } else {
                process.stdout.write(`\n${estimate.text}\n\n`);
            }
            if (watcher) watcher.pause(); // saves during the answers are checked once they are all on screen
            for (const [i, entry] of todo.entries()) {
                if (!fancy) {
                    // plain output, exactly as before
                    const issue = `issue [${entry.num}] (${entry.finding.rule})`;
                    process.stdout.write(`[${i + 1}/${todo.length}] Consulting AI Advisor for ${issue}... `);
                    const gone = await askAi(entry);
                    process.stdout.write(gone ? `${gone}\n` : "Done.\n");
                    if (!gone && options.mttrCtx && entry.ai && entry.ai.provider !== "none") {
                        options.mttrCtx.recordAiCall(entry.num, { at: new Date().toISOString(), provider: entry.ai.provider, ms: (entry.ai.meta || {}).ms || 0 });
                    }
                    continue;
                }
                // Fancy: two live lines, the progress line (time left from this session's median answer time, the
                // number formatAllEstimate uses) above the spinner that follows the client's steps.
                const progress = formatAllProgress({ done: i, total: todo.length, perMs: median(sessionMs) });
                const head = `[${entry.num}] ${entry.finding.rule} · `;
                const spin = createSpinner().start(`${head}Consulting AI Advisor…`, progress);
                const gone = await askAi(entry, follow(spin, head));
                // The line that stays: position, issue, rule, then who answered and how long, or why not.
                const why = gone || entry.ai.provider !== "none" ? "" : whyNoAi(entry.ai);
                const line = formatAllDone({ i, total: todo.length, entry, gone, why });
                if (line.ok) spin.succeed(line.text);
                else spin.fail(line.text);
                const meta = (!gone && entry.ai.meta) || {};
                // this answer now counts for the time left, as it would for the next estimate
                if (line.ok && entry.ai.provider === provider) {
                    sessionMs.push(Math.max(0, meta.ms - (meta.loadMs || 0)));
                }
                if (!gone && options.mttrCtx && entry.ai && entry.ai.provider !== "none") {
                    options.mttrCtx.recordAiCall(entry.num, { at: new Date().toISOString(), provider: entry.ai.provider, ms: (meta.ms || 0) });
                }
            }
            // Every reported finding, answered ones from the session's memory (no new call for them).
            const askedNow = new Set(todo);
            active().forEach((entry) =>
                process.stdout.write(`\n[${entry.num}] ${show(entry, !askedNow.has(entry))}\n\n`),
            );
            focusNum = null; // several issues are on screen: no single one comes first after a save
            if (watcher) watcher.resume();
            if (await pause()) break;
            showList = true;
            continue; // back to the list, not out of the menu
        }

        // A reported finding never changes number, so the number typed means the finding the list shows with it.
        const num = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
        const entry = findByNumber(entries, num); // a reported finding first; else the gone one that had this number
        if (!entry) {
            const extra = fancy && hasNotes() ? ", 'v' for the notes" : "";
            process.stdout.write(`Invalid choice. Type one of [${choices}], 'all'${extra}, or 'q' to quit.\n`);
            continue;
        }
        if (entry.state === "gone") {
            const skippedNote = entry.skipped ? "; now skipped: not statically resolvable" : "";
            const reason = `it stopped being reported at ${formatClock(entry.goneAt)}${skippedNote}`;
            process.stdout.write(`\n#${num} is not reported in the last check (${reason}).\n`);
            showList = true;
            continue;
        }
        // Test mode: reject re-attempts; lock the issue on first selection.
        if (options.mttrCtx) {
            if (options.mttrCtx.hasBeenPicked(entry.num)) {
                process.stdout.write(`Issue #${entry.num} has already been attempted this session.\n`);
                continue;
            }
            options.mttrCtx.lockIssue(entry.num, entry.finding);
        }
        const fromEarlier = !needsAi(entry); // already answered in this session: shown from memory
        if (watcher) watcher.pause(); // a save during the answer is checked as soon as the answer is on screen
        if (!fromEarlier && !fancy) {
            // plain output, exactly as before
            process.stdout.write(`\nConsulting AI Advisor for issue [${num}] (${entry.finding.rule})...\n`);
            const gone = await askAi(entry);
            if (gone) {
                process.stdout.write(`${gone}\n`);
                if (watcher) watcher.resume();
                continue; // the file is gone: Enter re-checks and updates the list
            }
            if (options.mttrCtx && entry.ai && entry.ai.provider !== "none") {
                options.mttrCtx.recordAiCall(entry.num, { at: new Date().toISOString(), provider: entry.ai.provider, ms: (entry.ai.meta || {}).ms || 0 });
            }
        } else if (!fromEarlier) {
            process.stdout.write("\n");
            const spin = createSpinner().start(`Consulting AI Advisor for issue [${num}] (${entry.finding.rule})…`);
            const gone = await askAi(entry, follow(spin, `[${num}] ${entry.finding.rule} · `));
            if (gone) {
                spin.fail(gone);
                if (watcher) watcher.resume();
                continue; // the file is gone: Enter re-checks and updates the list
            }
            finish(spin, entry.ai);
            if (options.mttrCtx && entry.ai && entry.ai.provider !== "none") {
                options.mttrCtx.recordAiCall(entry.num, { at: new Date().toISOString(), provider: entry.ai.provider, ms: (entry.ai.meta || {}).ms || 0 });
            }
        }
        process.stdout.write(`\n[${num}] ${show(entry, fromEarlier)}\n\n`);
        focusNum = num;
        if (watcher) watcher.resume();

        // Test mode: skip the normal "Press Enter to continue" pause and enter the locked frame instead.
        const skipPause = Boolean(options.mttrCtx && options.mttrCtx.isLocked(entry.num));
        if (!skipPause && await pause()) break;

        if (options.mttrCtx && options.mttrCtx.isLocked(entry.num)) {
            const lockedNum = entry.num;

            // Single resolution point. Whichever source fires first (save-watcher via onSave/recheckIfChanged,
            // cap timer, or participant input) calls settle(); every later caller is a no-op.
            let settled = false;
            let settleResult = null;
            const settle = (reason) => {
                if (settled) return;
                settled = true;
                settleResult = reason;
                // Unblock any pending ask() so the while loop can see settled=true and exit cleanly.
                // The sentinel value is never typed by a real participant (null bytes).
                if (waiting) rl.emit("line", "\x00settled\x00");
            };
            // External sources (onSave → runRecheck → resolveIssue/_onCap → _fireUnlock) call settle.
            options.mttrCtx.setUnlockCb(settle);

            process.stdout.write(
                `⏱  Working on issue #${lockedNum} — fix it and save, or type your ID to give up.\n\n`,
            );
            const lockedFrame = () =>
                promptFrame(
                    `Working on #${lockedNum}`,
                    "Fix it and save · Enter to give up · q to quit",
                    columnsNow(),
                );

            while (!settled) {
                // recheckIfChanged may call runRecheck → resolveIssue → _unlockCb → settle synchronously.
                recheckIfChanged();
                if (settled) break;
                const input = await ask("", lockedFrame(), lockedFrame);
                // settled may have been set while the prompt was open (sentinel injected by settle()).
                if (settled) break;
                const lt = (input || "").trim().toLowerCase();
                if (!lt) {
                    // Blank Enter: require Participant ID to prevent an accidental double-enter give-up.
                    const confirmId = (await ask(
                        "Give up? Type your Participant ID to confirm, or press Enter to stay: ",
                    )).trim();
                    if (settled) break; // issue resolved or capped while confirming
                    if (confirmId !== options.mttrCtx._id) {
                        process.stdout.write(`↩  Staying on issue #${lockedNum} — keep working.\n\n`);
                        continue;
                    }
                    options.mttrCtx.markUnresolved(lockedNum, "enter"); // → _fireUnlock → settle("enter")
                    break;
                }
                if (lt === "q" || lt === "quit" || lt === "exit") {
                    const confirm = (await ask(
                        "Quit session? Type your Participant ID to confirm, or press Enter to cancel: ",
                    )).trim();
                    if (settled) break;
                    if (confirm !== options.mttrCtx._id) {
                        process.stdout.write("↩  Quit cancelled — still on issue.\n");
                        continue;
                    }
                    options.mttrCtx.markUnresolved(lockedNum, "quit"); // → _fireUnlock → settle("quit")
                    break;
                }
                // Any other input: ignored while locked.
            }
            options.mttrCtx.clearUnlockCb();

            // Resolution feedback written exactly once, after the loop — never inside it.
            // This eliminates any interleaving with onSave's "File saved" box.
            if (settleResult === "resolved") {
                process.stdout.write(`\n✓  Issue #${lockedNum} resolved — no longer reported.\n`);
            } else if (settleResult === "capped") {
                process.stdout.write(`\n⏱  Issue #${lockedNum}: 15-minute cap reached — marked unresolved.\n`);
            } else if (settleResult === "enter") {
                process.stdout.write(`\n✖  Issue #${lockedNum} marked unresolved (gave up).\n`);
            } else if (settleResult === "quit") {
                process.stdout.write(`\n✖  Issue #${lockedNum} marked unresolved — quitting.\n`);
            }
            process.stdout.write("\n");

            if (settleResult === "quit") {
                quitting = true;
            } else {
                const nextInput = (await ask("", nextFrame(), nextFrame) || "").trim().toLowerCase();
                if (/^(q|quit|exit)$/.test(nextInput)) quitting = true;
            }

            if (quitting) break;
        }

        showList = true;
    }

    closeWatcher(); // the menu is over (q, stdin closed, nothing left): stop watching before the summary
    if (options.mttrCtx) options.mttrCtx.endSession(active());
    // Fancy mode, on q: the session summary box replaces the plain "no longer reported" block, the exit line and the
    // summary line. The exit code is the same rule as always (exitCodeFor on what the last check reports).
    if (fancy && quitting) {
        if (!isClosed) rl.close();
        const findings = active().map((e) => e.finding);
        await animateSummary(
            process.stdout,
            {
                active: active(),
                gone: entries.filter((e) => e.state === "gone"),
                startedAt: sessionStartedAt,
                now: Date.now(),
                exitCode: exitCodeFor(findings),
                logFile: process.env.LLM_LOG_FILE,
                layerOf: options.layerOf ? options.layerOf() : () => null,
            },
            { onCancel: cancelFancy, center: true },
        );
        return { findings, filesChecked: latest.filesChecked, summarized: true };
    }
    // On the way out: what this session no longer reports, then the usual exit line (the summary follows in runCheck).
    const sessionGone = formatSessionGone(entries);
    if (sessionGone) process.stdout.write(`\n${sessionGone}\n`);
    if (quitting) process.stdout.write("\nExiting PERN Stack API Validator. Have a productive day!\n\n");
    if (!isClosed) rl.close();
    return { findings: active().map((e) => e.finding), filesChecked: latest.filesChecked };
}

module.exports = { promptInteractive };
