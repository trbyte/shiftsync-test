"use strict";
/**
 * test/harness.js — runs every fixture under fixtures/ against fixtures/answer-key.json.
 *
 * This is the project's evaluation instrument (static engine only, no model). It reports:
 *   - per-fixture PASS/FAIL with the reason for each failure,
 *   - seed detection per rule and per seeded-error class (SE-01/02/03),
 *   - two Precision/Recall tables split by certainty: Headline (deterministic) and Best-effort (heuristic).
 *
 * Matching: only the fields an expected finding carries are compared (see "_schema" in the key).
 * Exit code: taken from the real CLI (bin/shiftsync.js check --no-ai --no-interactive), not inferred.
 *
 * The answer key is the human's ground truth. Do not edit it to match the engine's output.
 */

const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");
const { check } = require("../src/check");

const FIXTURES_DIR = path.join(__dirname, "..", "fixtures");
const CLI = path.join(__dirname, "..", "bin", "shiftsync.js");
const ANSWER_KEY = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, "answer-key.json"), "utf8"));
const THRESHOLD = 0.85;

/** TRD Table 4: the certainty class of each rule. Labeling only; it never changes detection. */
const CERTAINTY = {
    "CR-1": "deterministic",
    "CR-2": "deterministic",
    "CR-3": "deterministic",
    "DR-1": "deterministic",
    "DR-2": "deterministic",
    "DR-4": "deterministic",
    "DR-3": "heuristic",
    "CR-4": "heuristic",
    "CR-5": "heuristic",
    "XR-1": "heuristic",
};
const GROUPS = [
    { key: "deterministic", title: "Headline (deterministic)" },
    { key: "heuristic", title: "Best-effort (heuristic)" },
];
const SEED_CLASSES = ["SE-01", "SE-02", "SE-03"];

/** Any route param matches any route param, whatever its name. */
const normPath = (p) => String(p).replace(/:[^/]+/g, ":param");

const MATCH_FIELDS = {
    rule: (a, e) => a.rule === e,
    table: (a, e) => a.table === e,
    column: (a, e) => a.column === e,
    method: (a, e) => a.method === e,
    path: (a, e) => a.path !== undefined && normPath(a.path) === normPath(e),
    field: (a, e) => a.field === e,
    columnType: (a, e) => a.columnType === e,
    valueType: (a, e) => a.valueType === e,
    severity: (a, e) => (a.severity || "error") === e,
};

function sameFinding(actual, expected) {
    return Object.entries(MATCH_FIELDS).every(([key, eq]) => expected[key] === undefined || eq(actual, expected[key]));
}

function describe(f) {
    const parts = [f.rule];
    if (f.method || f.path) parts.push(`${f.method || "?"} ${f.path || "?"}`);
    if (f.table || f.column) parts.push(`${f.table || "?"}.${f.column || "?"}`);
    if (f.field) parts.push(`field=${f.field}`);
    if (f.columnType || f.valueType) parts.push(`${f.valueType || "?"}->${f.columnType || "?"}`);
    if (f.severity) parts.push(f.severity);
    if (f.sourceFile) parts.push(`(${f.sourceFile}:${f.line})`);
    return parts.join(" ");
}

