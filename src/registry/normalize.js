"use strict";
/**
 * Normalization — two tiers (TRD §7, decision D5).
 *
 * Tier 1  matchKey()  strict. THE ONLY TIER THAT FIRES A CONFLICT.
 * Tier 2  canon()     loose.  Suggestions + heuristic rules ONLY.
 *
 * The single most important behaviour in this module: matchKey lowercases
 * but does NOT strip delimiters, mirroring PostgreSQL's identifier folding.
 * Stripping delimiters would make fullname == full_name and report
 * "no conflict" on a query Postgres rejects at runtime — a false negative
 * on the exact failure class this thesis targets.
 */

/**
 * Tier 1 — match key. Lowercase, delimiters preserved, exact compare.
 * Applies to UNQUOTED identifiers only (quoted identifiers: TRD §3.2, out of scope).
 *
 *   matchKey('full_name') === 'full_name'
 *   matchKey('fullName')  === 'fullname'   // Postgres folds case
 *   matchKey('fullname')  !== matchKey('full_name')  -> DR-2 fires (correct)
 */
function matchKey(identifier) {
    if (identifier === null || identifier === undefined) return "";
    return String(identifier).toLowerCase();
}

/**
 * Tier 2 — canonical tokens. Split across case and delimiter boundaries,
 * lowercased, with an optional plural fold. NEVER fires a conflict.
 *
 *   canon('user_id') -> ['user','id']
 *   canon('userId')  -> ['user','id']
 *   canon('UserID')  -> ['user','id']
 *   canon('users', { plural: true }) -> ['user']
 */
function canon(identifier, opts = {}) {
    if (identifier === null || identifier === undefined) return [];
    let s = String(identifier);

    // Insert boundaries: camelCase and acronym-to-word transitions.
    s = s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");

    let tokens = s
        .split(/[\s_\-.]+/)
        .filter(Boolean)
        .map((t) => t.toLowerCase());

    if (opts.plural) tokens = tokens.map(foldPlural);
    return tokens;
}

function foldPlural(token) {
    if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) {
        return token.slice(0, -1);
    }
    return token;
}

/**
 * Jaro similarity.
 */
function jaro(a, b) {
    if (a === b) return 1;
    const la = a.length;
    const lb = b.length;
    if (la === 0 || lb === 0) return 0;

    const window = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
    const aMatched = new Array(la).fill(false);
    const bMatched = new Array(lb).fill(false);
    let matches = 0;

    for (let i = 0; i < la; i++) {
        const start = Math.max(0, i - window);
        const end = Math.min(i + window + 1, lb);
        for (let j = start; j < end; j++) {
            if (bMatched[j] || a[i] !== b[j]) continue;
            aMatched[i] = true;
            bMatched[j] = true;
            matches++;
            break;
        }
    }
    if (matches === 0) return 0;

    // Count transpositions over the matched subsequences.
    let transpositions = 0;
    let k = 0;
    for (let i = 0; i < la; i++) {
        if (!aMatched[i]) continue;
        while (!bMatched[k]) k++;
        if (a[i] !== b[k]) transpositions++;
        k++;
    }
    transpositions /= 2;

    return (matches / la + matches / lb + (matches - transpositions) / matches) / 3;
}

/**
 * Jaro-Winkler. Chosen (D5) for common-prefix weighting, which scores
 * stem-sharing pairs (created / created_at) highly — the signature of drift.
 *
 * Comparison is performed on Tier 1 match keys so that fullName and fullname
 * score identically against full_name; case is not a spelling difference.
 */
function jaroWinkler(a, b, { prefixScale = 0.1, maxPrefix = 4 } = {}) {
    const s1 = matchKey(a);
    const s2 = matchKey(b);
    const j = jaro(s1, s2);
    if (j === 0) return 0;

    let prefix = 0;
    const limit = Math.min(maxPrefix, s1.length, s2.length);
    while (prefix < limit && s1[prefix] === s2[prefix]) prefix++;

    return j + prefix * prefixScale * (1 - j);
}

const SUGGESTION_THRESHOLD = 0.85;

/**
 * Rank candidates by Jaro-Winkler and return the top one at or above the
 * threshold. Runs on the MISS PATH ONLY — after a defect is confirmed.
 */
function bestSuggestion(needle, candidates, threshold = SUGGESTION_THRESHOLD) {
    let best = null;
    for (const candidate of candidates) {
        const similarity = jaroWinkler(needle, candidate);
        if (!best || similarity > best.similarity) best = { candidate, similarity };
    }
    if (best && best.similarity >= threshold) return best;
    return null;
}

module.exports = {
    matchKey,
    canon,
    jaro,
    jaroWinkler,
    bestSuggestion,
    SUGGESTION_THRESHOLD,
};
