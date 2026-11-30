"use strict";
/**
 * src/ai/ollama-models.js — choose which installed Ollama model to use when OLLAMA_MODEL is not set, and check after
 * an answer how much of the model really ran on the GPU.
 *
 * Rule ("safe and optimized"), in order:
 *   1. OLLAMA_MODEL (or a model passed in options) is always used as given. Nothing below runs.
 *   2. Candidates: installed chat models (embedding models skipped), at least 1B parameters (tiny models give weak
 *      answers), at most OLLAMA_AUTO_MAX_PARAMS_B (default 8: bigger models are slow on a laptop). If a filter leaves
 *      nothing, it is dropped rather than leaving no model at all.
 *   3. A candidate already loaded fully on the GPU is used: it is known to fit and needs no reload.
 *   4. With a GPU memory reading: the largest candidate that fits (model file x 1.2 + 0.5 GB for the context) is
 *      used (no underload). If none fits, the smallest is used and flagged (overload warning).
 *   5. Without a reading (no NVIDIA GPU, or nvidia-smi missing): the smallest candidate, the safe choice on a CPU.
 * The estimate can be off; checkGpuShare measures the truth from Ollama after the first answer.
 *
 * Settings:
 *   OLLAMA_AUTO_MAX_PARAMS_B  largest model size auto may pick, in billions of parameters (default 8)
 *   OLLAMA_GPU_MEMORY_MB      GPU memory the model may use, in MB, for GPUs nvidia-smi cannot read (AMD, Intel,
 *                             Apple). 0 means "no GPU". When set, nvidia-smi is not run.
 */

const { execFile } = require("child_process");

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const MIN_PARAMS_B = 1;
const CONTEXT_OVERHEAD = 0.5 * GB;
const SIZE_FACTOR = 1.2;

/** "4.2B" -> 4.2, "567M" -> 0.567, unknown -> null. */
function paramsB(model) {
    const raw = String((model.details && model.details.parameter_size) || "").trim();
    const m = /^([\d.]+)\s*([KMBT])?$/i.exec(raw);
    if (!m) return null;
    const scale = { K: 1e-6, M: 1e-3, B: 1, T: 1e3 }[(m[2] || "B").toUpperCase()];
    return Number(m[1]) * scale;
}

/** Embedding models cannot answer questions (nomic-embed-text, mxbai-embed-large, bge-m3, ...). */
function isEmbedding(model) {
    const d = model.details || {};
    const families = [d.family, ...(Array.isArray(d.families) ? d.families : [])].map((f) => String(f || ""));
    return /embed/i.test(model.name || "") || families.some((f) => /bert/i.test(f));
}

/** Memory a model needs to run fully on the GPU, roughly: its file plus room for the context window. */
function neededBytes(model) {
    return (model.size || 0) * SIZE_FACTOR + CONTEXT_OVERHEAD;
}

const gb = (bytes) => (bytes / GB).toFixed(1);
const bySize = (a, b) => (a.size || 0) - (b.size || 0);

/** Same model? Ollama lists "llama3:latest" for a model pulled as "llama3". */
function sameModel(a, b) {
    const norm = (n) => String(n || "").replace(/:latest$/, "");
    return norm(a) === norm(b);
}

/**
 * Pure choice (no I/O), so it can be tested with any machine:
 *   installed  /api/tags models: [{ name, size, details: { parameter_size, family } }]
 *   loaded     /api/ps models:   [{ name, size, size_vram }]
 *   gpuFreeBytes  free GPU memory, or null when it cannot be read (0 = no GPU)
 *   maxParamsB    upper size limit
 * Returns { model, reason, fits } or throws when there is no chat model at all.
 */
function pickModel({ installed = [], loaded = [], gpuFreeBytes = null, maxParamsB = 8 }) {
    const chat = installed.filter((m) => m && m.name && !isEmbedding(m));
    if (!chat.length) {
        const why = installed.length ? "only embedding models are installed" : "no models are installed";
        throw new Error(`Ollama: ${why}. Install a chat model, for example: ollama pull qwen3.5:4b`);
    }
    const notTiny = chat.filter((m) => paramsB(m) === null || paramsB(m) >= MIN_PARAMS_B);
    const pool1 = notTiny.length ? notTiny : chat;
    const capped = pool1.filter((m) => paramsB(m) === null || paramsB(m) <= maxParamsB);
    const pool = (capped.length ? capped : pool1).slice().sort(bySize);

    if (pool.length === 1) return { model: pool[0].name, reason: "only suitable model installed", fits: null };

    const onGpu = loaded.find(
        (l) => l.size > 0 && l.size_vram >= l.size && pool.some((m) => sameModel(m.name, l.name)),
    );
    if (onGpu) {
        const m = pool.find((p) => sameModel(p.name, onGpu.name));
        return { model: m.name, reason: "already loaded on the GPU", fits: true };
    }

    if (!(gpuFreeBytes > 0)) {
        const why = gpuFreeBytes === 0 ? "no GPU" : "GPU memory unknown";
        return { model: pool[0].name, reason: `${why}: smallest model`, fits: null };
    }
    // Ollama unloads idle models to make room, so memory they hold counts as available.
    const budget = gpuFreeBytes + loaded.reduce((sum, l) => sum + (l.size_vram || 0), 0);
    const fitting = pool.filter((m) => neededBytes(m) <= budget);
    if (fitting.length) {
        const m = fitting[fitting.length - 1];
        return { model: m.name, reason: `largest that fits ${gb(budget)} GB free VRAM`, fits: true };
    }
    return { model: pool[0].name, reason: `smallest; none fits ${gb(budget)} GB free VRAM`, fits: false };
}