function cliExitCode(dir) {
    const run = spawnSync(process.execPath, [CLI, "check", dir, "--no-ai", "--no-interactive"], {
        env: { ...process.env, NO_COLOR: "1" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    });
    return run.status;
}

function expectedExitOf(expectation, expected) {
    if (expectation.expectedExit !== undefined) return expectation.expectedExit;
    return expected.some((f) => (f.severity || "error") === "error") ? 1 : 0;
}

async function runFixture(name, expectation) {
    const dir = path.join(FIXTURES_DIR, name);
    const result = await check(dir);
    const failures = [];

    const expected = expectation.expectedFindings || [];
    const actual = result.findings;
    const matched = new Set();
    const hits = []; // { expected, actual }
    const misses = [];

    for (const want of expected) {
        const index = actual.findIndex((f, i) => !matched.has(i) && sameFinding(f, want));
        if (index === -1) {
            misses.push(want);
            failures.push(`missing   ${describe(want)}`);
            continue;
        }
        matched.add(index);
        const hit = actual[index];
        hits.push({ expected: want, actual: hit });

        if (want.expectedSuggestion !== undefined) {
            if (hit.suggestion !== want.expectedSuggestion) {
                failures.push(`suggestion for ${describe(want)}: expected '${want.expectedSuggestion}', got '${hit.suggestion}'`);
            } else if (!(hit.similarity >= THRESHOLD)) {
                failures.push(`suggestion for ${describe(want)}: similarity ${hit.similarity} below ${THRESHOLD}`);
            }
        }
    }

    const extras = actual.filter((_, i) => !matched.has(i));
    for (const extra of extras) failures.push(`unexpected ${describe(extra)}`);

    // Certainty is labeling only; it must agree with TRD Table 4 when the engine provides it.
    for (const f of actual) {
        if (f.certainty !== undefined && f.certainty !== CERTAINTY[f.rule]) {
            failures.push(`certainty for ${f.rule} is '${f.certainty}', TRD says '${CERTAINTY[f.rule]}'`);
        }
    }

    if (expectation.expectedUnverifiable !== undefined && result.unverifiable !== expectation.expectedUnverifiable) {
        failures.push(`expected ${expectation.expectedUnverifiable} unverifiable, got ${result.unverifiable}`);
    }
    for (const want of expectation.expectedNotes || []) {
        const count = result.notes.filter(
            (n) => n.kind === want.kind && (want.reason === undefined || n.reason === want.reason),
        ).length;
        const need = want.count === undefined ? 1 : want.count;
        if (want.count === undefined ? count < 1 : count !== need) {
            failures.push(`expected ${need} note(s) ${want.kind}${want.reason ? ` (${want.reason})` : ""}, got ${count}`);
        }
    }
    for (const kind of expectation.forbiddenNotes || []) {
        const found = result.notes.filter((n) => n.kind === kind);
        if (found.length) failures.push(`forbidden note ${kind} x${found.length}: ${found[0].detail || ""}`);
    }

    const expectedExit = expectedExitOf(expectation, expected);
    const actualExit = cliExitCode(dir);
    if (expectedExit !== actualExit) failures.push(`expected exit ${expectedExit}, got ${actualExit}`);

    return { name, kind: expectation.kind || "seed", failures, hits, misses, extras };
}

const pct = (n, d) => (d === 0 ? "  n/a" : (n / d).toFixed(3));

async function main() {
    const names = Object.keys(ANSWER_KEY).filter((k) => !k.startsWith("_"));
    const results = [];
    for (const name of names) results.push(await runFixture(name, ANSWER_KEY[name]));

    console.log("ShiftSync fixture harness — static engine, no model\n");
    for (const r of results) {
        console.log(`  ${r.failures.length === 0 ? "PASS" : "FAIL"}  ${r.name.padEnd(32)} ${r.kind}`);
        for (const failure of r.failures) console.log(`          - ${failure}`);
    }

    // ---- Seed detection per rule --------------------------------------------
    const seedResults = results.filter((r) => r.kind === "seed");
    const perRule = {};
    for (const rule of Object.keys(CERTAINTY)) perRule[rule] = { seeds: 0, detected: 0 };
    const perClass = {};
    for (const cls of SEED_CLASSES) perClass[cls] = { seeds: 0, detected: 0 };
    for (const r of seedResults) {
        for (const { expected } of r.hits) {
            perRule[expected.rule].seeds++;
            perRule[expected.rule].detected++;
            if (expected.seed) (perClass[expected.seed].seeds++, perClass[expected.seed].detected++);
        }
        for (const want of r.misses) {
            perRule[want.rule].seeds++;
            if (want.seed) perClass[want.seed].seeds++;
        }
    }

    console.log("\nSeed detection by rule");
    for (const group of GROUPS) {
        const rules = Object.keys(CERTAINTY).filter((rule) => CERTAINTY[rule] === group.key);
        const full = rules.filter((rule) => perRule[rule].seeds > 0 && perRule[rule].detected === perRule[rule].seeds);
        console.log(`  ${group.title}: ${full.length}/${rules.length} rules fully detected`);
        for (const rule of rules) {
            const { seeds, detected } = perRule[rule];
            console.log(`    ${rule}  ${detected}/${seeds} seeds${seeds > 0 && detected === seeds ? "" : "   <-"}`);
        }
    }
    console.log("  Seeded-error classes:");
    for (const cls of SEED_CLASSES) {
        const { seeds, detected } = perClass[cls];
        console.log(`    ${cls}  ${detected}/${seeds} seeds detected`);
    }

    // ---- Two Precision/Recall tables (A8) -----------------------------------
    console.log("\nPrecision / Recall (all fixtures)");
    console.log("  table                       TP   FP   FN   precision  recall");
    let anyFp = false;
    for (const group of GROUPS) {
        const inGroup = (f) => CERTAINTY[f.rule] === group.key;
        let tp = 0;
        let fp = 0;
        let fn = 0;
        for (const r of results) {
            tp += r.hits.filter((h) => inGroup(h.expected)).length;
            fn += r.misses.filter(inGroup).length;
            fp += r.extras.filter(inGroup).length;
        }
        if (fp > 0) anyFp = true;
        console.log(
            `  ${group.title.padEnd(26)} ${String(tp).padStart(3)}  ${String(fp).padStart(3)}  ${String(fn).padStart(3)}   ${pct(
                tp,
                tp + fp,
            ).padStart(9)}  ${pct(tp, tp + fn).padStart(6)}`,
        );
    }
    const shouldPass = results.filter((r) => r.kind === "should-pass");
    const cleanPass = shouldPass.filter((r) => r.extras.length === 0);
    console.log(`  should-pass fixtures with 0 findings: ${cleanPass.length}/${shouldPass.length}${anyFp ? "" : ""}`);

    const failed = results.filter((r) => r.failures.length > 0);
    console.log(`\n${results.length - failed.length}/${results.length} fixtures passed`);
    return failed.length === 0 ? 0 : 1;
}

if (require.main === module) {
    main().then(
        (code) => (process.exitCode = code),
        (err) => {
            console.error(err);
            process.exitCode = 2;
        },
    );
}
module.exports = { runFixture, main, sameFinding, CERTAINTY };
