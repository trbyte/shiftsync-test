# PERN Stack API Validator

> **Cross-Layer Static Analysis Engine with AI Corrective Feedback for PERN Stack Applications**  
> Validates contracts and detects semantic drift across **React** (JSX/TSX), **Express.js** (Server), and **PostgreSQL** (SQL DDL/DML) without executing application code.

---

## Overview

Modern web applications built on the **PERN stack** (PostgreSQL, Express, React, Node) face frequent runtime integration failures due to cross-layer boundary drifts:

- A column is renamed in a database migration, but an Express controller query still selects the old name (**Schema Drift**).
- A React component calls an endpoint with the wrong HTTP verb or stale URL parameters (**Route Drift**).
- A React form sends property `user_name`, but the controller and SQL table expect `username` (**Transitive Field Drift**).

The **PERN Stack API Validator** bridges these heterogeneous language boundaries using **multi-grammar Abstract Syntax Tree (AST) parsing** coupled with an **AI Advisor** (a local Ollama model first, Google Gemini as the cloud backup) in an interactive **Human-in-the-Loop** workflow.

> **Detection is 100% static.** Every finding comes from the parsed code; no AI is involved in detecting anything. The AI Advisor is only called when you pick a finding in the menu, to explain it and suggest a fix (corrective feedback).

> **Read-only:** the validator never changes your code. It only reads your files and reports findings, and the AI Advisor only *suggests* fixes (cause, explanation, before/after lines) for you to review and apply yourself. The only file the tool writes is the optional AI call log (`LLM_LOG_FILE`).

---

## Key Features

- **Multi-Grammar AST Extraction**:
  - **React Frontend**: `@babel/parser` & `@babel/traverse` statically analyze `fetch()` and `axios` calls in JSX/TSX, including calls through an `axios.create({ baseURL })` instance exported by a project module.
  - **Express Backend** (JavaScript, and TypeScript with its types blanked out first): `acorn` & `acorn-walk` extract route definitions (including `app.route(path).get(…).post(…)` chains, arrays of paths, optional `:id?` params and `*` wildcards), mount prefixes (`app.use`, with CommonJS `require` or ESM `import`, through nested routers, middleware, several routers in one `app.use` and routers mounted more than once; a catch-all `*` route and calls for static files such as `/config.json` are skipped with a note), what each handler reads from `req.body` and sends with `res.json`, and SQL queries (`pool.query`, including `{ text, values }` configs and SQL held in a `const`). Each column in a query is checked against the `FROM` of the `SELECT` it is written in, so subqueries, `UNION` branches and CTE bodies are checked against their own tables. `ORDER BY` / `GROUP BY` may name a `SELECT`-list alias, and `UPDATE … FROM` checks `SET` columns against the updated table. Columns of a CTE or derived table are computed, so they are skipped with a note rather than checked against the schema.
  - **PostgreSQL Schema**: `node-sql-parser` extracts DDL tables, views, constraints (`NOT NULL`), and sequential migrations (`ALTER TABLE RENAME/ADD/DROP`, `ALTER COLUMN SET/DROP NOT NULL`, `DROP TABLE`). Column types the parser does not know (`CITEXT`, project `ENUM`s) keep their table, and functions, triggers and other non-table DDL are passed over. Generated columns are supported; a `CREATE TABLE` the parser still cannot read keeps its table by name, with its columns unchecked.
- **10 Cross-Layer Verification Rules**:
  - **Boundary 1 (React ⇄ Express)**: `CR-1` (404 Endpoint Existence), `CR-2` (HTTP Verb Parity), `CR-3` (Route Parameter Drift), `CR-4` (Request Body Anomaly), `CR-5` (Response Field Drift).
  - **Boundary 2 (Express ⇄ PostgreSQL)**: `DR-1` (Unknown Table), `DR-2` (Column Typo / Schema Drift), `DR-3` (Type Mismatch Heuristic), `DR-4` (NOT NULL Constraint Violation).
  - **Transitive Lineage**: `XR-1` (Response-to-Schema Lineage across React ➔ Express ➔ PostgreSQL).
- **Interactive Human-in-the-Loop (HITL) CLI**:
  - Lists the findings grouped into **Errors** and **Warnings**, each with an AI status (`AI answered`, `no AI answer`,
    `code changed`, `new`, `not re-checked`).
  - Lets the developer select individual issues to diagnose on-demand, preventing AI quota exhaustion and information overload.
  - Re-checks the project as soon as you save a scanned file, while the menu waits at any prompt, and prints a short
    feedback block above the prompt (what you typed is kept). A finding keeps its number while it is reported; findings
    the last check no longer reports are listed under "Not reported in the last check" (the tool never claims they were
    fixed). The AI answer stays on screen until you press Enter.
