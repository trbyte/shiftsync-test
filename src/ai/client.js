"use strict";
/**
 * src/ai/client.js — AI adapter: local Ollama first, Gemini as the cloud backup.
 *
 * Provides structured JSON responses with zero external package dependencies (using native fetch).
 * When neither answers, it says so (provider "none") instead of producing advice.
 */

const fs = require("fs");
const crypto = require("crypto");
const { SYSTEM_PROMPT, PROMPT_VERSION, PAYLOAD_FIELDS, PAYLOAD_LIMITS } = require("./prompts");
const {
    unknownSchemaNames,
    ormMentions,
    unknownPackages,
    unescapeQuotes,
    conflictVerdict,
    CONFLICT_VERDICTS,
} = require("./verify");
const { resolveModel, installedNames, checkGpuShare, modelDigest } = require("./ollama-models");
const { classifyFailure } = require("./hints");
const { maskSecrets, SECRET_PATTERNS } = require("./redact");

/** Provider value of a result when no AI answered (no cause, no fix; the reason is in fallbackReason). */
const NO_AI = "none";

/**
 * JSON Schema for the answer the model must give (same shape as SYSTEM_PROMPT describes).
 * Sent to Ollama in `format` so small local models are constrained to this shape.
 * Only `explanation` is required inside `fix`: forcing code makes a small model invent a line when it cannot quote one.
 * `isRealConflict` is required here so the local model always gives a verdict to measure; it is ADVICE ONLY (TRD D4):
 * it never hides a finding and is never used in Precision/Recall.
 */
const ADVICE_SCHEMA = {
    type: "object",
    properties: {
        rootCause: { type: "string" },
        isRealConflict: { type: "string", enum: CONFLICT_VERDICTS },
        conflictReason: { type: "string" },
        fix: {
            type: "object",
            properties: {
                explanation: { type: "string" },
                currentCode: { type: "string" },
                recommendedCode: { type: "string" },
            },
            required: ["explanation"],
        },
    },
    // conflictReason is required too: Ollama only fills fields the schema requires, and a verdict without a reason
    // cannot be checked by a person.
    required: ["rootCause", "isRealConflict", "conflictReason", "fix"],
};

/**
 * Which prompt produced an answer, written to every log line: "v<PROMPT_VERSION>-<first 8 hex of a sha1>" over
 * everything that decides what the model receives and how it generates: the system prompt, the answer schema, the
 * payload's details fields and size limits, the secret-mask patterns and the generation defaults. The hash changes on
 * ANY edit to one of them, even if the version was not bumped. `parts` replaces some of them (used by the tests).
 */
function promptIdOf(parts = {}) {
    const inputs = {
        systemPrompt: SYSTEM_PROMPT,
        answerSchema: ADVICE_SCHEMA,
        payloadFields: PAYLOAD_FIELDS,
        payloadLimits: PAYLOAD_LIMITS,
        maskPatterns: SECRET_PATTERNS.map((p) => `${p.name} /${p.re.source}/${p.re.flags}`),
        generation: GENERATION_DEFAULTS,
        ...parts,
    };
    const hash = crypto.createHash("sha1").update(JSON.stringify(inputs)).digest("hex").slice(0, 8);
    return `v${PROMPT_VERSION}-${hash}`;
}

