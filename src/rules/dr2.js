"use strict";
/**
 * rules/dr2.js — DR-2, missing / renamed column.
 *
 * Fires when a query references a column not present in the table
 * (schema drift). Detection is DETERMINISTIC; only the rename suggestion
 * is heuristic (TRD §4.2, D4 — no AI call on this path).
 *
 * Also implements two guards that emit no findings of their own:
 *
 *   DR-1 guard   query references a table absent from the registry ->
 *                skip that query SILENTLY. Without this, every column in
 *                the query would be reported missing.
 *
 *   Ambiguity    unqualified column owned by two or more tables in scope ->
 *   guard        recorded unverifiable and skipped (D3). Guessing an owner
 *                would risk a false positive on code that is in fact correct.
 */

const { matchKey, bestSuggestion, SUGGESTION_THRESHOLD } = require("../registry/normalize");

function runDr2(registry) {
    const findings = [];
    const notes = [];

    for (const query of registry.queries) {
        if (!query.resolvable) continue;

        // ---- DR-1 guard -------------------------------------------------
        // CTE names are not tables (their columns are skipped below). A base table read only inside a subquery or
        // CTE body that the schema lacks skips the query too: its columns cannot be resolved.
        const cteNames = new Set(query.cteNames || []);
        const baseTables = query.tableRefs.filter((table) => !cteNames.has(String(table).toLowerCase()));
        const unknownTable = baseTables
            .concat(query.nestedTables || [])
            .find((table) => !registry.hasTable(table));
        if (unknownTable) {
            notes.push({
                kind: "unknown-table-skip",
                detail: unknownTable,
                sourceFile: query.sourceFile,
                line: query.line,
            });
            continue;
        }

        for (const ref of query.columnRefs) {
            if (ref.opaque) noteOpaque(query, ref, ref.opaque, notes);
            else if (ref.levels) evaluateScoped(registry, query, ref, findings, notes);
            else if (ref.resolvedTable) evaluateQualified(registry, query, ref, findings, notes);
            else if (baseTables.length === 0) continue; // no FROM to check against
            else if (ref.table) evaluateQualified(registry, query, ref, findings, notes);
            else evaluateUnqualified(registry, query, ref, findings, notes);
        }
    }

    return { findings, notes };
}

function evaluateQualified(registry, query, ref, findings, notes) {
    // A qualifier inside a subquery was already resolved against the FROM it was written under.
    // EXCLUDED in INSERT ... ON CONFLICT DO UPDATE is the row proposed for the insert target (Run E2).
    const excluded =
        !ref.resolvedTable && query.operation === "INSERT" && String(ref.table).toLowerCase() === "excluded";
    const table = excluded ? query.tableRefs[0] : ref.resolvedTable || registry.resolveAlias(ref.table, query.aliasMap);

    // An alias that resolves to nothing known is the DR-1 guard again.
    if (!registry.hasTable(table)) {
        notes.push({
            kind: "unknown-table-skip",
            detail: ref.table,
            sourceFile: query.sourceFile,
            line: query.line,
        });
        return;
    }

    // O(1) hit against the precomputed index — the common path.
    if (registry.lookupColumn(table, ref.column)) return;
    if (opaqueView(registry, [table], query, ref, notes)) return;

    findings.push(buildFinding(registry, query, ref, table, registry.columnNamesOf(table)));
}

function evaluateUnqualified(registry, query, ref, findings, notes) {
    // INSERT ... SELECT: a column in the SELECT part belongs to the source tables, not the insert target.
    const scope = ref.scope && ref.scope.length ? ref.scope : query.tableRefs;
    const owners = scope.filter((table) => registry.lookupColumn(table, ref.column));

    if (owners.length === 1) return; // validated
    if (owners.length >= 2) {
        // Precision guard — genuinely ambiguous, so skip with a note.
        notes.push({
            kind: "ambiguous-column",
            detail: `${ref.column} in [${owners.join(", ")}]`,
            sourceFile: query.sourceFile,
            line: query.line,
        });
        return;
    }

    // Zero owners: the column exists nowhere in scope, so DR-2 fires.
    if (opaqueView(registry, scope, query, ref, notes)) return;
    const table = scope.length === 1 ? scope[0] : null;
    const candidates = scope.flatMap((name) => registry.columnNamesOf(name));
    findings.push(buildFinding(registry, query, ref, table, candidates));
}

