"use strict";
/**
 * registry/index.js — the Unified Metadata Registry (TRD §5).
 *
 * Holds Table[] and Query[] in the FROZEN record shapes and maintains the
 * keyIndex hash index alongside them:
 *
 *   keyIndex: Map<tableName, Map<matchKey, Column>>
 *
 * The index exists so the schema pass is O(K) — one O(1) lookup per column
 * reference, with no string-distance computation on the common path (TRD §8.1).
 */

const { matchKey } = require("./normalize");

class Registry {
    constructor() {
        this.tables = [];
        this.queries = [];
        this.routes = [];
        this.calls = [];
        this.notes = [];
        this.keyIndex = new Map();
        // Instrumentation backing acceptance criterion 3c.
        this.stats = { keyIndexLookups: 0, fuzzyRuns: 0 };
    }

    addTables(tables) {
        for (const table of tables) this.tables.push(table);
        return this;
    }

    addQueries(queries) {
        for (const query of queries) this.queries.push(query);
        return this;
    }

    addRoutes(routes) {
        for (const route of routes) this.routes.push(route);
        return this;
    }

    addCalls(calls) {
        for (const call of calls) this.calls.push(call);
        return this;
    }

    addNotes(notes) {
        for (const note of notes) this.notes.push(note);
        return this;
    }

    /** Built once, read many. */
    buildIndexes() {
        this.keyIndex = new Map();
        for (const table of this.tables) {
            const columns = new Map();
            for (const column of table.columns) columns.set(matchKey(column.name), column);
            this.keyIndex.set(matchKey(table.name), columns);
        }
        return this;
    }

    /** Resolve an alias to its base table name, falling back to the name itself. */
    resolveAlias(name, aliasMap = {}) {
        if (name === null || name === undefined) return null;
        for (const alias of Object.keys(aliasMap)) {
            if (matchKey(alias) === matchKey(name)) return aliasMap[alias];
        }
        return name;
    }

    hasTable(name) {
        return this.keyIndex.has(matchKey(name));
    }

    getTable(name) {
        const key = matchKey(name);
        return this.tables.find((table) => matchKey(table.name) === key) || null;
    }

    /**
     * O(1) column lookup against the precomputed per-table index.
     * This is the ONLY path the common case takes.
     */
    lookupColumn(tableName, columnName) {
        this.stats.keyIndexLookups++;
        const columns = this.keyIndex.get(matchKey(tableName));
        if (!columns) return null;
        return columns.get(matchKey(columnName)) || null;
    }

    columnNamesOf(tableName) {
        const table = this.getTable(tableName);
        return table ? table.columns.map((column) => column.name) : [];
    }

    get unverifiableCount() {
        return this.notes.filter((note) => note.kind === "unverifiable-query" || note.kind === "unverifiable-call")
            .length;
    }
}

module.exports = { Registry };