/** Read a positive number from the environment, or use the fallback. */
function envNumber(name, fallback) {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Read a whole number >= 0 from the environment (0 is allowed, unlike envNumber). Empty means "not set". */
function envCount(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || String(raw).trim() === "") return fallback;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * Generation settings sent to both tiers: temperature 0 and a fixed seed, so a run can be repeated. That holds in
 * practice on the same model and machine; neither Ollama nor Google promises identical output ("fixed seed,
 * temperature 0", not "deterministic"). Overrides: LLM_TEMPERATURE (0-2) and LLM_SEED (a whole number); a value
 * that is not valid falls back to the default. Gemini 3.6 Flash and newer ignore temperature (Google's API docs).
 */
const GENERATION_DEFAULTS = Object.freeze({ temperature: 0, seed: 42 });

/** The prompt id of this build (see promptIdOf). */
const PROMPT_ID = promptIdOf();

function generationSettings() {
    const raw = process.env.LLM_TEMPERATURE;
    const t = raw === undefined || String(raw).trim() === "" ? NaN : Number(raw);
    return {
        temperature: Number.isFinite(t) && t >= 0 && t <= 2 ? t : GENERATION_DEFAULTS.temperature,
        seed: envCount("LLM_SEED", GENERATION_DEFAULTS.seed),
    };
}

/** A usable answer has a rootCause string. Anything else counts as a failed call. */
function isAdvice(result) {
    return (
        Boolean(result) && typeof result === "object" && typeof result.rootCause === "string" && result.rootCause !== ""
    );
}

/**
 * Safely parse JSON from model output, handling potential markdown fences.
 */
function parseJsonSafe(text) {
    if (!text || typeof text !== "string") return null;
    let clean = text.trim();
    if (clean.startsWith("```")) {
        clean = clean.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    }
    try {
        return JSON.parse(clean);
    } catch (err) {
        return null;
    }
}

/** Used when GEMINI_MODEL is not set. */
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash";

/** "ollama:qwen3.5:4b" when the CLI pinned one model for an evaluation run (--model), else null. */
function pinnedModel() {
    return process.env.LLM_MODEL_PINNED ? String(process.env.LLM_MODEL_PINNED) : null;
}

/**
 * Models to try, in order: the preferred one (GEMINI_MODEL), then GEMINI_FALLBACK_MODELS (comma-separated, optional).
 * Nothing else is hard-coded: a model that does not work with the user's key only wastes time.
 */
function geminiModels(preferredModel) {
    // A pinned evaluation run (--model) asks exactly one model: another model's answer must never be scored as it.
    if (pinnedModel()) return [preferredModel || DEFAULT_GEMINI_MODEL];
    const fallbacks = String(process.env.GEMINI_FALLBACK_MODELS || "")
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
    return [...new Set([preferredModel || DEFAULT_GEMINI_MODEL, ...fallbacks])];
}

/**
 * How long Google asks us to wait before trying again, in ms: the Retry-After header, or "retryDelay": "23s" in the
 * error body (Gemini's 429 answer). null when it does not say.
 */
function geminiRetryAfterMs(res, errorText) {
    const header = res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null;
    if (header && Number.isFinite(Number(header))) return Number(header) * 1000;
    const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(errorText || "");
    return m ? Number(m[1]) * 1000 : null;
}

/** Text of the first candidate of a generateContent answer, or null. */
function geminiText(data) {
    const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content;
    return parts && parts.parts && parts.parts[0] ? parts.parts[0].text : null;
}

/**
 * Call the Gemini REST API. Resolves to { result, model, attempts }: `model` is the model that really answered.
 *
 * Settings (all optional):
 *   GEMINI_MODEL             first model to try (default gemini-3.5-flash)
 *   GEMINI_FALLBACK_MODELS   more models to try, comma-separated, e.g. "gemini-3.5-flash-lite"
 *   GEMINI_TIMEOUT_MS        per request (default 30000; real answers with snippets took 17-19 s)
 *   GEMINI_RETRIES           extra tries per model when Gemini is busy: 429, 5xx, timeout (default 1, 0 = off)
 *   GEMINI_RETRY_DELAY_MS    wait before a retry when Google does not say how long (default 2000)
 *   GEMINI_RETRY_MAX_WAIT_MS longest wait we accept (default 10000); asked to wait longer (for example a daily
 *                            quota), we stop trying that model instead of hanging the CLI
 * A bad key or bad request (400/401/403) is never retried and no other model is tried: it would fail the same way.
 * A model that does not exist for this key (404) goes straight to the next model.
 */
async function callGeminiDetailed(apiKey, userPrompt, preferredModel = process.env.GEMINI_MODEL) {
    const cleanKey = (apiKey || "").trim();
    if (!cleanKey) {
        throw new Error("Missing GEMINI_API_KEY in environment or .env file.");
    }
    const timeoutMs = envNumber("GEMINI_TIMEOUT_MS", 30000);
    const retries = envCount("GEMINI_RETRIES", 1);
    const delayMs = envCount("GEMINI_RETRY_DELAY_MS", 2000);
    const maxWaitMs = envCount("GEMINI_RETRY_MAX_WAIT_MS", 10000);

    // The same answer schema Ollama gets (ADVICE_SCHEMA), so both tiers must answer in one shape.
    const body = (withSchema) => ({
        system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: {
            response_mime_type: "application/json",
            ...generationSettings(), // temperature and seed
            ...(withSchema ? { responseJsonSchema: ADVICE_SCHEMA } : {}),
        },
    });

    let lastError = null;
    let attempts = 0;
    for (const model of geminiModels(preferredModel)) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
        let withSchema = true;
        for (let attempt = 0; attempt <= retries; attempt++) {
            attempts++;
            let waitMs = delayMs;
            let res;
            try {
                res = await fetch(url, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "x-goog-api-key": cleanKey },
                    body: JSON.stringify(body(withSchema)),
                    signal: AbortSignal.timeout(timeoutMs),
                });
            } catch (err) {
                lastError =
                    err.name === "TimeoutError"
                        ? new Error(`Gemini request timed out (${timeoutMs} ms) for model '${model}'`)
                        : err;
                // Offline (no DNS, refused): retrying will not help. A dropped connection ("fetch failed") can.
                if (isUnreachable(err)) break;
                if (attempt < retries) await new Promise((r) => setTimeout(r, waitMs));
                continue;
            }

            if (res.ok) {
                const data = await res.json();
                const parsed = parseJsonSafe(geminiText(data));
                // modelVersion: "the model version used to generate the response" (Google), for the log.
                const modelVersion = data && typeof data.modelVersion === "string" ? data.modelVersion : null;
                if (isAdvice(parsed)) {
                    return { result: parsed, model, attempts, schemaEnforced: withSchema, modelVersion };
                }
                lastError = new Error(`answer from '${model}' did not match the expected shape`);
                if (attempt < retries) await new Promise((r) => setTimeout(r, waitMs));
                continue;
            }

            const errorText = await res.text();
            lastError = new Error(`Gemini API error (${res.status}) for model '${model}': ${errorText.slice(0, 160)}`);
            lastError.status = res.status;
            if (res.status === 404) break; // this model is not available for the key: next model
            if (res.status === 400 && withSchema && /schema/i.test(errorText)) {
                // An older model that rejects the answer schema: ask the same model again without it.
                withSchema = false;
                attempt--;
                continue;
            }
            if (res.status === 429 || res.status >= 500) {
                const asked = geminiRetryAfterMs(res, errorText);
                if (asked !== null && asked > maxWaitMs) break; // e.g. daily quota: do not wait minutes
                if (asked !== null) waitMs = asked;
                if (attempt < retries) await new Promise((r) => setTimeout(r, waitMs));
                continue;
            }
            lastError.attempts = attempts;
            throw lastError; // 400/401/403: bad key or bad request
        }
    }
    lastError = lastError || new Error("no Gemini model to try");
    lastError.attempts = attempts;
    throw lastError;
}