- **Local-first AI Advisor with Zero-Crash Defense Guarantee** (tried in this order):
  - **Local Ollama** (`http://127.0.0.1:11434`, no setup needed): runs on your GPU, works offline, code stays on the machine.
  - **Google Gemini API** (`gemini-3.5-flash`) as the cloud backup when a key is set (`x-goog-api-key` header).
  - **Secrets stay private**: private keys, tokens, API keys, database URL passwords and `password = "..."` values in
    the code excerpts are replaced with `[masked]` before anything is sent to an AI or written to the AI log.
  - **Repeatable answers**: both tiers are asked with temperature `0` and a fixed seed (`42`), and the log records the
    prompt id, the exact model build (Ollama digest, Gemini `modelVersion`) and the settings sent. The prompt is frozen at
    version 9 for the thesis evaluation.
  - **Fix warnings**: a suggested fix that drops or truncates data, deletes without `WHERE`, or changes the schema is
    flagged under the fix.
  - **No AI available**: the finding is still shown in full, followed by *why* no AI answered (e.g. "Ollama is not running · no Gemini key set"), the exact steps to get an AI answer for that cause, and a one-line manual check for the rule. Nothing is invented in place of an AI answer.
- **Watch Mode**: re-checks on every save (via `chokidar`) and prints only what changed; `--full` prints the whole
  report every time.

---

## Quick Start

### 1. Prerequisites

- **Node.js**: `v18.0.0` or higher (tested on Node.js `v20+` and `v24+`)
- **npm**: `v9.0.0` or higher
- **Optional, for AI answers:** [Ollama](https://ollama.com) with a model (`ollama pull qwen3.5:4b`, about 3 GB, fits a
  6 GB GPU), and/or a free Gemini API key. The validator works without either; only the AI explanations need them.

### 2. Installation

Clone the repository and install dependencies:

```bash
git clone https://github.com/cheachy/API-validator.git
cd API-validator
npm install
```

### 3. Environment Configuration

Copy the example environment configuration:

```bash
cp .env.example .env
```

**Local model (first choice):** if Ollama is installed and running, nothing needs to be set. The validator finds it at
`http://127.0.0.1:11434` and picks an installed model that fits your GPU.

