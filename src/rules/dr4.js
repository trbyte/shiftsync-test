"use strict";

const { matchKey } = require("../registry/normalize");

function columnNameOf(node) {
    if (node === null || node === undefined) return null;
    if (typeof node === "string") return node;
    if (typeof node.value === "string") return node.value;
    if (node.expr) return columnNameOf(node.expr);
    if (node.column) return columnNameOf(node.column);
    return null;
}

function runDr4(registry) {
    const findings = [];
    const notes = [];

    for (const query of registry.queries) {
        if (!query.resolvable || !query.ast) continue;
        if (query.tableRefs.length === 0) continue;

        const tableName = query.tableRefs[0];
        const table = registry.getTable(tableName);
        if (!table) continue; // let DR-1 handle it

        // 1. Check for omitted columns in INSERT
        if (query.operation === "INSERT") {
            const isImplicitColumns = query.insertCols.length === 0;

            if (!isImplicitColumns) {
                const insertColsSet = new Set(query.insertCols.map(matchKey));
                for (const column of table.columns) {
                    if (!column.nullable && !column.hasDefault && !column.isIdentity) {
                        if (!insertColsSet.has(matchKey(column.name))) {
                            findings.push({
                                rule: "DR-4",
                                severity: "error",
                                message: "NOT NULL violation — INSERT omits required column",
                                table: table.name,
                                column: column.name,
                                sourceFile: query.sourceFile,
                                line: query.line,
                            });
                        }
                    }
                }
            }

            // Check explicit NULLs in INSERT
            const node = query.ast;
            if (node.values && Array.isArray(node.values.values)) {
                for (const row of node.values.values) {
                    if (row.type === "expr_list" && Array.isArray(row.value)) {
                        const cols = isImplicitColumns ? table.columns.map((c) => c.name) : query.insertCols;
                        for (let i = 0; i < Math.min(cols.length, row.value.length); i++) {
                            if (row.value[i].type === "null") {
                                const colName = cols[i];
                                const columnDef = registry.lookupColumn(tableName, colName);
                                if (columnDef && !columnDef.nullable) {
                                    findings.push({
                                        rule: "DR-4",
                                        severity: "error",
                                        message: "NOT NULL violation — Explicit NULL assigned to NOT NULL column",
                                        table: table.name,
                                        column: colName,
                                        sourceFile: query.sourceFile,
                                        line: query.line,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }

        // 2. Check explicit NULLs in UPDATE
        if (query.operation === "UPDATE") {
            const node = query.ast;
            if (Array.isArray(node.set)) {
                for (const setNode of node.set) {
                    if (setNode.column && setNode.value && setNode.value.type === "null") {
                        const colName = columnNameOf(setNode.column);
                        const columnDef = registry.lookupColumn(tableName, colName);
                        if (columnDef && !columnDef.nullable) {
                            findings.push({
                                rule: "DR-4",
                                severity: "error",
                                message: "NOT NULL violation — Explicit NULL assigned to NOT NULL column",
                                table: table.name,
                                column: colName,
                                sourceFile: query.sourceFile,
                                line: query.line,
                            });
                        }
                    }
                }
            }
        }
    }

    return { findings, notes };
}

module.exports = { runDr4 };