/** Old interface, kept for callers that only want the answer. */
async function callGemini(apiKey, userPrompt, preferredModel = process.env.GEMINI_MODEL) {
    return (await callGeminiDetailed(apiKey, userPrompt, preferredModel)).result;
}

/** OLLAMA_HOST is often written without a scheme (127.0.0.1:11434); fetch needs one. */
function ollamaBase(host) {
    const base = /^https?:\/\//i.test(host) ? host : `http://${host}`;
    return base.replace(/\/$/, "");
}

/**
 * Request fields that decide HOW Ollama loads the model. The warm-up and real questions must send the same values:
 * a different num_ctx makes Ollama load the model again.
 *   OLLAMA_NUM_CTX     context window; small GPUs should keep it small (for example 4096).
 *   OLLAMA_KEEP_ALIVE  how long the model stays in VRAM after a call, e.g. "30m" (Ollama's default is 5 minutes).
 */
function ollamaLoadFields() {
    const numCtx = envNumber("OLLAMA_NUM_CTX", 0);
    const raw = process.env.OLLAMA_KEEP_ALIVE;
    let keepAlive;
    if (raw !== undefined && String(raw).trim() !== "") {
        keepAlive = /^-?\d+$/.test(raw.trim()) ? Number(raw) : raw.trim(); // plain number = seconds
    }
    return {
        ...(keepAlive === undefined ? {} : { keep_alive: keepAlive }),
        options: { ...generationSettings(), ...(numCtx ? { num_ctx: numCtx } : {}) }, // temperature, seed, num_ctx
    };
}

/**
 * Call Local Ollama endpoint (/api/chat).
 *
 * Settings (all optional, read from the environment):
 *   OLLAMA_TIMEOUT_MS  default 60000. The first call loads the model into VRAM and can take 10+ seconds.
 *   OLLAMA_THINK       "false" turns off "thinking" for models that have it (faster, uses less context).
 *   OLLAMA_NUM_CTX, OLLAMA_KEEP_ALIVE: see ollamaLoadFields.
 */
async function callOllama(host = "http://127.0.0.1:11434", userPrompt, model = "llama3", stats = {}) {
    const url = `${ollamaBase(host)}/api/chat`;
    const timeoutMs = envNumber("OLLAMA_TIMEOUT_MS", 60000);
    const think = process.env.OLLAMA_THINK === "false" ? false : process.env.OLLAMA_THINK === "true" ? true : undefined;

    const body = {
        model,
        messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: userPrompt },
        ],
        format: ADVICE_SCHEMA,
        stream: false,
        ...(think === undefined ? {} : { think }),
        ...ollamaLoadFields(),
    };

    let res;
    try {
        res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (err) {
        if (err.name === "TimeoutError") {
            throw new Error(`Ollama request timed out (${timeoutMs} ms) for model '${model}'`);
        }
        throw err;
    }

    if (!res.ok) {
        const errorText = await res.text();
        const err = new Error(`Ollama error (${res.status}): ${errorText.slice(0, 160)}`);
        err.status = res.status; // lets the retry tell "model not found" (404) from "overloaded" (5xx)
        throw err;
    }

    const data = await res.json();
    // Time Ollama spent loading the model for this answer (0 when it was already loaded): kept apart from answer time.
    stats.loadMs = typeof data.load_duration === "number" ? Math.round(data.load_duration / 1e6) : 0;
    const rawText = data.message ? data.message.content : null;
    return parseJsonSafe(rawText);
}