/** GET an Ollama endpoint and return its "models" list. Errors keep their cause (to tell "not running"). */
async function listModels(base, endpoint) {
    const res = await fetch(`${base}${endpoint}`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`Ollama ${endpoint} answered ${res.status}`);
    const data = await res.json();
    return Array.isArray(data && data.models) ? data.models : [];
}

/** Free memory of the emptiest NVIDIA GPU in bytes, or null when it cannot be read (no NVIDIA GPU, no driver tool). */
function nvidiaFreeBytes() {
    return new Promise((resolve) => {
        execFile(
            "nvidia-smi",
            ["--query-gpu=memory.free", "--format=csv,noheader,nounits"],
            { timeout: 3000, windowsHide: true },
            (err, stdout) => {
                if (err) return resolve(null);
                const free = String(stdout)
                    .split(/\r?\n/)
                    .map((l) => Number(l.trim()))
                    .filter((n) => Number.isFinite(n) && n >= 0);
                resolve(free.length ? Math.max(...free) * MB : null);
            },
        );
    });
}

/** GPU memory from OLLAMA_GPU_MEMORY_MB when set (also for tests), else nvidia-smi. */
async function gpuFreeBytes() {
    const raw = process.env.OLLAMA_GPU_MEMORY_MB;
    if (raw !== undefined && String(raw).trim() !== "") {
        const n = Number(raw);
        if (Number.isFinite(n) && n >= 0) return n * MB;
    }
    return nvidiaFreeBytes();
}

function maxParams() {
    const n = Number(process.env.OLLAMA_AUTO_MAX_PARAMS_B);
    return Number.isFinite(n) && n > 0 ? n : 8;
}

/** One choice per Ollama address per run: the warm-up and every question then use the same model. */
const cache = new Map();

/**
 * The model to ask: { model, source: "env" | "auto", reason, fits }.
 * `configured` (OLLAMA_MODEL or an option) wins and is used without any request.
 */
function resolveModel(base, configured) {
    if (configured) return Promise.resolve({ model: configured, source: "env", reason: null, fits: null });
    if (!cache.has(base)) {
        const pending = (async () => {
            const installed = await listModels(base, "/api/tags");
            const loaded = await listModels(base, "/api/ps").catch(() => []);
            // Only read the GPU when there is a real choice to make (nvidia-smi takes a moment).
            const chat = installed.filter((m) => m && m.name && !isEmbedding(m));
            const gpu = chat.length > 1 ? await gpuFreeBytes() : null;
            const pick = pickModel({ installed, loaded, gpuFreeBytes: gpu, maxParamsB: maxParams() });
            return { ...pick, source: "auto" };
        })();
        cache.set(base, pending);
        pending.catch(() => cache.delete(base)); // a failed look-up (Ollama off) is tried again next time
    }
    return cache.get(base);
}

/** Installed model names, for an error message when OLLAMA_MODEL is not installed. [] if they cannot be listed. */
async function installedNames(base) {
    try {
        return (await listModels(base, "/api/tags")).map((m) => m.name).filter(Boolean);
    } catch {
        return [];
    }
}

/**
 * After an answer: how much of the model is on the GPU, 0-100, from Ollama's own /api/ps (works on any GPU vendor).
 * 100 = all on the GPU; less = part runs on the CPU, which is slow (overload). null when it cannot be read.
 */
async function checkGpuShare(base, model) {
    try {
        const loaded = await listModels(base, "/api/ps");
        const entry = loaded.find((l) => sameModel(l.name, model) || sameModel(l.model, model));
        if (!entry || !(entry.size > 0)) return null;
        return Math.min(100, Math.round(((entry.size_vram || 0) / entry.size) * 100));
    } catch {
        return null;
    }
}

/** One digest look-up per Ollama address and model per run: the installed build does not change during a run. */
const digestCache = new Map();

/**
 * The installed model's digest from /api/tags (e.g. "d8b0f5e9..."): which exact build answered, for the evaluation
 * log (a model re-pulled under the same name gets a new digest). Read once per run; null when it cannot be read.
 */
function modelDigest(base, model) {
    const key = `${base} ${model}`;
    if (!digestCache.has(key)) {
        const pending = listModels(base, "/api/tags")
            .then((installed) => {
                const entry = installed.find((m) => sameModel(m.name, model) || sameModel(m.model, model));
                return entry && entry.digest ? String(entry.digest) : null;
            })
            .catch(() => {
                digestCache.delete(key); // Ollama did not answer: try again on the next answer
                return null;
            });
        digestCache.set(key, pending);
    }
    return digestCache.get(key);
}

function resetModelCache() {
    cache.clear();
    digestCache.clear();
}

module.exports = {
    pickModel,
    resolveModel,
    installedNames,
    checkGpuShare,
    modelDigest,
    resetModelCache,
    paramsB,
    isEmbedding,
};
