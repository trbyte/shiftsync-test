"use strict";

function runDr1(registry) {
    const findings = [];
    const notes = [];

    for (const query of registry.queries) {
        if (!query.resolvable) continue;

        // A CTE name (WITH recent AS (...)) is a relation local to the query, not a table the schema must declare.
        // Base tables read only inside a subquery, CTE body or UNION branch are checked too, after the outer FROM.
        const cteNames = new Set(query.cteNames || []);
        const outer = new Set(query.tableRefs.map((table) => String(table).toLowerCase()));
        const nested = (query.nestedTables || []).filter((table) => !outer.has(String(table).toLowerCase()));
        for (const table of query.tableRefs.concat(nested)) {
            if (cteNames.has(String(table).toLowerCase())) continue;
            if (!registry.hasTable(table)) {
                findings.push({
                    rule: "DR-1",
                    severity: "error",
                    message: "Missing table — query references a table absent from schema",
                    table: table,
                    column: null,
                    sourceFile: query.sourceFile,
                    line: query.line,
                });
            }
        }
    }

    return { findings, notes };
}

module.exports = { runDr1 };