/** Log text with secrets masked: the log must never hold a secret, not even one an AI wrote in its answer. */
function logText(s) {
    return typeof s === "string" ? maskSecrets(s).text : s;
}

/** Ollama models known to be in memory in this run (warm-up finished, or an answer came back): key "base model". */
const knownLoaded = new Set();

/**
 * Tell the caller what the client is doing, for a status line (options.onStatus(phase, detail)). Display only: never
 * awaited, never part of the request, the log line or PROMPT_ID, and a callback that throws never breaks a call.
 */
function notify(options, phase, detail) {
    if (typeof options.onStatus !== "function") return;
    try {
        options.onStatus(phase, detail);
    } catch {
        /* display only */
    }
}

/** Set after the first failed log write, so the warning is printed only once per run. */
let logWriteWarned = false;

/**
 * Append one line per AI call to LLM_LOG_FILE (if set). Used for the evaluation records:
 * provider is "ollama" or "gemini" for an AI answer, or "none" when no AI answered (the reason is in fallbackReason).
 */
function logCall(promptPayload, answer, model, startedAt, options = {}) {
    const file = process.env.LLM_LOG_FILE;
    if (!file) return;
    let payload = {};
    try {
        payload = JSON.parse(promptPayload) || {};
    } catch {
        /* payload is not JSON: leave rule and location null */
    }
    const fix = answer.fix || answer.repairSuggestion || {};
    const line = {
        at: new Date().toISOString(),
        promptId: PROMPT_ID,
        project: options.project || null,
        rule: payload.defectRule || null,
        location: logText(payloadLocation(payload)),
        provider: answer.provider,
        model: answer.provider === NO_AI ? null : model,
        // For Task Success Rate: which model gave this answer, or "model failed" when none did.
        answeredBy: answer.provider === NO_AI ? "model failed" : `${answer.provider}:${model}`,
        // Set on evaluation runs (--model): one model, no fallback, so a failure counts against that model.
        pinned: pinnedModel(),
        // Ollama only: "env" = OLLAMA_MODEL, "auto" = picked from the installed models (why: modelReason),
        // gpuPercent = share of the model Ollama had on the GPU after the answer (below 100 = partly on the CPU).
        modelSource: (answer.meta && answer.meta.modelSource) || null,
        modelReason: (answer.meta && answer.meta.modelReason) || null,
        gpuPercent: answer.meta && typeof answer.meta.gpuPercent === "number" ? answer.meta.gpuPercent : null,
        ms: answer.meta ? answer.meta.ms : Date.now() - startedAt,
        // Part of ms Ollama spent loading the model (the first answer of a run); 0 when it was already loaded.
        loadMs: (answer.meta && answer.meta.loadMs) || 0,
        attempts: (answer.meta && answer.meta.attempts) || null,
        waitedMs: (answer.meta && answer.meta.waitedMs) || 0,
        fallbackMs: (answer.meta && answer.meta.fallbackMs) || 0,
        // Reproducibility: the generation settings sent, and the exact model build (Ollama digest from /api/tags,
        // Gemini's modelVersion from the response). null when not known or no AI answered.
        temperature: answer.meta && typeof answer.meta.temperature === "number" ? answer.meta.temperature : null,
        seed: answer.meta && typeof answer.meta.seed === "number" ? answer.meta.seed : null,
        modelDigest: (answer.meta && answer.meta.modelDigest) || null,
        modelVersion: (answer.meta && answer.meta.modelVersion) || null,
        // Secrets masked in the snippets before they were sent (redact.js); 0 when there were none.
        maskedSecrets: (answer.meta && answer.meta.maskedSecrets) || 0,
        checks: answer.checks || null,
        fallbackReason: logText(answer.fallbackReason) || null,
        // No AI answered: why each wanted tier failed ({ tier, kind }), for counting failures per tier.
        unavailable: answer.unavailable || null,
        // The answer itself, so answers can be scored later against the answer key without running again.
        answer: {
            rootCause: logText(answer.rootCause) || null,
            explanation: logText(fix.explanation) || null,
            currentCode: typeof fix.currentCode === "string" ? logText(fix.currentCode) : null,
            recommendedCode: typeof fix.recommendedCode === "string" ? logText(fix.recommendedCode) : null,
            // Advice only: the AI's opinion on whether the finding is real (never used in Precision/Recall).
            isRealConflict: conflictVerdict(answer),
            conflictReason:
                conflictVerdict(answer) && answer.conflictReason ? logText(String(answer.conflictReason)) : null,
        },
    };
    appendLogLine(file, line);
}

