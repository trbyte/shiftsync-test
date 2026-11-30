"use strict";
/**
 * src/ai/hints.js — what to tell the person when no AI answered (TRD D4: degrade gracefully).
 *
 * Instead of an empty AI section, the terminal shows:
 *   Why            a short reason per AI tier that was wanted (classifyFailure)
 *   To get an AI answer   concrete steps for exactly that reason, then "select the issue again" (howToGetAi)
 *   Check it yourself     a one-line manual check for the finding's rule (selfCheck). It is a checklist, not advice:
 *                         nothing here pretends to be an AI answer or a diagnosis.
 */

const SUGGESTED_MODEL = "qwen3.5:4b";

/**
 * Turn an error from one tier into { tier, kind, model? }.
 *   ollama: off | not-running | no-models | model-missing | timeout | busy | bad-answer | error
 *   gemini: no-key | quota | bad-key | busy | timeout | offline | bad-answer | error
 */
function classifyFailure(tier, err, { isUnreachable = () => false, model = null } = {}) {
    const message = String((err && err.message) || "");
    const status = err && err.status;
    const result = (kind) => ({ tier, kind, ...(model ? { model } : {}) });
    if (isUnreachable(err)) return result(tier === "ollama" ? "not-running" : "offline");
    if (/timed out/i.test(message)) return result("timeout");
    if (/expected shape/i.test(message)) return result("bad-answer");
    if (tier === "ollama") {
        if (/no models are installed|only embedding models/i.test(message)) return result("no-models");
        if (status === 404) return result("model-missing");
        if (status >= 500) return result("busy");
        if (/fetch failed/i.test(message)) return result("not-running");
        return result("error");
    }
    if (status === 429) return result(/quota/i.test(message) ? "quota" : "busy");
    if (status === 400 || status === 401 || status === 403) return result("bad-key");
    if (status >= 500) return result("busy");
    if (/fetch failed/i.test(message)) return result("offline");
    return result("error");
}

/** Short reason for the "Why" line. */
function reasonText({ tier, kind, model }) {
    const reasons = {
        ollama: {
            off: "local model turned off (OLLAMA_HOST=off)",
            "not-running": "Ollama is not running",
            "no-models": "no Ollama model is installed",
            "model-missing": `model '${model || "?"}' is not installed`,
            timeout: "the local model took too long",
            busy: "Ollama returned an error",
            "bad-answer": "the local model's answer was unusable",
            error: "the local model failed",
        },
        gemini: {
            "no-key": "no Gemini key set",
            quota: "Gemini's free daily quota is used up",
            "bad-key": "Gemini rejected the API key",
            busy: "Gemini is busy",
            timeout: "Gemini took too long",
            offline: "no internet connection",
            "bad-answer": "Gemini's answer was unusable",
            error: "Gemini failed",
        },
    };
    return (reasons[tier] && reasons[tier][kind]) || `${tier} failed`;
}

/** Steps for one failure. */
function stepFor({ tier, kind, model }) {
    if (tier === "ollama") {
        switch (kind) {
            case "off":
                return "Turn the local model on: remove OLLAMA_HOST=off from .env.";
            case "not-running":
                return `Start Ollama (open the Ollama app, or run: ollama serve). Not installed? Get it from https://ollama.com, then run: ollama pull ${SUGGESTED_MODEL}`;
            case "no-models":
                return `Download a model: ollama pull ${SUGGESTED_MODEL} (about 3 GB, fits a 6 GB GPU).`;
            case "model-missing":
                return `Download it (ollama pull ${model || "<model>"}), or remove OLLAMA_MODEL from .env to use a model you have.`;
            case "timeout":
                return "The local model is slow on this machine: raise OLLAMA_TIMEOUT_MS, or set OLLAMA_MODEL to a smaller model.";
            default:
                return "The local model failed this time; it usually works on a second try.";
        }
    }
    switch (kind) {
        case "no-key":
            return "Add GEMINI_API_KEY to .env for the cloud backup (free key: https://aistudio.google.com/app/apikey). It sends short code excerpts to Google.";
        case "quota":
            return "Gemini's free quota resets daily: try again later, or use the local model (no quota).";
        case "bad-key":
            return "Check GEMINI_API_KEY in .env: Google rejected it (mistyped, revoked, or the API is not enabled).";
        case "offline":
            return "You seem to be offline: the local model (Ollama) works without internet.";
        case "busy":
        case "timeout":
            return "Gemini is overloaded right now: wait a minute.";
        default:
            return "Gemini failed this time; it usually works on a second try.";
    }
}

/**
 * The "To get an AI answer" list. Only tiers the person wanted (LLM_PROVIDER) get steps; when one tier was chosen on
 * purpose and failed, the other is offered once as an option, never pushed.
 */
function howToGetAi(unavailable, providerMode, pinned = null) {
    const steps = (unavailable || []).map(stepFor);
    if (pinned) {
        // Evaluation run: never suggest another model; the failure is part of this model's result.
        steps.push(`This run is pinned to ${pinned}: the failure is logged as "model failed" for that model.`);
        steps.push("Then select this issue again: the same model is asked again.");
        return [...new Set(steps)];
    }
    if (providerMode === "gemini") {
        steps.push("Or use the local model instead: set LLM_PROVIDER=auto (no key, works offline).");
    }
    if (providerMode === "ollama" && (unavailable || []).some((u) => u.kind !== "off")) {
        steps.push("Or allow the cloud backup: set LLM_PROVIDER=auto and add GEMINI_API_KEY to .env.");
    }
    steps.push("Then select this issue again: the AI is asked again.");
    return [...new Set(steps)];
}

/** One-line manual check per rule: what a person can verify right now without any AI. */
const SELF_CHECKS = {
    "CR-1": "Find the Express route for this method and path (include app.use prefixes); fix the URL or add the route.",
    "CR-2": "Use an HTTP method the route accepts (shown above), or add a route for this method.",
    "CR-3": "Compare the path segments with the backend route shown above; add, remove or move the parameter.",
    "CR-4": "Compare the keys sent in the request body with what the handler reads from req.body.",
    "CR-5": "Compare the fields read from the response with what the handler sends in res.json().",
    "DR-1": "Check the table name against your schema file; fix the name or create the table in a migration.",
    "DR-2": "Check the column name against the table in your schema file.",
    "DR-3": "Check the value's type against the column type in your schema (a UUID column needs a UUID, a number column a number).",
    "DR-4": "Add the NOT NULL column to the INSERT, or give it a DEFAULT in the schema.",
    "XR-1": "Follow the field from the React call through the Express handler to the SQL query and compare the names.",
};

function selfCheck(finding) {
    if (!finding || !finding.rule) return null;
    const base = SELF_CHECKS[finding.rule];
    if (!base) return null;
    if (finding.rule === "DR-2" && finding.suggestion) {
        return `${base} The closest existing column is '${finding.suggestion}' (see "Did you mean" above).`;
    }
    return base;
}

module.exports = { classifyFailure, reasonText, howToGetAi, selfCheck, SELF_CHECKS };