**Cloud backup (optional):** open `.env` and add your **Google Gemini API key** (free from [Google AI Studio](https://aistudio.google.com/app/apikey)). It is used only when the local model is missing or fails, and it sends short code excerpts (never whole files) to Google:

```env
# .env
GEMINI_API_KEY=your_gemini_api_key_here

# Optional: Gemini model (default: gemini-3.5-flash)
# GEMINI_MODEL=gemini-3.5-flash
# Optional: more models to try when that one is missing (404) or stays busy, comma-separated
# GEMINI_FALLBACK_MODELS=
# Optional: timeout per request in ms (default 30000); one retry on 429/503/timeout (GEMINI_RETRIES=0 turns it off)
# GEMINI_TIMEOUT_MS=30000
# Optional: minimum gap between Gemini calls in ms; about 4000 keeps the free tier under its per-minute limit
# GEMINI_MIN_INTERVAL_MS=0

# Optional: Local Ollama address (tried first; default http://127.0.0.1:11434; "off" skips Ollama)
# OLLAMA_HOST=http://127.0.0.1:11434

# Optional: generation settings sent to both tiers (defaults: temperature 0, seed 42)
# LLM_TEMPERATURE=0
# LLM_SEED=42
```

> **Note**: The default order (`LLM_PROVIDER=auto`) is local Ollama, then Gemini. Without Ollama and without a `GEMINI_API_KEY`, the validator still reports every finding, with zero crashes; the AI section then says "no AI answered", why, and how to enable one.

**Using a local Ollama model** (for example on a 6 GB GPU):

```env
# Ollama is already tried first in auto mode; "ollama" also stops the Gemini backup
LLM_PROVIDER=ollama
# optional: the exact tag from `ollama list`; leave it out to auto-pick
# OLLAMA_MODEL=qwen3.5:4b
OLLAMA_THINK=false
OLLAMA_NUM_CTX=4096
```

Without `OLLAMA_MODEL`, the validator picks an installed model by itself. It skips embedding models and models under
1B parameters, and does not pick a model above 8B (`OLLAMA_AUTO_MAX_PARAMS_B`). Of the rest it takes the largest one
that fits the free GPU memory (read with `nvidia-smi`), or the smallest one when the GPU memory cannot be read
(set `OLLAMA_GPU_MEMORY_MB` on AMD, Intel or Apple GPUs). After each answer it asks Ollama how much of the model ran
on the GPU, and warns when part of it ran on the CPU (slow). The header shows `(model, auto)` and `100% GPU`.

When no provider answers, the AI section says "no AI answered", why, what to do about it (start or install Ollama,
`ollama pull`, add or check the key, wait for the quota…), and what to check by hand; selecting the issue again
retries. The log (`LLM_LOG_FILE`) records which provider answered each call, or `none` with the reason, and how much of
the time was spent loading the model (`loadMs`), the temperature and seed sent, the exact model build (`modelDigest` for
Ollama, `modelVersion` for Gemini) and how many secrets were masked (`maskedSecrets`). It also gets one `{"event":"no-longer-reported",...}` line when a
finding stops being reported during a session; scripts that read the log must skip lines that have `"event"` (they are
not AI calls). Real environment variables override `.env`.

---

## CLI Commands & Usage

### Basic Validation (Interactive Mode)

Scans a PERN project directory, lists all detected cross-layer issues, and prompts you to select which issue to diagnose with the AI Advisor:

```bash
node bin/shiftsync.js check ./my-project
```

#### Choosing the AI for one run (demos)

```bash
node bin/shiftsync.js check ./my-project --ollama   # local model only (Ollama, on your GPU)
node bin/shiftsync.js check ./my-project --gemini   # cloud model only (Gemini, needs GEMINI_API_KEY)
node bin/shiftsync.js check ./my-project --auto     # local first, Gemini as the backup (the default)
```

The flag overrides `LLM_PROVIDER` from `.env` or the shell for that run only, and the line above the menu says which
AI is answering (for example `AI Advisor: cloud model only (Gemini) — chosen with --gemini`).

For **evaluation runs**, pin one exact model so every answer (and every failure) belongs to that model:

```bash
node bin/shiftsync.js check ./my-project --model ollama:qwen3.5:4b
node bin/shiftsync.js check ./my-project --model gemini            # or gemini:<model>
```

A pinned run has no fallback at all (no other tier, no automatic model choice, no `GEMINI_FALLBACK_MODELS`). The
header shows `· pinned`, and each `LLM_LOG_FILE` line records `answeredBy` (`ollama:qwen3.5:4b`, or `model failed`)
and `pinned`.

#### Welcome screen (colour terminal only)

In a colour terminal (Windows Terminal or Command Prompt) the tool opens with a centered welcome screen: the logo, then
a box with "Welcome to the PERN Stack API Validator", the project folder, the AI mode, the files found per layer and
what the check found. Full-width dividers separate the sections (`═══ Welcome ═══`, `═══ Start ═══`, then
`═══ Issues ═══` before the list). The commands you can type in the prompt outlines are shown in bold cyan. The start
section ends with a menu:

```text
❯ Review 11 issues
  Exit

↑/↓ move · Enter choose
```

- ↑/↓ moves the highlighted bar and Enter chooses. "Review" is selected first, so Enter alone continues; q or Esc
  chooses Exit.
- **Review** shows the issue list (the first time row by row, in under a second) and the number prompt described
  below. In a colour terminal both prompts have an outline, and you type on its last line:

  ```text
  ╭─ Choose an issue ───────────────────────────────────────────────╮
  │ 1-11: AI explanation · all: every issue · Enter: list · q: quit │
  ╰─❯ 3
  ```

  After an AI answer the prompt is `╭─ Next ─…` with `Enter: back to the list of issues · q: quit`. Pressing `q` there
  shows the centered session summary and "See you at the next check."
- **Exit** shows only "See you at the next check.". Nothing was reviewed, so there is no summary. The process exit code
  is the same as always (1 when the check found errors), so scripts see the same result.
- With no issues, the welcome screen says `✓ No issues found` and the only option is Exit.
- The local model starts loading while the welcome screen is shown, so the first answer after "Review" is faster.
- There is no welcome screen when the output is piped, with `--json` or `--no-interactive`, in CI, with `NO_COLOR`, or
  with `SHIFTSYNC_NO_ANIM=1`. The tool then prints the plain output as before.
- For timing studies, when `LLM_LOG_FILE` is set the log gets a
  `{"event":"session-start","at":…,"mode":"fancy"|"plain","issues":N}` line at the moment you choose Review, or when
  the menu opens if there is no welcome screen. Readers of the log skip `"event"` lines.

#### Interactive Options:

- Enter a number to diagnose that issue. The answer stays on screen until you press Enter; then the list is shown again
  (re-checked first if you saved a file). An issue already answered in this session is shown from memory ("from
  earlier in this session"); it is asked again only if no AI answered last time or its code changed since.
- Press Enter at the prompt to see the list again.
- Type `'all'` to diagnose every listed issue. Answers from this session are reused; only the others are asked. It shows
  an estimate based on this session's own answers, and asks for confirmation first when more than 10 issues are left.
- Type `'q'` or press `Ctrl + C` to exit. On `q`, the tool lists what this session no longer reports, then the summary.

**Re-checks on save.** While the menu waits (at "Choose an issue", "Press Enter to continue…" or the `'all'`
confirmation), saving a scanned file re-checks the project right away, with no key press. The result is printed above
the prompt, and the prompt is drawn again with whatever you had already typed:

```text
↻ server\app.js saved — re-checked in 35 ms
  ✓ [4] DR-2  users.nam    — no longer detected after this save
  + [6] DR-2  users.emial  — new after this save: Schema drift — column not found
  · 4 other issues: no change
```

- The issue you looked at last comes first. If it is still detected and the code the AI saw has changed, the line says
  `code changed, select 4 to ask the AI again`. The tool never says "fixed" or "resolved": it only knows what the last
  static check detects.
- A save never calls the AI. A save made while the AI is answering is checked as soon as the answer is on screen.
- Only the scanned folders and the schema files count (see Watch Mode below); saving anything else prints nothing. The
  re-check that runs when you press Enter is kept as a fallback, so the same save is never checked twice.

The AI is only asked about an issue when you choose it (or type `'all'`). When the menu opens, the local model is
loaded in the background so the first answer is faster; nothing is asked or sent until you choose. Numbers and answers
last for one session only.

---

### Non-Interactive Mode (For CI/CD Pipelines)

Prints all findings and summary statistics directly without prompting. No AI is called in this mode:

```bash
node bin/shiftsync.js check ./my-project --no-interactive
```

---

### No-AI Mode

Turns the AI Advisor off (no menu, no AI calls). All 10 rules still run: detection never uses the AI.

```bash
node bin/shiftsync.js check ./my-project --no-ai
```

> Exit code: `1` when at least one **error**-severity finding exists; warnings alone exit `0`, so CI does not fail on
> advisory findings. Each finding is also marked `[deterministic]` or `[best-effort]` (heuristic); that marker never
> changes the severity or the exit code.
>
> Schema: `--schema <file>` picks the `.sql` file. Without it the validator uses `db/migrations/*.sql`, then
> `db/schema.sql`, then another migrations folder (`migrations/`, `database/migrations/`, `server/db/migrations/`, ...),
> then any `.sql` file in the project that creates a table (plus ALTER-only files beside it). Migrations apply in
> natural filename order (`2_` before `10_`); rollback files (`*.down.sql`) and down sections are ignored.
>
> Folders: `--backend <dir>` and `--frontend <dir>` (absolute, or relative to the project path) override discovery.
> Without them the backend is the first of `server`, `backend`, `back-end`, `api`, and the frontend the first of
> `client`, `frontend`, `front-end`, `src`. When another folder is the frontend and a file in `src/` loads `express`,
> `src/` is the backend. An Express app kept at the repo root needs `--backend .`. Test and build output is never scanned: `test`, `tests`, `__tests__`,
> `__mocks__`, `e2e`, `cypress`, `dist`, `build`, `coverage` folders, and `*.test.*`, `*.spec.*`, `*.stories.*` files.
>
> Out of scope is skipped, never flagged: an absolute URL to a non-local host (`https://api.stripe.com/...`) is an
> external API; a call through a hand-written HTTP wrapper such as `api.get('/users')` is noted, not validated (only `fetch`,
> `axios` and `axios.create` instances are); a server file that imports an ORM (Prisma, Sequelize, TypeORM, Mongoose, Knex, Drizzle, MikroORM,
> Objection) is noted and its queries are not checked. TypeScript Express backends (`.ts`) are read by blanking out
> their type syntax first, so line numbers stay exact; a `.ts` file that needs real compilation (decorators, a
> namespace with values) gets one `unparseable-js` note. A route file that cannot be parsed makes the paths it could
> serve opaque: calls under its mount are noted (`unparsed-route-file-skip`), never reported as missing. A missing layer (no backend folder, no schema) skips that
> layer's checks with one message saying how to point at it. The output ends with
> `Skipped N constructs I couldn't validate ...`; `--verbose` lists each one with its reason, and `--json` has `skipped`.

---

### JSON Output

Emits structured machine-readable JSON for integration into external tools, IDE plugins, or automated test harnesses:

```bash
node bin/shiftsync.js check ./my-project --json
```

---

### Verbose Mode

Displays diagnostic skip notes (e.g. dynamic SQL queries, multi-table unqualified JOIN ambiguities), and in AI answers
the AI's opinion on whether the finding is real and every automatic check of the answer:

```bash
node bin/shiftsync.js check ./my-project --verbose
```

---

### Watch Mode

Re-checks the project every time you save, without the menu and without the AI:

```bash
node bin/shiftsync.js watch ./my-project
```

- **What it watches:** the project folder, plus `--backend`, `--frontend` and `--schema` paths that lie outside it. Only
  `.js .jsx .mjs .cjs .ts .tsx .sql` files count, so a new migration in `db/` is picked up too. It ignores
  `node_modules`, dot-folders and dot-files, and the test and build folders the checker skips (`test/`, `dist/`,
  `build/`, `*.test.js`, …). Saving a file the checker does not read prints nothing.
- **What it prints:** the full report on the first check. After that, one line per save, then the full details of each
  new finding only:

  ```text
  ↻ server\routes\users.js saved — re-checked in 35 ms · 1 no longer detected ([2] CR-2) · 1 new · 4 unchanged
  ```

  Numbers stay the same across saves, as in the interactive menu. The tool never says "fixed".
- **Options:** `--full` prints the whole report on every save (the old output). `--json` prints the full JSON on every
  save. Watch mode never calls the AI.
- **Errors:** if a check fails, it prints `⚠ Check failed: <message> — waiting for the next save` and keeps watching
  (`--verbose` adds the stack trace).
- **Stopping:** `Ctrl + C` stops watching (exit code 0). In a colour terminal it shows the session summary first.

---

## Testing & Verification

The framework includes a comprehensive verification harness and acceptance criteria test suite:

```bash
# Run unit tests (AST extractors, normalizers, DDL replay)
npm test

# Run the AI Advisor tests (fake Ollama server and stubbed Gemini: no GPU, key or internet needed)
npm run test:ai

# Run the 98-fixture ground-truth Precision & Recall benchmark (deterministic and best-effort tables, static only)
node test/harness.js
```

Current results (merged `main`, 2026-11-28):

| Suite | Command | Result |
| :---- | :------ | :----- |
| Unit tests | `npm test` | 103/103 passed |
| AI Advisor and menu tests | `npm run test:ai` | 311/311 passed (needs `my-project/`) |
| Fixture benchmark | `node test/harness.js` | 98/98 fixtures; deterministic 41 TP / 0 FP / 0 FN, best-effort 22 / 0 / 0, 49/49 should-pass fixtures with no findings |

The fixtures are a **regression suite** written alongside the rules, so their 1.000 precision and recall shows the tool
behaves as designed on known patterns. They are not the thesis evaluation, which uses held-out repositories with seeded
errors.

> **Not part of the application you check.** `fixtures/`, `test/` and `my-project/` belong to the validator's own
> development and regression testing. An application being checked needs none of them, and nothing from this repo is
> copied into it: you run `node bin/shiftsync.js check <path-to-your-app>` on a folder holding only the app's own code.
> The thesis evaluation works the same way. The tool runs on each held-out application on its own, and the study's
> seed patches and answer keys are kept outside the analyzed folder.

## Conflict Detection Rules Reference

| Rule       | Layer Boundary       | Severity  | Description                                                                                                         |
| :--------- | :------------------- | :-------- | :------------------------------------------------------------------------------------------------------------------ |
| **`CR-1`** | React ⇄ Express      | `Error`   | **Endpoint Not Found (404)**: React calls an API path not declared in Express router.                               |
| **`CR-2`** | React ⇄ Express      | `Error`   | **HTTP Method Parity**: React uses `POST`, but Express endpoint declared `GET` (or vice versa).                     |
| **`CR-3`** | React ⇄ Express      | `Error`   | **Route Parameter Drift**: Path template segment mismatch (e.g. `/users/:userId/profile` vs `/users/:id`).          |
| **`CR-4`** | React ⇄ Express      | `Warning` | **Request Body Contract**: the frontend sends a key the handler never reads from `req.body` (with a "did you mean" for typos), omits a key the handler requires (rejects with 4xx, or inserts into a `NOT NULL` column), or sends a body on `GET`/`DELETE` (fetch `body`, axios `data`, including `axios.delete(url, { data })`). |
| **`CR-5`** | React ⇄ Express      | `Warning` | **Response Field Contract**: the frontend reads a field (e.g. `data.avatar`) that the handler's `res.json({...})` never returns. |
| **`DR-1`** | Express ⇄ PostgreSQL | `Error`   | **Missing Table**: Controller executes SQL against a table that does not exist in schema.                           |
| **`DR-2`** | Express ⇄ PostgreSQL | `Error`   | **Schema Drift / Column Typo**: SQL references non-existent column; resolved via Jaro-Winkler similarity.           |
| **`DR-3`** | Express ⇄ PostgreSQL | `Error` / `Warning` | **Type Mismatch**: a value is not valid for the column type (e.g. `'abc'` vs a `UUID`). `Error` when the value is a hardcoded literal, `Warning` when traced through a variable. |
| **`DR-4`** | Express ⇄ PostgreSQL | `Error`   | **NOT NULL Violation**: `INSERT`/`UPDATE` omits required column or explicitly assigns `NULL`.                       |
| **`XR-1`** | React ➔ Express ➔ DB | `Warning` | **Response-to-Schema Lineage**: the handler sends query rows (`res.json(rows)`) and the frontend reads a field the SELECT does not return (e.g. `u.createdAt` vs `SELECT id, full_name`), or that matches no column at all. |

---

## Repository Structure

```
├── bin/
│   └── shiftsync.js            # CLI Entry point (check, watch, interactive HITL loop)
├── src/
│   ├── check.js                # Core cross-layer validation pipeline
│   ├── parsers/
│   │   ├── path-template.js    # Canonical REST path segmentation & matcher
│   │   ├── react-calls.js      # React Babel AST parser (fetch, axios, axios.create instances)
│   │   ├── express-routes.js   # Express route & app.use mount graph resolver
│   │   ├── express-handlers.js # What each handler reads from req.body and sends with res.json
│   │   ├── express-sql.js      # Express Acorn AST parser (pool.query)
│   │   ├── ts-strip.js         # TypeScript backend files to JavaScript (types blanked out, lines kept)
│   │   └── schema-ddl.js       # PostgreSQL SQL parser & sequential migration replay
│   ├── registry/
│   │   ├── index.js            # Unified metadata registry (Single Source of Truth)
│   │   └── normalize.js        # Jaro-Winkler similarity & token canonicalizer (canon)
│   ├── report/
│   │   ├── terminal.js         # Color-coded ANSI report formatter & diff visualizer
│   │   ├── menu-session.js     # Interactive menu: finding numbers and AI answers across re-checks
│   │   └── file-watch.js       # One project watcher for the menu and watch mode (ignores, debounce, pause)
│   ├── rules/                  # Boundary rule implementations (DR-1..4, CR-1..5, XR-1)
│   └── ai/
│       ├── client.js           # AI adapter (local Ollama first, Gemini REST backup), retries, pacing, call log
│       ├── prompts.js          # Prompt (v9, frozen), code snippets, schema context, JW grounding
│       ├── redact.js           # Masks secrets before sending to an AI or writing the log
│       ├── verify.js           # Automatic checks of AI answers (quoted code, schema names, ORM, packages, destructive SQL)
│       ├── ollama-models.js    # Picks the installed Ollama model that fits the GPU; GPU share check
│       └── hints.js            # "No AI answered": why, how to get an answer, manual check per rule
├── fixtures/                   # Regression benchmark: 98 seed-*, pass-* and vs1-* fixtures, answer-key.json
├── test/
│   ├── unit.js                 # Unit test suite (103 tests)
│   ├── ai-client.test.js       # AI Advisor and interactive menu tests (311 tests)
│   ├── contract-cases.js       # Edge cases for the CR-4, CR-5 and XR-1 field-contract rules
│   └── harness.js              # Precision/Recall confusion-matrix runner
├── my-project/                 # Sample PERN project fixture with seeded cross-layer drifts
├── .env.example                # Template for environment configuration
└── package.json                # Project dependencies and script declarations
```