/** Append one JSON line to the log. Logging must never break the CLI; a failed write is reported once per run. */
function appendLogLine(file, obj) {
    try {
        fs.appendFileSync(file, JSON.stringify(obj) + "\n");
    } catch (err) {
        // Logging must never break the CLI, but a lost evaluation log must not go unnoticed: say so once per run.
        if (!logWriteWarned) {
            logWriteWarned = true;
            console.warn(
                `[API Validator] could not write LLM_LOG_FILE (${file}): ${err.message} — AI answers are not being logged`,
            );
        }
    }
}

/**
 * A menu event in LLM_LOG_FILE, e.g. {"event":"no-longer-reported",...}. Not an AI call: every log reader must skip
 * lines that have "event" (they have no provider, model or answer).
 */
function logEvent(event) {
    const file = process.env.LLM_LOG_FILE;
    if (file) appendLogLine(file, event);
}

/**
 * "file:line" of the finding a payload is about, to match a log line with the answer key; null if unknown.
 * Always forward slashes (the answer key's form), whatever the operating system wrote.
 */
function payloadLocation(payload) {
    let location = null;
    if (payload.sourceSnippet && payload.sourceSnippet.file) {
        location = `${payload.sourceSnippet.file}:${payload.sourceSnippet.findingLine}`;
    } else if (payload.sourceLocation) {
        location = payload.sourceLocation;
    } else if (payload.client && payload.client.sourceFile) {
        location = `${payload.client.sourceFile}:${payload.client.line}`;
    }
    return location ? String(location).replace(/\\/g, "/") : null;
}

/**
 * One call at a time per provider ("lane"), with a minimum gap between the end of one call and the start of the next:
 *   ollama  LLM_MIN_INTERVAL_MS (default 0), so a 6 GB GPU is not hit back to back (for example by "all")
 *   gemini  GEMINI_MIN_INTERVAL_MS (default 0); about 4000 keeps the free tier under its requests-per-minute limit
 * Resolves to { value, waitedMs }, where waitedMs is how long this call waited for its turn.
 */
const LANE_INTERVAL_ENV = { ollama: "LLM_MIN_INTERVAL_MS", gemini: "GEMINI_MIN_INTERVAL_MS" };
const lanes = {};
function paced(name, fn) {
    const lane = (lanes[name] = lanes[name] || { queue: Promise.resolve(), lastEnded: 0 });
    const run = lane.queue.then(async () => {
        const wait = lane.lastEnded + envCount(LANE_INTERVAL_ENV[name] || "LLM_MIN_INTERVAL_MS", 0) - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        try {
            return { value: await fn(), waitedMs: Math.max(0, wait) };
        } finally {
            lane.lastEnded = Date.now();
        }
    });
    lane.queue = run.catch(() => {});
    return run;
}

/**
 * True when the request never reached Ollama (not running, wrong host name, or a port fetch blocks such as :1).
 * Retrying cannot help, so the caller goes straight to the next tier.
 */
const UNREACHABLE_CODES = ["ECONNREFUSED", "ENOTFOUND"];
function isUnreachable(err) {
    const cause = err && err.cause;
    if (!cause) return false;
    if (UNREACHABLE_CODES.includes(cause.code) || cause.message === "bad port") return true;
    return Array.isArray(cause.errors) && cause.errors.some((e) => e && UNREACHABLE_CODES.includes(e.code));
}

/**
 * Call Ollama, and retry when it is overloaded: timeout, HTTP 5xx, or an answer in the wrong shape.
 * Never retries when Ollama cannot be reached (see isUnreachable) or answers 4xx (for example "model not found").
 *   OLLAMA_RETRIES         extra tries after the first one (default 1, 0 turns retrying off)
 *   OLLAMA_RETRY_DELAY_MS  wait before each retry (default 2000)
 * Resolves to { result, attempts }. On failure the thrown error carries `attempts`.
 */
async function callOllamaWithRetry(host, userPrompt, model) {
    const retries = envCount("OLLAMA_RETRIES", 1);
    const delayMs = envCount("OLLAMA_RETRY_DELAY_MS", 2000);
    let lastError = null;
    let attempt = 0;
    while (attempt <= retries) {
        attempt++;
        try {
            const stats = {};
            const result = await callOllama(host, userPrompt, model, stats);
            if (isAdvice(result)) return { result, attempts: attempt, loadMs: stats.loadMs || 0 };
            lastError = new Error("answer did not match the expected shape");
        } catch (err) {
            lastError = err;
            if (isUnreachable(err) || (err.status >= 400 && err.status < 500)) break;
        }
        if (attempt <= retries) await new Promise((r) => setTimeout(r, delayMs));
    }
    lastError.attempts = attempt;
    throw lastError;
}