/**
 * A column of a CTE, derived table or table function: computed by the query, so the DDL cannot validate it.
 * Skip-with-note (D3), never a finding.
 */
function noteOpaque(query, ref, relations, notes) {
    const list = [].concat(relations);
    const cte = list.find((relation) => relation.kind === "cte");
    const names = list.map((relation) => relation.name).join(", ");
    notes.push({
        kind: cte ? "cte-column-skip" : "derived-column-skip",
        detail: `${ref.table ? `${ref.table}.` : ""}${ref.column} — column of ${
            cte ? "CTE" : "derived table"
        } ${names} (computed, not in the schema; not checked)`,
        sourceFile: query.sourceFile,
        line: query.line,
    });
}

/**
 * An unqualified column resolved the way Postgres does: the innermost FROM first, then each enclosing query
 * (a correlated subquery may name an outer column). levels = [{ tables, opaque }], innermost first.
 */
function evaluateScoped(registry, query, ref, findings, notes) {
    for (const level of ref.levels) {
        const owners = level.tables.filter((table) => registry.lookupColumn(table, ref.column));
        if (owners.length === 1) return; // validated
        if (owners.length >= 2) {
            notes.push({
                kind: "ambiguous-column",
                detail: `${ref.column} in [${owners.join(", ")}]`,
                sourceFile: query.sourceFile,
                line: query.line,
            });
            return;
        }
        // Not in this FROM's tables, but the FROM also has a CTE / derived table that may supply it.
        if (level.opaque.length > 0) return noteOpaque(query, ref, level.opaque, notes);
    }

    // In no table of the FROM it was written under, nor of any enclosing query: DR-2 fires.
    if (opaqueView(registry, ref.levels[0].tables, query, ref, notes)) return;
    const inner = ref.levels[0];
    const table = inner.tables.length === 1 ? inner.tables[0] : null;
    const candidates = inner.tables.flatMap((name) => registry.columnNamesOf(name));
    findings.push(buildFinding(registry, query, ref, table, candidates));
}

/**
 * A view whose columns could not all be named from the DDL (SELECT * over a table the schema lacks) may supply a
 * column we do not know: skip with a note rather than fire (Run E2). Returns true when it skipped.
 */
function opaqueView(registry, tables, query, ref, notes) {
    const view = tables.map((name) => registry.getTable(name)).find((table) => table && table.opaque);
    if (!view) return false;
    notes.push({
        kind: "view-column-skip",
        detail: `${ref.column} — ${view.isView ? "view" : "table"} ${view.name} has columns the schema cannot list (not checked)`,
        sourceFile: query.sourceFile,
        line: query.line,
    });
    return true;
}

function buildFinding(registry, query, ref, table, candidates) {
    // Fuzzy ranking runs ONLY here — after a defect is already confirmed.
    registry.stats.fuzzyRuns++;
    const suggestion = bestSuggestion(ref.column, candidates, SUGGESTION_THRESHOLD);

    return {
        rule: "DR-2",
        severity: "error",
        message: "Schema drift — column not found",
        table,
        column: ref.column,
        matchKey: matchKey(ref.column),
        suggestion: suggestion ? suggestion.candidate : null,
        similarity: suggestion ? Number(suggestion.similarity.toFixed(4)) : null,
        sourceFile: query.sourceFile,
        line: query.line,
    };
}

module.exports = { runDr2 };