/** Providers whose answers get checkAdvice: both AI tiers, so local and cloud answers are judged the same way. */
const CHECKED_PROVIDERS = ["ollama", "gemini"];
const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();

/**
 * Make a quoted line comparable with the source. Models often escape quotes (\"), wrap the line in quotes, or add a
 * trailing ; , or quote: none of that means the code was invented, so it must not count as "not found".
 */
function comparableQuote(s) {
    return squash(unescapeQuotes(s))
        .replace(/^["'`]+/, "")
        .replace(/["'`;,]+$/, "")
        .trim();
}

/**
 * Quick automatic checks on an AI answer. They flag obviously bad answers; they do not prove a good one.
 *   quotedCodeFound  the answer's currentCode appears in the real source lines (false = probably invented)
 *   quotedIn         which file the quote was found in (the finding's file or the Express handler's), else null
 *   onTopic          the answer mentions at least one name from the finding (false = probably about something else)
 *   changesCode      the suggested code differs from the current code (false = the "fix" changes nothing)
 * With `facts` about the scanned project (verify.projectFacts):
 *   unknownSchemaNames  table/column names in the fix's SQL that the schema does not have ([] = all known)
 *   ormSuggested        ORMs named in the fix (the tool's scope is raw pg); [] = none
 *   unknownPackages     packages the fix requires/imports that no package.json lists ([] = all known)
 * Each is null when it cannot be checked (no snippet, nothing quoted, no names in the finding, no SQL, no schema,
 * no package.json).
 */
function checkAdvice(answer, payloadJson, terms, facts) {
    const fix = answer.fix || {};
    const current = comparableQuote(fix.currentCode);
    const recommended = comparableQuote(fix.recommendedCode);
    // The quote may come from the finding's own lines (sourceSnippet) or the Express handler (serverSnippet).
    const snippets = [];
    try {
        const p = JSON.parse(payloadJson);
        for (const s of [p.sourceSnippet, p.serverSnippet]) {
            if (s && Array.isArray(s.lines)) {
                snippets.push({ file: s.file || null, text: squash(unescapeQuotes(s.lines.join(" "))) });
            }
        }
    } catch {
        /* not JSON: nothing to compare with */
    }
    const quotedIn = current ? snippets.find((s) => s.text.includes(current)) : undefined;
    const text = `${answer.rootCause || ""} ${fix.explanation || ""} ${fix.recommendedCode || ""}`.toLowerCase();
    return {
        quotedCodeFound: current && snippets.length ? Boolean(quotedIn) : null,
        quotedIn: quotedIn ? quotedIn.file : null,
        onTopic: terms && terms.length ? terms.some((t) => text.includes(String(t).toLowerCase())) : null,
        changesCode: current || recommended ? current !== recommended : null,
        unknownSchemaNames: unknownSchemaNames(fix.recommendedCode, facts),
        ormSuggested: ormMentions(`${fix.explanation || ""} ${fix.recommendedCode || ""}`),
        unknownPackages: unknownPackages(fix.recommendedCode, facts),
    };
}

/**
 * Who answered and how long it took (shown in the terminal and logged). `model` is the model that was asked for.
 * `startedAt` is when THIS tier was asked, so `ms` is only the answering tier's own time. Time spent on tiers that
 * failed before it (for example a 15 s Gemini timeout) goes in `fallbackMs`.
 * `ms` also leaves out the pacing wait (`waitedMs`): that pause is added by the tool, not spent by the model.
 */
function withMeta(answer, model, startedAt, extra = {}) {
    const ms = Date.now() - startedAt - (extra.waitedMs || 0);
    const pinned = pinnedModel();
    return {
        ...answer,
        meta: { provider: answer.provider, model: model || null, ms, ...(pinned ? { pinned } : {}), ...extra },
    };
}

/** The placeholder in .env.example: a copied but unedited .env must not send a fake key to Google on every call. */
const GEMINI_KEY_PLACEHOLDER = "your_gemini_api_key_here";
const OLLAMA_DEFAULT_HOST = "http://127.0.0.1:11434";

/**
 * Provider choice and the Ollama host/model. Shared by queryAiAdvisor and warmUpOllama, so both follow one rule.
 * Ollama is tried at OLLAMA_HOST, else at Ollama's default address, so a machine with Ollama installed needs no
 * setup. OLLAMA_HOST=off (or none / false) turns Ollama off.
 */
function ollamaSettings(options = {}) {
    const provider = String(process.env.LLM_PROVIDER || options.provider || "auto").toLowerCase();
    const configured = String(process.env.OLLAMA_HOST || options.ollamaHost || "").trim();
    const host = /^(off|none|false|0)$/i.test(configured) ? undefined : configured || OLLAMA_DEFAULT_HOST;
    const model = options.ollamaModel || process.env.OLLAMA_MODEL || options.model;
    return { provider, host, model };
}

/**
 * Start loading the Ollama model into VRAM without asking anything (an empty /api/generate request), so the first
 * real question is not slowed down by the ~10 s load. Runs whenever Ollama would be tried: LLM_PROVIDER=ollama or
 * auto, unless OLLAMA_HOST=off. Ollama is the first tier, so its first answer should be quick.
 * Without OLLAMA_MODEL the model is picked first (ollama-models.js); questions reuse that same pick.
 * Errors are ignored: if Ollama is off, the real question reports it. Returns { cancel } so the CLI never waits for it.
 */
function warmUpOllama(options = {}) {
    const { provider, host, model } = ollamaSettings(options);
    if (provider === "gemini" || !host) return { started: false, cancel() {} };
    const controller = new AbortController();
    const base = ollamaBase(host);
    resolveModel(base, model)
        .then((chosen) => {
            if (controller.signal.aborted) return undefined;
            return fetch(`${base}/api/generate`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ model: chosen.model, ...ollamaLoadFields() }),
                signal: controller.signal,
            }).then((res) => {
                if (res.ok) knownLoaded.add(`${base} ${chosen.model}`); // Ollama answers once the model is loaded
            });
        })
        .catch(() => {
            /* warm-up is best effort */
        });
    return { started: true, cancel: () => controller.abort() };
}

/**
 * Unified dispatch: local Ollama, then Gemini.
 *
 * Provider choice (LLM_PROVIDER, or options.provider):
 *   auto (default)  Ollama (local, first), then Gemini if a key is set.
 *   ollama          Only Ollama.
 *   gemini          Only Gemini.
 * Ollama's address is OLLAMA_HOST, else http://127.0.0.1:11434. OLLAMA_HOST=off skips Ollama.
 * GEMINI_API_KEY empty or still the .env.example placeholder: Gemini is skipped.
 *
 * Models: options.geminiModel / options.ollamaModel, then OLLAMA_MODEL for Ollama,
 * then options.model (kept for compatibility), then the defaults.
 *
 * When no AI answers, the result is { provider: "none", fallbackReason, meta }: no cause and no fix, so nothing can be
 * mistaken for advice. The finding itself is unaffected.
 */
async function queryAiAdvisor(promptPayload, options = {}) {
    const startedAt = Date.now();
    const { provider, host: ollamaHost, model: ollamaModel } = ollamaSettings(options);
    const rawKey = String(process.env.GEMINI_API_KEY || options.geminiKey || "").trim();
    const geminiKey = rawKey && rawKey !== GEMINI_KEY_PLACEHOLDER ? rawKey : "";
    const geminiModel = options.geminiModel || options.model;
    const failures = [];
    // Secrets the caller masked in the snippets (withSourceSnippet): shown under the AI header and logged.
    const masked = options.maskedSecrets > 0 ? { maskedSecrets: options.maskedSecrets } : {};
    // Why each wanted tier could not answer, as { tier, kind } (see hints.js): drives the "what to do" lines.
    const unavailable = [];
    if (provider !== "gemini" && !ollamaHost) unavailable.push({ tier: "ollama", kind: "off" });

    // 1. Local model first: on the machine, no quota, and the code never leaves it. If Ollama is not installed the
    //    connection is refused at once, so this costs nothing on machines without it.
    if (provider !== "gemini" && ollamaHost) {
        const ollamaStartedAt = Date.now();
        const base = ollamaBase(ollamaHost);
        let chosen = null;
        try {
            // OLLAMA_MODEL if set, else the installed model that best fits this machine (see ollama-models.js).
            chosen = await resolveModel(base, ollamaModel);
            const model = chosen.model;
            notify(options, "asking", { provider: "ollama", model });
            // Known from this run only (no extra request): the warm-up has not finished and no answer came back yet.
            if (!knownLoaded.has(`${base} ${model}`)) notify(options, "loading", { model });
            const { value, waitedMs } = await paced("ollama", () =>
                callOllamaWithRetry(ollamaHost, promptPayload, model),
            );
            knownLoaded.add(`${base} ${model}`);
            const answer = withMeta({ ...value.result, provider: "ollama" }, model, ollamaStartedAt, {
                attempts: value.attempts,
                waitedMs,
                loadMs: value.loadMs,
                fallbackMs: ollamaStartedAt - startedAt,
                modelSource: chosen.source,
                ...(chosen.reason ? { modelReason: chosen.reason } : {}),
                ...masked,
                ...generationSettings(), // what was sent: temperature and seed
            });
            // Measured after the answer, so it is not counted in ms: below 100 means part of it ran on the CPU.
            const gpuPercent = await checkGpuShare(base, model);
            if (gpuPercent !== null) answer.meta.gpuPercent = gpuPercent;
            // Which exact build of the model answered (read once per run, after the answer).
            const digest = await modelDigest(base, model);
            if (digest) answer.meta.modelDigest = digest;
            if (CHECKED_PROVIDERS.includes("ollama")) {
                notify(options, "checking");
                answer.checks = checkAdvice(answer, promptPayload, options.checkTerms, options.facts);
            }
            logCall(promptPayload, answer, model, startedAt, options);
            return answer;
        } catch (err) {
            const tries = err.attempts > 1 ? ` (after ${err.attempts} tries)` : "";
            let hint = "";
            if (err.status === 404 && chosen && chosen.source === "env") {
                // OLLAMA_MODEL is not installed: say what is, never switch models silently.
                const names = await installedNames(base);
                hint = names.length
                    ? ` — installed: ${names.join(", ")} (set OLLAMA_MODEL to one, or leave it unset to auto-pick)`
                    : " — no models installed (ollama pull <model>)";
            }
            failures.push(`Ollama: ${err.message}${tries}${hint}`);
            unavailable.push(classifyFailure("ollama", err, { isUnreachable, model: chosen && chosen.model }));
            console.warn(`[API Validator] Ollama call failed: ${err.message}. Falling back...`);
            if (provider !== "ollama" && geminiKey) {
                notify(options, "fallback", { from: "ollama", to: "gemini", reason: err.message });
            }
        }
    }

    // 2. Gemini (cloud) when a key is set: the backup when the local model is missing or fails
    if (provider !== "ollama" && geminiKey) {
        const geminiStartedAt = Date.now();
        notify(options, "asking", { provider: "gemini", model: geminiModels(geminiModel)[0] });
        try {
            const { value, waitedMs } = await paced("gemini", () =>
                callGeminiDetailed(geminiKey, promptPayload, geminiModel),
            );
            const { result, model, attempts, schemaEnforced, modelVersion } = value;
            // `model` is the model that answered (it can be a fallback model), not the one asked for.
            const answer = withMeta({ ...result, provider: "gemini" }, model, geminiStartedAt, {
                attempts,
                waitedMs,
                fallbackMs: geminiStartedAt - startedAt,
                ...(schemaEnforced ? {} : { schemaEnforced: false }),
                ...masked,
                ...generationSettings(), // what was sent: temperature and seed
                ...(modelVersion ? { modelVersion } : {}),
            });
            if (CHECKED_PROVIDERS.includes("gemini")) {
                notify(options, "checking");
                answer.checks = checkAdvice(answer, promptPayload, options.checkTerms, options.facts);
            }
            logCall(promptPayload, answer, model, startedAt, options);
            return answer;
        } catch (err) {
            const tries = err.attempts > 1 ? ` (after ${err.attempts} tries)` : "";
            failures.push(`Gemini: ${err.message}${tries}`);
            unavailable.push(classifyFailure("gemini", err, { isUnreachable }));
            console.warn(`[API Validator] Gemini call failed: ${err.message}. Falling back...`);
        }
    } else if (provider !== "ollama") {
        unavailable.push({ tier: "gemini", kind: "no-key" });
    }

    // 3. No AI answered. Degrade gracefully (TRD D4) without inventing advice: the finding itself is always shown, and
    //    `unavailable` lets the terminal say why, how to get an AI answer, and what to check by hand (hints.js).
    const noAnswerAt = Date.now();
    const answer = withMeta(
        {
            provider: NO_AI,
            fallbackReason: failures.length ? failures.join(" | ") : "no AI provider configured",
            unavailable,
        },
        null,
        noAnswerAt,
        // providerMode and geminiConfigured let the terminal suggest the tiers that could answer next time.
        {
            fallbackMs: noAnswerAt - startedAt,
            providerMode: provider,
            geminiConfigured: Boolean(geminiKey),
            ...masked,
        },
    );
    logCall(promptPayload, answer, null, startedAt, options);
    return answer;
}

/** True when GEMINI_API_KEY holds a real key (not empty, not the .env.example placeholder). */
function geminiKeyConfigured() {
    const raw = String(process.env.GEMINI_API_KEY || "").trim();
    return Boolean(raw) && raw !== GEMINI_KEY_PLACEHOLDER;
}

module.exports = {
    queryAiAdvisor,
    geminiKeyConfigured,
    callGemini,
    callOllama,
    checkAdvice,
    warmUpOllama,
    logEvent,
    PROMPT_ID,
    promptIdOf,
    GENERATION_DEFAULTS,
};
