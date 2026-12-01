"use strict";
/**
 * test/unit.js — the acceptance criteria that need no fixture.
 */

const assert = require("assert");
const path = require("path");

const { matchKey, canon, jaroWinkler } = require("../src/registry/normalize");
const { parseSchemaSql } = require("../src/parsers/schema-ddl");
const { parseExpressSource } = require("../src/parsers/express-sql");
const { parseReactSource } = require("../src/parsers/react-calls");
const { analyzeExpressFile } = require("../src/parsers/express-routes");
const { Registry } = require("../src/registry");
const { runDr3 } = require("../src/rules/dr3");
const { check } = require("../src/check");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---- Tier 1: the single most important behaviour in the matcher --------
test("matchKey lowercases but preserves delimiters", () => {
    assert.strictEqual(matchKey("full_name"), "full_name");
    assert.strictEqual(matchKey("fullName"), "fullname");
    assert.notStrictEqual(matchKey("fullname"), matchKey("full_name"));
    assert.notStrictEqual(matchKey("fullName"), matchKey("full_name"));
});

test("Tier 2 canon splits on case and delimiter boundaries", () => {
    assert.deepStrictEqual(canon("user_id"), ["user", "id"]);
    assert.deepStrictEqual(canon("userId"), ["user", "id"]);
    assert.deepStrictEqual(canon("UserID"), ["user", "id"]);
    assert.deepStrictEqual(canon("users", { plural: true }), ["user"]);
});

test("Jaro-Winkler clears 0.85 on real drift pairs", () => {
    assert.ok(jaroWinkler("fullname", "full_name") >= 0.85);
    assert.ok(jaroWinkler("fullName", "full_name") >= 0.85);
    assert.ok(jaroWinkler("totl", "total") >= 0.85);
    assert.ok(jaroWinkler("created", "created_at") >= 0.85);
    assert.ok(jaroWinkler("email", "total") < 0.85);
});

// ---- Criterion 3e: DDL applied in file order ---------------------------
test("trailing ALTER TABLE RENAME COLUMN yields the renamed final state", () => {
    const { tables } = parseSchemaSql(`
    CREATE TABLE users (
      id UUID PRIMARY KEY,
      full_name VARCHAR(120) NOT NULL
    );
    ALTER TABLE users RENAME COLUMN full_name TO name;
  `);
    const users = tables.find((t) => t.name === "users");
    const names = users.columns.map((c) => c.name);
    assert.ok(names.includes("name"), `expected renamed column, got ${names.join(", ")}`);
    assert.ok(!names.includes("full_name"), "original name must not survive the rename");
});

test("ADD and DROP COLUMN also apply in file order", () => {
    const { tables } = parseSchemaSql(`
    CREATE TABLE users (id UUID PRIMARY KEY, email VARCHAR(255) NOT NULL);
    ALTER TABLE users ADD COLUMN nickname VARCHAR(50);
    ALTER TABLE users DROP COLUMN email;
  `);
    const names = tables[0].columns.map((c) => c.name);
    assert.deepStrictEqual(names, ["id", "nickname"]);
});

test("column metadata carries the frozen Column fields", () => {
    const { tables } = parseSchemaSql(`
    CREATE TABLE users (
      id UUID PRIMARY KEY,
      full_name VARCHAR(120) NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
    const byName = Object.fromEntries(tables[0].columns.map((c) => [c.name, c]));
    assert.strictEqual(byName.full_name.nullable, false);
    assert.strictEqual(byName.full_name.type, "VARCHAR(120)");
    assert.strictEqual(byName.created_at.hasDefault, true);
    assert.strictEqual(byName.created_at.nullable, true);
    assert.strictEqual(byName.id.nullable, false);
});

// ---- Two-stage extraction ---------------------------------------------
test("template literal with zero expressions is treated as a literal", () => {
    const { queries, notes } = parseExpressSource("const r = await pool.query(`SELECT id FROM users`);", "a.js");
    assert.strictEqual(queries.length, 1);
    assert.strictEqual(notes.length, 0);
    assert.strictEqual(queries[0].resolvable, true);
});

test("template literal WITH expressions is unverifiable, not a finding", () => {
    const { queries, notes } = parseExpressSource("const r = await pool.query(`SELECT id FROM ${t}`);", "a.js");
    assert.strictEqual(queries.length, 0);
    assert.strictEqual(notes[0].kind, "unverifiable-query");
    assert.strictEqual(notes[0].reason, "template-with-expressions");
});

test("db.query and client.query are recognised alongside pool.query", () => {
    for (const receiver of ["pool", "db", "client"]) {
        const { queries } = parseExpressSource(`${receiver}.query('SELECT id FROM users');`, "a.js");
        assert.strictEqual(queries.length, 1, `${receiver}.query should be extracted`);
    }
});

test("parameterized $1 stays in the SQL and parses normally", () => {
    const { queries } = parseExpressSource(
        "pool.query('SELECT id FROM users WHERE id = $1', [req.params.id]);",
        "a.js",
    );
    assert.strictEqual(queries.length, 1);
    assert.strictEqual(queries[0].operation, "SELECT");
});

// ---- Criterion 7/11: frozen registry record shapes ---------------------
const QUERY_FIELDS = [
    "operation",
    "tableRefs",
    "aliasMap",
    "columnRefs",
    "insertCols",
    "handlerId",
    "selectFields",
    "resolvable",
    "sourceFile",
    "line",
    "paramsArray",
    "selectScope",
];
const COLUMN_FIELDS = ["name", "type", "nullable", "hasDefault", "isIdentity"];

test("registry uses only the frozen TRD §5 record shapes", () => {
    const result = check(path.join(__dirname, "..", "fixtures", "vs1-alias"));

    for (const table of result.registry.tables) {
        assert.deepStrictEqual(Object.keys(table).sort(), ["columns", "name"]);
        for (const column of table.columns) {
            assert.deepStrictEqual(Object.keys(column).sort(), [...COLUMN_FIELDS].sort());
        }
    }
    for (const query of result.registry.queries) {
        assert.deepStrictEqual(Object.keys(query).sort(), [...QUERY_FIELDS].sort());
    }
});

test("aliases are resolved to base tables in the Query record", () => {
    const result = check(path.join(__dirname, "..", "fixtures", "vs1-alias"));
    const query = result.registry.queries[0];
    assert.deepStrictEqual(query.tableRefs, ["users", "orders"]);
    assert.deepStrictEqual(query.aliasMap, { u: "users", o: "orders" });
});

// ---- Criterion 3c: O(1) common path, fuzzy on the miss path only -------
test("vs1-pass does an O(1) lookup per column ref and never runs Jaro-Winkler", () => {
    const result = check(path.join(__dirname, "..", "fixtures", "vs1-pass"));
    const refs = result.registry.queries.reduce((n, q) => n + q.columnRefs.length, 0);
    assert.strictEqual(result.stats.fuzzyRuns, 0, "no fuzzy work on the clean path");
    assert.ok(
        result.stats.keyIndexLookups >= refs,
        `expected at least ${refs} index lookups, got ${result.stats.keyIndexLookups}`,
    );
});

test("fuzzy ranking runs only after a defect is confirmed", () => {
    const result = check(path.join(__dirname, "..", "fixtures", "vs1-fail"));
    assert.strictEqual(result.findings.length, 1);
    assert.strictEqual(result.stats.fuzzyRuns, 1);
});

// ---- Criterion 5/8: DR-1 guard ----------------------------------------
test("unknown table produces no findings (DR-1 guard, not a column storm)", () => {
    const { queries } = parseExpressSource("pool.query('SELECT id, nope, alsonope FROM ghosts');", "a.js");
    const { Registry } = require("../src/registry");
    const { runDr2 } = require("../src/rules/dr2");
    const { tables } = parseSchemaSql("CREATE TABLE users (id UUID PRIMARY KEY);");

    const registry = new Registry().addTables(tables).addQueries(queries).buildIndexes();
    const { findings, notes } = runDr2(registry);

    assert.strictEqual(findings.length, 0, "DR-1 guard must suppress DR-2 entirely");
    assert.strictEqual(notes[0].kind, "unknown-table-skip");
});

test("ambiguous unqualified column is skipped with a note, never flagged", () => {
    const { tables } = parseSchemaSql(`
    CREATE TABLE users (id UUID PRIMARY KEY, name VARCHAR(50));
    CREATE TABLE orders (id UUID PRIMARY KEY, name VARCHAR(50));
  `);
    const { queries } = parseExpressSource(
        "pool.query('SELECT name FROM users JOIN orders ON orders.id = users.id');",
        "a.js",
    );
    const { Registry } = require("../src/registry");
    const { runDr2 } = require("../src/rules/dr2");

    const registry = new Registry().addTables(tables).addQueries(queries).buildIndexes();
    const { findings, notes } = runDr2(registry);

    assert.strictEqual(findings.length, 0, "ambiguity must not produce a false positive");
    assert.ok(notes.some((n) => n.kind === "ambiguous-column"));
});

// ---- Criterion 6: accurate location ------------------------------------
test("findings carry accurate sourceFile and line", () => {
    const result = check(path.join(__dirname, "..", "fixtures", "vs1-fail"));
    assert.strictEqual(result.findings[0].sourceFile, path.join("server", "userRoutes.js"));
    assert.strictEqual(result.findings[0].line, 3);
});

// ---- Robustness Fixes A, B, C ------------------------------------------
test("Fix A: React call extracts body keys when payload is a scoped variable identifier", () => {
    const code = `
    const payload = { username: "alice", email: "a@b.com" };
    axios.post("/api/users", payload);
  `;
    const { calls } = parseReactSource(code, "test.jsx");
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].sendsBodyKeys, ["username", "email"]);
});

test("Fix B: Express route parser resolves cross-file controller file", () => {
    const code = `
    const userController = require('./controllers/userController');
    router.post('/users', userController.createUser);
  `;
    const analysis = analyzeExpressFile(code, "routes/userRoutes.js");
    assert.strictEqual(analysis.routes.length, 1);
    assert.strictEqual(analysis.routes[0].controllerFile, "routes/controllers/userController");
});

test("Fix C: DR-3 detects type mismatch in parameterized queries ($1 bound to string for INT column)", () => {
    const registry = new Registry();
    registry.addTables([
        {
            name: "users",
            columns: [
                { name: "id", type: "INTEGER", nullable: false, hasDefault: false, isIdentity: true },
                { name: "name", type: "VARCHAR(255)", nullable: false, hasDefault: false, isIdentity: false },
            ],
        },
    ]);
    const { queries } = parseExpressSource(
        'pool.query("SELECT * FROM users WHERE id = $1", ["not_a_number"]);',
        "server.js",
    );
    registry.addQueries(queries);
    registry.buildIndexes();

    const { findings } = runDr3(registry);
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].rule, "DR-3");
    assert.strictEqual(findings[0].column, "id");
});

// ---- Run A: precision fixes, SE-02, CLI and metrics ----------------------
const fs = require("fs");
const os = require("os");
const { templateMatch, routeMatchesCall, stripOrigin, parseExpressPath } = require("../src/parsers/path-template");
const { runDr2 } = require("../src/rules/dr2");
const { CERTAINTY, exitCodeFor } = require("../src/rules/finding");
const { resolveTargets } = require("../src/check");

function dr3On(schemaSql, code) {
    const { tables } = parseSchemaSql(schemaSql);
    const { queries } = parseExpressSource(code, "server.js");
    return runDr3(new Registry().addTables(tables).addQueries(queries).buildIndexes()).findings;
}

test("A1: GENERATED ALWAYS / BY DEFAULT AS IDENTITY keeps the table and sets isIdentity", () => {
    const { tables, notes } = parseSchemaSql(`
    CREATE TABLE products (id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE orders (id BIGINT GENERATED BY DEFAULT AS IDENTITY (START WITH 1000 INCREMENT BY 1), qty INT);
  `);
    assert.deepStrictEqual(notes, []);
    assert.deepStrictEqual(tables.map((t) => t.name), ["products", "orders"]);
    for (const table of tables) {
        const id = table.columns.find((c) => c.name === "id");
        assert.strictEqual(id.isIdentity, true);
        assert.strictEqual(id.nullable, false);
    }
    assert.strictEqual(tables[0].columns.find((c) => c.name === "name").isIdentity, false);
});

test("A1: schema discovery: --schema, then db/, then any .sql with CREATE TABLE; back-end/front-end folders", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "shiftsync-"));
    try {
        fs.mkdirSync(path.join(root, "database"));
        fs.writeFileSync(path.join(root, "database", "init.sql"), "CREATE TABLE a (id INT);");
        fs.writeFileSync(path.join(root, "database", "seed.sql"), "INSERT INTO a VALUES (1);");
        fs.mkdirSync(path.join(root, "back-end"));
        fs.writeFileSync(path.join(root, "back-end", "app.js"), "");
        fs.mkdirSync(path.join(root, "front-end"));
        fs.writeFileSync(path.join(root, "front-end", "App.jsx"), "");
        const found = resolveTargets(root);
        assert.deepStrictEqual(found.schemaFiles.map((f) => path.basename(f)), ["init.sql"]);
        assert.deepStrictEqual(found.serverFiles.map((f) => path.basename(f)), ["app.js"]);
        assert.deepStrictEqual(found.clientFiles.map((f) => path.basename(f)), ["App.jsx"]);

        const explicit = path.join(root, "database", "seed.sql");
        assert.deepStrictEqual(resolveTargets(root, { schema: explicit }).schemaFiles, [explicit]);
        assert.throws(() => resolveTargets(root, { schema: path.join(root, "nope.sql") }), /--schema file not found/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("A2: local scheme/host and env base URLs are stripped before matching", () => {
    assert.strictEqual(stripOrigin("http://localhost:5000/api/items"), "/api/items");
    // Run C (Guard 3) overrides A2 here: a non-local host is an external API (§3.2), never stripped and matched.
    assert.strictEqual(stripOrigin("https://api.example.com/api/items?x=1"), null);
    assert.strictEqual(stripOrigin("/api/items"), "/api/items");
    const { calls } = parseReactSource(
        `
    const BASE = "http://localhost:5000";
    fetch(\`\${BASE}/api/items\`);
    fetch(\`\${import.meta.env.VITE_API_URL}/items/\${id}\`);
    fetch(\`/api/items-\${slug}/x?q=\${q}\`);
  `,
        "a.jsx",
    );
    assert.deepStrictEqual(calls[0].pathTemplate, parseExpressPath("/api/items"));
    assert.strictEqual(calls[0].prefixUnknown, false);
    assert.strictEqual(calls[1].prefixUnknown, true);
    assert.ok(routeMatchesCall({ pathTemplate: parseExpressPath("/api/items/:id") }, calls[1]));
    assert.deepStrictEqual(calls[2].pathTemplate.map((s) => s.kind), ["literal", "param", "literal"]);
});

test("A2: route params match literals and call params; no plural folding; call param never matches a route literal", () => {
    const route = parseExpressPath("/api/users/:id");
    assert.ok(templateMatch(route, parseExpressPath("/api/users/5")));
    assert.ok(templateMatch(route, parseExpressPath("/api/users/abc-123")));
    assert.ok(templateMatch(route, parseExpressPath("/api/users/:id")));
    assert.ok(!templateMatch(parseExpressPath("/api/users"), parseExpressPath("/api/user")));
    assert.ok(!templateMatch(parseExpressPath("/api/users/me"), parseExpressPath("/api/users/:id")));
    assert.ok(!templateMatch(route, parseExpressPath("/api/users/5/profile")));
});

test("A2: body keys come only from fetch body / axios data (incl. config.data on get/delete), never from other options", () => {
    const { calls } = parseReactSource(
        `
    fetch("/a", { headers: { A: 1 }, credentials: "include", mode: "cors", signal: s });
    fetch("/a", { method: "POST", headers: {}, body: JSON.stringify({ name, price }) });
    axios.get("/a", { headers: { A: 1 } });
    axios.delete("/a", { data: { x: 1 } });
    axios.patch("/a", { name }, { headers: {} });
    axios.post("/a", { ...rest, name });
  `,
        "a.jsx",
    );
    assert.deepStrictEqual(
        calls.map((c) => [c.method, c.sendsBodyKeys]),
        [
            ["GET", []],
            ["POST", ["name", "price"]],
            ["GET", []],
            ["DELETE", ["x"]], // Run E5: axios.delete(url, { data }) sends a body (CR-4 payload on DELETE)
            ["PATCH", ["name"]],
            ["POST", []], // spread: the key set is unknowable, so no partial set
        ],
    );
});

test("A2: fetch(url) and axios(config) are skipped with a visible note, not dropped silently", () => {
    const { calls, notes } = parseReactSource("fetch(url); axios(config);", "a.jsx");
    assert.strictEqual(calls.length, 0);
    assert.deepStrictEqual(notes.map((n) => [n.kind, n.reason]), [
        ["unverifiable-call", "variable-indirection"],
        ["unverifiable-call", "variable-indirection"],
    ]);
    assert.ok(notes[0].detail.startsWith("fetch(url)"));
});

test("A3: INSERT ... SELECT validates SELECT columns against the source table, not the target", () => {
    const { tables } = parseSchemaSql(`
    CREATE TABLE cart_item (cart_id INT NOT NULL, product_id INT NOT NULL);
    CREATE TABLE order_items (order_id INT NOT NULL, product_id INT NOT NULL);
  `);
    const ok = parseExpressSource(
        "pool.query('INSERT INTO order_items (order_id, product_id) SELECT $1, product_id FROM cart_item WHERE cart_id = $2', [a, b]);",
        "a.js",
    ).queries;
    const bad = parseExpressSource(
        "pool.query('INSERT INTO order_items (order_id, product_id) SELECT $1, product_id FROM cart_item WHERE cart_idd = $2', [a, b]);",
        "a.js",
    ).queries;
    assert.deepStrictEqual(ok[0].tableRefs, ["order_items", "cart_item"]);
    assert.deepStrictEqual(ok[0].selectScope, ["cart_item"]);
    const registry = (queries) => new Registry().addTables(tables).addQueries(queries).buildIndexes();
    assert.deepStrictEqual(runDr2(registry(ok)).findings, []);
    const findings = runDr2(registry(bad)).findings;
    assert.deepStrictEqual(findings.map((f) => [f.table, f.column, f.suggestion]), [["cart_item", "cart_idd", "cart_id"]]);
});

test("A4: DR-3 has a uuid class and checks values with the RFC-4122 form", () => {
    const schema = "CREATE TABLE users (id UUID PRIMARY KEY, n INT, b BOOLEAN, t TEXT);";
    const bad = dr3On(schema, "pool.query(\"SELECT t FROM users WHERE id = 'abc'\");");
    assert.deepStrictEqual(bad.map((f) => [f.columnType, f.valueType, f.severity]), [["uuid", "string", "error"]]);
    const good = dr3On(
        schema,
        `
    pool.query("SELECT t FROM users WHERE id = '3F2B8C1E-9D4A-4B7E-8F2A-1C3D5E7F9A0B'");
    pool.query("SELECT t FROM users WHERE n = '5' AND b = 'yes'");
    pool.query("UPDATE users SET t = 5 WHERE id = $1", [req.params.id]);
    pool.query("SELECT t FROM users WHERE t = $1", [5]);
  `,
    );
    assert.deepStrictEqual(good, [], "valid Postgres coercions must not be flagged");
});

test("A4: severity follows where the value comes from: literal -> error, traced variable -> warning, dynamic -> none", () => {
    const schema = "CREATE TABLE users (id UUID PRIMARY KEY);";
    const findings = dr3On(
        schema,
        `
    const legacy = "user-42";
    pool.query("SELECT id FROM users WHERE id = $1", ["abc"]);
    pool.query("SELECT id FROM users WHERE id = $1", [legacy]);
    pool.query("SELECT id FROM users WHERE id = $1", [req.params.id]);
    function f(legacy2) { return pool.query("SELECT id FROM users WHERE id = $1", [legacy2]); }
  `,
    );
    assert.deepStrictEqual(findings.map((f) => [f.valueSource, f.severity]), [
        ["param-literal", "error"],
        ["param-variable", "warning"],
    ]);
});

test("A5/A6: certainty is tagged from the rule; exit 1 only on an error-severity finding", () => {
    assert.deepStrictEqual(
        Object.keys(CERTAINTY).filter((rule) => CERTAINTY[rule] === "deterministic").sort(),
        ["CR-1", "CR-2", "CR-3", "DR-1", "DR-2", "DR-4"],
    );
    assert.deepStrictEqual(
        Object.keys(CERTAINTY).filter((rule) => CERTAINTY[rule] === "heuristic").sort(),
        ["CR-4", "CR-5", "DR-3", "XR-1"],
    );
    const result = check(path.join(__dirname, "..", "fixtures", "seed-dr3-severity"));
    for (const f of result.findings) assert.strictEqual(f.certainty, CERTAINTY[f.rule]);
    assert.ok(result.findings.some((f) => f.rule === "DR-3" && f.severity === "error" && f.certainty === "heuristic"));
    assert.strictEqual(exitCodeFor([{ rule: "DR-3", severity: "warning" }]), 0);
    assert.strictEqual(exitCodeFor([{ rule: "DR-3", severity: "warning" }, { rule: "DR-2", severity: "error" }]), 1);
    assert.strictEqual(exitCodeFor([]), 0);
});

test("A7: check() runs every rule with no AI option, synchronously", () => {
    const result = check(path.join(__dirname, "..", "fixtures", "seed-cr4-typo"));
    assert.ok(!(result instanceof Promise), "detection must not wait on an AI call");
    assert.ok(result.findings.some((f) => f.rule === "CR-4"), "heuristic rules run without --ai");
    for (const f of result.findings) assert.strictEqual(f.ai, undefined, "no AI output attached during detection");
});

// ---- Run B: response fields, SE-03, CR-4/CR-5, ESM ----------------------
const { cases: contractCases, runCase } = require("./contract-cases");
const { projectionOf } = require("../src/parsers/express-sql");

const ROUTE_FIELDS = [
    "method",
    "pathTemplate",
    "handlerId",
    "controllerFile",
    "sourceFile",
    "line",
    "readBodyKeys",
    "optionalBodyKeys",
    "validatedBodyKeys",
    "bodyKeyVars",
    "bodyContract",
    "bodyUnresolvedReason",
    "returnsFields",
    "responseKind",
    "responseUnresolvedReason",
    "responseQueryLines",
    "handlerQueryLines",
];

test("B2: Route records carry the frozen body/response contract fields", () => {
    const result = check(path.join(__dirname, "..", "fixtures", "pass-response-fields"));
    assert.ok(result.registry.routes.length > 0);
    for (const route of result.registry.routes) {
        assert.deepStrictEqual(Object.keys(route).sort(), [...ROUTE_FIELDS].sort());
    }
    const post = result.registry.routes.find((r) => r.method === "POST");
    assert.deepStrictEqual(post.readBodyKeys, ["fullName", "email"]);
    assert.strictEqual(post.responseKind, "object");
    const list = result.registry.routes.find((r) => r.method === "GET" && r.pathTemplate.length === 2);
    assert.strictEqual(list.responseKind, "query-result");
});

test("B2: SQL projection names follow Postgres (quoted alias kept, unquoted folded, COUNT -> count, * expanded later)", () => {
    const { Parser } = require("node-sql-parser");
    const sql = 'SELECT id, full_name AS "fullName", email AS Mail, COUNT(*), u.*, id::text, now(), id + 1 FROM users u';
    const ast = new Parser().astify(sql, { database: "postgresql" });
    assert.deepStrictEqual(projectionOf(ast, sql, { u: "users" }), [
        { name: "id" },
        { name: "fullName" },
        { name: "mail" },
        { name: "count" },
        { star: "users" },
        { name: "id" },
        { name: "now" },
        { unnamed: true },
    ]);
});

test("B1: response reads are traced through await, .then, res.json() and axios .data", () => {
    const { calls, notes } = parseReactSource(
        `
    async function a() { const res = await fetch("/a"); if (!res.ok) return; const d = await res.json(); return d.user.name; }
    function b() { return fetch("/b").then((r) => r.json()).then((list) => list.map((x) => x.title)); }
    async function c() { const { data } = await axios.get("/c"); return data[0].email; }
    async function d() { const r = await axios.get("/d"); return r.data.total + r.status; }
    async function e() { const { fullName } = await axios.get("/e"); return fullName; }
    async function f(set) { const r = await fetch("/f"); set(await r.json()); }
  `,
        "a.jsx",
    );
    assert.deepStrictEqual(
        calls.map((c) => [c.consumesResponseFields, c.consumesResolved]),
        [
            [["user"], true],
            [["title"], true],
            [["email"], true],
            [["total"], true],
            [[], true], // destructuring the axios envelope is not reading response data
            [[], false],
        ],
    );
    assert.deepStrictEqual(notes.map((n) => [n.kind, n.reason]), [
        ["unresolved-response-use", "the response data is passed to a helper"],
    ]);
});

test("B2: ESM import + export default router resolve into the app.use mount prefix", () => {
    const result = check(path.join(__dirname, "..", "fixtures", "pass-esm-mount"));
    const { formatTemplate } = require("../src/parsers/path-template");
    assert.deepStrictEqual(result.registry.routes.map((r) => `${r.method} ${formatTemplate(r.pathTemplate)}`), [
        "GET /api/users/:id",
    ]);
    assert.deepStrictEqual(result.findings, []);
});

for (const [name, c] of Object.entries(contractCases)) {
    test(`B3-B5 case: ${name}`, () => {
        const r = runCase(c);
        assert.ok(r.ok, `findings ${JSON.stringify(r.got)} notes ${JSON.stringify(r.kinds)}`);
    });
}

// ---- Run C: real-repo robustness (flags, guards, skip notes) ------------
const { spawnSync } = require("child_process");
const { classifyUrl } = require("../src/parsers/path-template");
const { detectOrm } = require("../src/parsers/express-sql");
const { skippedCount } = require("../src/report/terminal");
const CLI = path.join(__dirname, "..", "bin", "shiftsync.js");

/** A throwaway project: { "rel/path": "text" } -> root dir. Call cleanup(root) after. */
function tempProject(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "shiftsync-c-"));
    for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
    }
    return root;
}
const cleanup = (root) => fs.rmSync(root, { recursive: true, force: true });
const ROUTE_OK = 'const express = require("express"); const app = express(); app.get("/api/ok", (q, s) => s.json({})); module.exports = app;\n';
const CALL_MISSING = 'export const f = () => fetch("/api/missing");\n';

test("C1a: --backend / --frontend pick the named folders; absent flags leave discovery unchanged", () => {
    const root = tempProject({
        "server/app.js": "",
        "api/app.js": "",
        "client/a.js": "",
        "web/a.js": "",
    });
    try {
        const defaults = resolveTargets(root);
        assert.strictEqual(path.basename(defaults.serverDir), "server");
        assert.strictEqual(path.basename(defaults.clientDir), "client");

        const flagged = resolveTargets(root, { backend: "api", frontend: "web" });
        assert.strictEqual(path.basename(flagged.serverDir), "api");
        assert.strictEqual(path.basename(flagged.clientDir), "web");
        assert.deepStrictEqual(flagged.serverFiles.map((f) => path.relative(root, f)), [path.join("api", "app.js")]);

        const absolute = resolveTargets(root, { backend: path.join(root, "api") });
        assert.strictEqual(absolute.serverDir, path.join(root, "api"));

        assert.throws(() => resolveTargets(root, { backend: "nope" }), /--backend not found: nope/);
        assert.throws(() => resolveTargets(root, { frontend: "nope" }), /--frontend not found: nope/);

        // --backend / --frontend may point to a single file instead of a directory
        const singleBackend = resolveTargets(root, { backend: path.join("api", "app.js") });
        assert.deepStrictEqual(singleBackend.serverFiles, [path.join(root, "api", "app.js")]);
        assert.strictEqual(singleBackend.serverDir, null);

        const singleFrontend = resolveTargets(root, { frontend: path.join("web", "a.js") });
        assert.deepStrictEqual(singleFrontend.clientFiles, [path.join(root, "web", "a.js")]);
        assert.strictEqual(singleFrontend.clientDir, null);
    } finally {
        cleanup(root);
    }
});

test("C1b: api/ is discovered as the backend when no server/backend/back-end folder exists", () => {
    const root = tempProject({ "api/app.js": "", "client/a.js": "" });
    try {
        assert.strictEqual(path.basename(resolveTargets(root).serverDir), "api");
    } finally {
        cleanup(root);
    }
});

test("C1a: shiftsync watch passes --backend / --frontend to resolveTargets", () => {
    const root = tempProject({
        "server/app.js": "",
        "client/a.js": "",
        "api/app.js": ROUTE_OK,
        "web/a.js": CALL_MISSING,
    });
    try {
        const env = { ...process.env, NO_COLOR: "1" };
        const bad = spawnSync(process.execPath, [CLI, "watch", root, "--backend", "nope"], { encoding: "utf8", env, timeout: 15000 });
        assert.strictEqual(bad.status, 2);
        assert.match(bad.stderr, /--backend not found: nope/);
        const badFront = spawnSync(process.execPath, [CLI, "watch", root, "--frontend=nope"], { encoding: "utf8", env, timeout: 15000 });
        assert.strictEqual(badFront.status, 2);
        assert.match(badFront.stderr, /--frontend not found: nope/);

        // Watch keeps running: stop it after the initial check and read what it validated.
        const good = spawnSync(process.execPath, [CLI, "watch", root, "--backend", "api", "--frontend", "web"], {
            encoding: "utf8",
            env,
            timeout: 6000,
        });
        assert.match(good.stdout, /Watch Mode/);
        assert.match(good.stdout, /CR-1 .*\/api\/missing/, "the initial check ran on api/ and web/");
        assert.match(good.stdout, /web[\\/]a\.js:1/);
    } finally {
        cleanup(root);
    }
});

test("C1c: test, mock and build folders and *.test/*.spec/*.stories files are never scanned", () => {
    const root = tempProject({
        "client/Users.jsx": "",
        "client/Users.test.jsx": "",
        "client/api.spec.ts": "",
        "client/Button.stories.jsx": "",
        "client/__tests__/a.jsx": "",
        "client/__mocks__/a.js": "",
        "client/tests/a.js": "",
        "client/test/a.js": "",
        "client/e2e/a.js": "",
        "client/cypress/a.js": "",
        "client/dist/a.js": "",
        "client/build/a.js": "",
        "client/coverage/a.js": "",
        "client/testing/kept.js": "",
        "client/latest.js": "",
    });
    try {
        const files = resolveTargets(root).clientFiles.map((f) => path.relative(path.join(root, "client"), f));
        assert.deepStrictEqual(files.sort(), ["Users.jsx", "latest.js", path.join("testing", "kept.js")].sort());
    } finally {
        cleanup(root);
    }
});

test("C2: only localhost / 127.0.0.1 / 0.0.0.0 / ::1 origins are stripped; other hosts are external", () => {
    assert.deepStrictEqual(classifyUrl("http://localhost:5000/api/a"), { kind: "local", path: "/api/a" });
    assert.deepStrictEqual(classifyUrl("http://127.0.0.1/api/a"), { kind: "local", path: "/api/a" });
    assert.deepStrictEqual(classifyUrl("http://0.0.0.0:8080/api/a"), { kind: "local", path: "/api/a" });
    assert.deepStrictEqual(classifyUrl("http://[::1]:5000/api/a"), { kind: "local", path: "/api/a" });
    assert.deepStrictEqual(classifyUrl("https://LocalHost/api/a"), { kind: "local", path: "/api/a" });
    assert.deepStrictEqual(classifyUrl("https://api.stripe.com/v1/charges"), { kind: "external", host: "api.stripe.com" });
    assert.deepStrictEqual(classifyUrl("//cdn.example.com/x"), { kind: "external", host: "cdn.example.com" });
    assert.deepStrictEqual(classifyUrl("/api/a"), { kind: "relative", path: "/api/a" });

    const { calls, notes } = parseReactSource(
        `
    const STRIPE = "https://api.stripe.com";
    fetch("https://api.stripe.com/v1/charges");
    fetch(\`https://api.github.com/users/\${id}\`);
    fetch(\`\${STRIPE}/v1/refunds\`);
    fetch(\`\${import.meta.env.VITE_API_URL}/api/items\`);
    fetch("http://localhost:5000/api/items");
  `,
        "a.jsx",
    );
    assert.deepStrictEqual(notes.map((n) => [n.kind, n.reason]), [
        ["external-url", "external-url"],
        ["external-url", "external-url"],
        ["external-url", "external-url"],
    ]);
    assert.deepStrictEqual(calls.map((c) => [c.prefixUnknown, c.pathTemplate.map((s) => s.value).join("/")]), [
        [true, "api/items"], // env base: still in scope via prefixUnknown
        [false, "api/items"],
    ]);
});

test("C3: unrecognised HTTP-client calls are noted only for the allowlisted receivers with a path argument", () => {
    const { calls, notes } = parseReactSource(
        `
    api.get("/users"); apiClient.post(\`/items\`, {}); HTTP.delete("/x"); httpClient.put("/y"); axiosInstance.patch("/z");
    api.get(path); new Map().get(k); searchParams.get("q"); client.get("/k"); request.get("h"); api.fetch("/z");
    axios.get("/real"); fetch(url);
  `,
        "a.jsx",
    );
    assert.deepStrictEqual(calls.length, 1, "axios.get is still a recognised call");
    assert.deepStrictEqual(
        notes.map((n) => n.kind),
        [
            "unrecognized-http-client",
            "unrecognized-http-client",
            "unrecognized-http-client",
            "unrecognized-http-client",
            "unrecognized-http-client",
            "unverifiable-call", // fetch(url): noted as before, not double-noted
        ],
    );
});

test("C4: a missing layer is skipped with ONE note, never flagged call-by-call", () => {
    const noBackend = tempProject({ "client/a.js": CALL_MISSING + 'export const g = () => fetch("/api/other");\n' });
    const noRoutes = tempProject({ "server/util.js": "module.exports = {};\n", "client/a.js": CALL_MISSING });
    const noSchema = tempProject({ "server/q.js": 'pool.query("SELECT a FROM t1"); pool.query("SELECT b FROM t2");\n' });
    const emptySchema = tempProject({ "db/schema.sql": "CREATE TABLE broken (id INT CHECK (id > 0) EXCLUDE USING gist (id WITH =));\n", "server/q.js": 'pool.query("SELECT a FROM t1");\n' });
    const kinds = (result) => result.notes.map((n) => n.kind).filter((k) => /located|no-routes|schema/.test(k));
    try {
        let r = check(noBackend);
        assert.deepStrictEqual(r.findings, []);
        assert.deepStrictEqual(kinds(r), ["backend-not-located"]);
        r = check(noRoutes);
        assert.deepStrictEqual(r.findings, []);
        assert.deepStrictEqual(kinds(r), ["backend-no-routes"]);
        r = check(noSchema);
        assert.deepStrictEqual(r.findings, []);
        assert.deepStrictEqual(kinds(r), ["no-schema", "frontend-not-located"]);
        r = check(emptySchema);
        assert.deepStrictEqual(r.findings, []);
        assert.deepStrictEqual(kinds(r), ["schema-no-tables", "frontend-not-located"]);
    } finally {
        [noBackend, noRoutes, noSchema, emptySchema].forEach(cleanup);
    }
});

test("C5: ORM imports (require, import, scoped, require()(...)) are detected at the top level only", () => {
    const acorn = require("acorn");
    const orm = (src) => detectOrm(acorn.parse(src, { ecmaVersion: "latest", sourceType: "module" }));
    assert.strictEqual(orm('const { Sequelize } = require("sequelize");'), "sequelize");
    assert.strictEqual(orm('import { PrismaClient } from "@prisma/client";'), "@prisma/client");
    assert.strictEqual(orm('import { pgTable } from "drizzle-orm/pg-core";'), "drizzle-orm");
    assert.strictEqual(orm('const knex = require("knex")({ client: "pg" });'), "knex");
    assert.strictEqual(orm('const m = require("mongoose"); const t = require("typeorm");'), "mongoose");
    assert.strictEqual(orm('const p = require("prisma-utils"); const k = require("knexify");'), null);
    assert.strictEqual(orm('function f() { return require("sequelize"); }'), null);
    assert.strictEqual(orm('const { Pool } = require("pg");'), null);

    const { queries, notes } = parseExpressSource('const s = require("sequelize"); db.query("SELECT 1 FROM x"); db.query("SELECT 2 FROM y");', "m.js");
    assert.strictEqual(queries.length, 0, "an ORM file's queries are not checked");
    assert.deepStrictEqual(notes.map((n) => n.kind), ["orm-detected"], "one note per file");
});

test("C6: the skipped count covers per-construct skips only (no guards, no layer notes); one broken file counts once", () => {
    const notes = [
        { kind: "unverifiable-call" },
        { kind: "unverifiable-query" },
        { kind: "external-url" },
        { kind: "unrecognized-http-client" },
        { kind: "orm-detected" },
        { kind: "unparseable-ddl" },
        { kind: "unparseable-sql" },
        { kind: "unparseable-react-file", sourceFile: "a.jsx" },
        { kind: "unparseable-js", sourceFile: "s.js" },
        { kind: "unparseable-route-file", sourceFile: "s.js" },
        { kind: "ambiguous-column" },
        { kind: "unknown-table-skip" },
        { kind: "backend-not-located" },
        { kind: "no-schema" },
        { kind: "unresolved-response-use" },
    ];
    assert.strictEqual(skippedCount(notes), 9);
    const json = spawnSync(process.execPath, [CLI, "check", path.join(__dirname, "..", "fixtures", "pass-http-client-skip"), "--json"], {
        encoding: "utf8",
    });
    assert.strictEqual(JSON.parse(json.stdout).skipped, 2);
});

// ---- Run D: .route() chains, CTE names, subquery scoping -----------------
const { runDr1 } = require("../src/rules/dr1");

const D_DDL = `
  CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT NOT NULL);
  CREATE TABLE orders (id SERIAL PRIMARY KEY, user_id INT NOT NULL, total NUMERIC NOT NULL);
`;
/** DR-1 + DR-2 for one SQL string: findings as "RULE table.column", notes as kinds. */
function schemaRules(sql) {
    const { queries } = parseExpressSource(`pool.query(${JSON.stringify(sql)});`, "q.js");
    const registry = new Registry().addTables(parseSchemaSql(D_DDL).tables).addQueries(queries).buildIndexes();
    const r1 = runDr1(registry);
    const r2 = runDr2(registry);
    const all = r1.findings.concat(r2.findings);
    return {
        findings: all.map((f) => `${f.rule} ${f.table}.${f.column}`),
        suggestions: all.map((f) => f.suggestion || null),
        notes: r2.notes.map((n) => n.kind),
        query: queries[0],
    };
}
const routeKeys = (source) =>
    analyzeExpressFile(source, "app.js").routes.map((r) => `${r.method} ${r.rawPath} @${r.receiverName}`);

test("D1: app.route(path).get().post() registers one route per chained method", () => {
    assert.deepStrictEqual(routeKeys('app.route("/api/items").get(list).post(create);'), [
        "GET /api/items @app",
        "POST /api/items @app",
    ]);
    // .all expands to every method; the receiver is the router at the base of the chain (for the mount prefix).
    assert.deepStrictEqual(routeKeys('r.route("/x").all(h);').length, 5);
    assert.ok(routeKeys('r.route("/x").all(h);').every((key) => key.endsWith("@r")));
    // Not a route chain: an unrelated .then, or a chain that does not start at .route(...).
    assert.deepStrictEqual(routeKeys('app.route("/a").get(h).then(done);'), ["GET /a @app"]);
    assert.deepStrictEqual(routeKeys("foo.get(h).post(h);"), []);
});

test("D1: chained routes honour same-file and cross-file mount prefixes; an unchained method still gets CR-2", () => {
    const root = tempProject({
        "server/app.js": [
            'const express = require("express"); const app = express();',
            "const r = express.Router();",
            'r.route("/items/:id").get((q, s) => s.json({})).delete((q, s) => s.end());',
            'app.use("/api", r);',
            'app.use("/api", require("./orders"));',
        ].join("\n"),
        "server/orders.js": 'const router = require("express").Router(); router.route("/orders").get(a).post(b); module.exports = router;',
        "client/a.js": [
            "export const a = (id) => fetch(`/api/items/${id}`);",
            'export const b = (id) => fetch(`/api/items/${id}`, { method: "DELETE" });',
            'export const c = () => fetch("/api/orders", { method: "POST" });',
            'export const d = (id) => fetch(`/api/items/${id}`, { method: "PATCH" });',
        ].join("\n"),
    });
    try {
        const result = check(root);
        const routes = result.registry.routes.map((r) => `${r.method} /${r.pathTemplate.map((s) => (s.param ? ":" + s.param : s.literal || s.value || s)).join("/")}`);
        assert.strictEqual(routes.length, 4, routes.join(", "));
        assert.deepStrictEqual(
            result.findings.map((f) => `${f.rule} ${f.method}`),
            ["CR-2 PATCH"],
            "only the method the chain does not register is reported",
        );
    } finally {
        cleanup(root);
    }
});

test("D2: a CTE name is not a missing table; CTE columns are skipped with a note", () => {
    const r = schemaRules("WITH recent AS (SELECT id FROM orders) SELECT id FROM recent");
    assert.deepStrictEqual(r.findings, []);
    assert.deepStrictEqual(r.notes, ["cte-column-skip"]);
    // Qualified CTE columns too, while the real table's columns in the same query are still checked.
    const joined = schemaRules(
        "WITH big AS (SELECT user_id, total FROM orders) SELECT u.emial, b.total FROM users u JOIN big b ON b.user_id = u.id",
    );
    assert.deepStrictEqual(joined.findings, ["DR-2 users.emial"]);
    assert.ok(joined.notes.includes("cte-column-skip"));
    // tableRefs keeps its meaning (the outer FROM); CTE names are on the side, not enumerable.
    assert.deepStrictEqual(r.query.tableRefs, ["recent"]);
    assert.deepStrictEqual(r.query.cteNames, ["recent"]);
});

test("D2: columns and tables inside a CTE body are checked normally", () => {
    const r = schemaRules("WITH recent AS (SELECT idd FROM orders) SELECT id FROM recent");
    assert.deepStrictEqual(r.findings, ["DR-2 orders.idd"]);
    assert.deepStrictEqual(r.suggestions, ["id"]);
    assert.deepStrictEqual(schemaRules("WITH recent AS (SELECT id FROM orderz) SELECT id FROM recent").findings, [
        "DR-1 orderz.null",
    ]);
});

test("D3: a subquery's columns resolve against its own FROM, not the outer table", () => {
    assert.deepStrictEqual(schemaRules("SELECT id FROM users WHERE id IN (SELECT user_id FROM orders)").findings, []);
    // Correlated: unqualified inner column, outer column by alias.
    assert.deepStrictEqual(
        schemaRules("SELECT id FROM users u WHERE EXISTS (SELECT 1 FROM orders WHERE user_id = u.id)").findings,
        [],
    );
    // Correlated SELECT-list subquery with qualified columns (worked before; must not regress).
    assert.deepStrictEqual(
        schemaRules("SELECT u.id, (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS n FROM users u").findings,
        [],
    );
    // A UNION branch has its own FROM.
    assert.deepStrictEqual(schemaRules("SELECT id FROM users UNION SELECT user_id FROM orders").findings, []);
});

test("D3: real drift inside a subquery still fires, attributed to the subquery's table", () => {
    const r = schemaRules("SELECT id FROM users WHERE id IN (SELECT usr_id FROM orders)");
    assert.deepStrictEqual(r.findings, ["DR-2 orders.usr_id"]);
    assert.deepStrictEqual(r.suggestions, ["user_id"]);
    assert.deepStrictEqual(
        schemaRules("SELECT u.id, (SELECT COUNT(*) FROM orders o WHERE o.usr_id = u.id) AS n FROM users u").findings,
        ["DR-2 orders.usr_id"],
    );
    // In no table of any enclosing query either.
    assert.deepStrictEqual(
        schemaRules("SELECT id FROM users u WHERE EXISTS (SELECT 1 FROM orders WHERE nope = u.id)").findings,
        ["DR-2 orders.nope"],
    );
    assert.deepStrictEqual(schemaRules("SELECT id FROM users WHERE id IN (SELECT user_id FROM orderz)").findings, [
        "DR-1 orderz.null",
    ]);
    assert.deepStrictEqual(schemaRules("UPDATE users SET nonexistent = $1 WHERE id = $2").findings, [
        "DR-2 users.nonexistent",
    ]);
});

test("D3: derived tables and table functions are computed relations, skipped with a note", () => {
    const r = schemaRules("SELECT x FROM (SELECT id AS x FROM users) t JOIN orders o ON o.user_id = t.x");
    assert.deepStrictEqual(r.findings, []);
    assert.ok(r.notes.length > 0 && r.notes.every((kind) => kind === "derived-column-skip"), r.notes.join(","));
    assert.deepStrictEqual(schemaRules("SELECT g FROM generate_series(1, 3) g").findings, []);
});

test("D: a query with no CTE, subquery or derived table keeps the exact pre-Run-D column refs", () => {
    const { query } = schemaRules("SELECT u.id, email FROM users u JOIN orders o ON o.user_id = u.id WHERE total > $1");
    assert.deepStrictEqual(query.columnRefs, [
        { table: "u", column: "id" },
        { table: null, column: "email" },
        { table: "o", column: "user_id" },
        { table: "u", column: "id" },
        { table: null, column: "total" },
    ]);
    assert.deepStrictEqual(query.nestedTables, []);
});

// ---- Run E: mount graph, Express path syntax, output aliases, UPDATE ... FROM ----
const { expandRoutePath, parseRoutePath } = require("../src/parsers/path-template");
const routesOf = (files) => {
    const root = tempProject(files);
    try {
        const result = check(root);
        return {
            routes: result.registry.routes
                .map((r) => `${r.method} /${r.pathTemplate.map((s) => (s.kind === "param" ? ":" + s.name : s.kind === "splat" ? "*" : s.value)).join("/")}`)
                .sort(),
            findings: result.findings.map((f) => `${f.rule} ${f.method} ${f.path}`),
            notes: result.notes.map((n) => n.kind),
        };
    } finally {
        cleanup(root);
    }
};

test("E1: nested routers compose their mount prefixes (app -> /api -> /users -> route)", () => {
    const r = routesOf({
        "server/app.js": 'const app = require("express")(); app.use("/api", require("./routes"));',
        "server/routes/index.js":
            'const router = require("express").Router(); const users = require("./users"); router.use("/users", users); module.exports = router;',
        "server/routes/users.js":
            'const router = require("express").Router(); router.get("/:id", (q, s) => s.json({})); module.exports = router;',
        "client/a.js": "export const a = (id) => fetch(`/api/users/${id}`); export const b = () => fetch('/users/1');",
    });
    assert.deepStrictEqual(r.routes, ["GET /api/users/:id"]);
    assert.deepStrictEqual(r.findings, ["CR-1 GET /users/1"], "the un-prefixed path is a real 404");
});

test("E1: a router mounted at two prefixes registers its routes under both; same-file sub-routers compose too", () => {
    const twice = routesOf({
        "server/app.js": 'const app = require("express")(); const items = require("./items"); app.use("/v1/items", items); app.use("/v2/items", items);',
        "server/items.js": 'const r = require("express").Router(); r.get("/", (q, s) => s.json([])); module.exports = r;',
    });
    assert.deepStrictEqual(twice.routes, ["GET /v1/items", "GET /v2/items"]);
    const sameFile = routesOf({
        "server/app.js": [
            'const express = require("express"); const app = express();',
            "const api = express.Router(); const reports = express.Router();",
            'reports.get("/daily", (q, s) => s.json([]));',
            'api.use("/reports", reports); app.use("/api", api);',
        ].join("\n"),
    });
    assert.deepStrictEqual(sameFile.routes, ["GET /api/reports/daily"]);
});

test("E1: a mount cycle terminates; an unmounted router keeps its own path", () => {
    const r = routesOf({
        "server/a.js": 'const r = require("express").Router(); r.use("/b", require("./b")); r.get("/x", (q, s) => s.end()); module.exports = r;',
        "server/b.js": 'const r = require("express").Router(); r.use("/a", require("./a")); module.exports = r;',
    });
    assert.ok(r.routes.length >= 1 && r.routes.every((route) => route.startsWith("GET /")));
});

test("E2: Express optional params, arrays of paths, wildcards and regex params", () => {
    assert.deepStrictEqual(expandRoutePath("/docs/:id?"), ["/docs/:id", "/docs"]);
    assert.deepStrictEqual(expandRoutePath("/users{/:id}"), ["/users/:id", "/users"]);
    assert.deepStrictEqual(expandRoutePath("/plain/:id"), ["/plain/:id"]);
    assert.deepStrictEqual(parseRoutePath("/orders/:id(\\d+)"), [
        { kind: "literal", value: "orders" },
        { kind: "param", name: "id" },
    ]);
    const files = parseRoutePath("/files/*");
    const call = (p) => p.split("/").filter(Boolean).map((v) => ({ kind: "literal", value: v }));
    assert.ok(templateMatch(files, call("/files/a/b.png")));
    assert.ok(templateMatch(files, call("/files")));
    assert.ok(!templateMatch(files, call("/images/a.png")));
    assert.deepStrictEqual(routeKeys('app.get(["/a", "/b"], h);'), ["GET /a @app", "GET /b @app"]);
    assert.deepStrictEqual(routeKeys("app.get(`/t`, h);"), ["GET /t @app"]);
});

test("E2: an unreadable route path is noted only when the call is route-shaped", () => {
    const notesOf = (src) => analyzeExpressFile(src, "app.js").notes.map((n) => n.kind);
    assert.deepStrictEqual(notesOf("app.get(/^\\/old/, (q, s) => s.end());"), ["unresolved-route-path"]);
    assert.deepStrictEqual(notesOf("app.get(PATH, (q, s) => s.end());"), ["unresolved-route-path"]);
    assert.deepStrictEqual(notesOf("cache.get(key); map.get(id, fallback);"), []);
});

test("E3: ORDER BY / GROUP BY may name a SELECT-list alias; WHERE and expressions may not", () => {
    assert.deepStrictEqual(schemaRules("SELECT user_id, COUNT(*) AS n FROM orders GROUP BY user_id ORDER BY n DESC").findings, []);
    assert.deepStrictEqual(schemaRules("SELECT SUM(total) AS spent, user_id AS u FROM orders GROUP BY u ORDER BY spent").findings, []);
    // Not an alias, not a column: still DR-2.
    assert.deepStrictEqual(schemaRules("SELECT id AS n FROM orders ORDER BY totl").findings, ["DR-2 orders.totl"]);
    // Postgres rejects aliases in WHERE and inside ORDER BY expressions, so those stay checked.
    assert.deepStrictEqual(schemaRules("SELECT total AS t FROM orders WHERE t > 5").findings, ["DR-2 orders.t"]);
    assert.deepStrictEqual(schemaRules("SELECT total AS t FROM orders ORDER BY t + 1").findings, ["DR-2 orders.t"]);
    // An alias of the inner SELECT does not leak into the outer ORDER BY.
    assert.deepStrictEqual(
        schemaRules("SELECT id FROM users WHERE id IN (SELECT user_id AS n FROM orders ORDER BY n) ORDER BY n").findings,
        ["DR-2 users.n"],
    );
});

test("E4: UPDATE ... FROM checks SET and target columns against the target, the rest by scope", () => {
    const ok = schemaRules("UPDATE orders SET total = total + 1 FROM users u WHERE orders.user_id = u.id AND u.email = $1");
    assert.deepStrictEqual(ok.findings, []);
    assert.deepStrictEqual(ok.query.tableRefs, ["orders", "users"], "the UPDATE target comes first");
    assert.deepStrictEqual(schemaRules("UPDATE orders SET totl = 1 FROM users u WHERE orders.user_id = u.id").findings, [
        "DR-2 orders.totl",
    ]);
    // email exists only on users: as a SET target of orders it is still drift.
    assert.deepStrictEqual(schemaRules("UPDATE orders SET email = $1 FROM users u WHERE orders.user_id = u.id").findings, [
        "DR-2 orders.email",
    ]);
    // A plain UPDATE (no FROM) is unchanged.
    assert.deepStrictEqual(schemaRules("UPDATE users SET email = $1 WHERE id = $2").query.tableRefs, ["users"]);
});

// ---- Run E2: DDL robustness, views, computed mount prefixes, client methods, SQL idioms ----
const { splitStatements } = require("../src/parsers/schema-ddl");
const { methodServes } = require("../src/parsers/path-template");
const tableShape = (ddl) =>
    parseSchemaSql(ddl).tables.map((t) => `${t.name}(${t.columns.map((c) => `${c.name}${c.nullable ? "" : "!"}`).join(",")})`);

test("E5: a dollar-quoted function body does not split; non-table DDL is passed over without a note", () => {
    const ddl = "CREATE FUNCTION f() RETURNS trigger AS $$ BEGIN NEW.x = 1; RETURN NEW; END; $$ LANGUAGE plpgsql; CREATE TABLE t (id INT);";
    assert.strictEqual(splitStatements(ddl).length, 2);
    const r = parseSchemaSql(`${ddl} CREATE TRIGGER g BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION f();`);
    assert.deepStrictEqual(r.tables.map((t) => t.name), ["t"]);
    assert.deepStrictEqual(r.notes, []);
    // $1 is a parameter, not a dollar quote.
    assert.strictEqual(splitStatements("SELECT $1; SELECT 2").length, 2);
});

test("E5: a column type the parser does not know (CITEXT, an ENUM) keeps the table and its declared type", () => {
    const r = parseSchemaSql("CREATE TYPE mood AS ENUM ('a'); CREATE TABLE u (id SERIAL PRIMARY KEY, email CITEXT NOT NULL, m mood)");
    assert.deepStrictEqual(r.tables.map((t) => t.columns.map((c) => `${c.name}:${c.type}:${c.nullable ? "null" : "notnull"}`)), [
        ["id:SERIAL:notnull", "email:CITEXT:notnull", "m:MOOD:null"],
    ]);
    assert.deepStrictEqual(r.notes, []);
});

test("E5: views and materialized views are relations with the SELECT's output columns", () => {
    const ddl = [
        "CREATE TABLE orders (id SERIAL PRIMARY KEY, user_id INT NOT NULL, total NUMERIC NOT NULL);",
        "CREATE VIEW v AS SELECT user_id, SUM(total) AS spent, COUNT(*) FROM orders GROUP BY user_id;",
        "CREATE MATERIALIZED VIEW mv AS SELECT o.* FROM orders o;",
        "CREATE VIEW named (a, b) AS SELECT id, total FROM orders;",
        "CREATE VIEW blind AS SELECT * FROM external_table;",
    ].join("\n");
    const tables = parseSchemaSql(ddl).tables;
    const cols = (name) => tables.find((t) => t.name === name).columns.map((c) => c.name);
    assert.deepStrictEqual(cols("v"), ["user_id", "spent", "count"]);
    assert.deepStrictEqual(cols("mv"), ["id", "user_id", "total"]);
    assert.deepStrictEqual(cols("named"), ["a", "b"]);
    assert.ok(tables.find((t) => t.name === "blind").opaque, "* over an unknown table makes the view opaque");
    // DROP VIEW removes it again.
    assert.ok(!tableShape(`${ddl} DROP VIEW v;`).some((t) => t.startsWith("v(")));
});

test("E5: migrations apply DROP TABLE and ALTER COLUMN SET / DROP NOT NULL", () => {
    assert.deepStrictEqual(
        tableShape("CREATE TABLE a (id INT, n TEXT, m TEXT NOT NULL); CREATE TABLE b (id INT); DROP TABLE IF EXISTS b; ALTER TABLE a ALTER COLUMN n SET NOT NULL; ALTER TABLE a ALTER COLUMN m DROP NOT NULL;"),
        ["a(id,n!,m)"],
    );
});

test("E6: computed mount prefixes are read from constants; an unreadable one matches by trailing segments", () => {
    const known = routesOf({
        "server/app.js": [
            'const app = require("express")(); const API = "/api"; const v = "v2";',
            'app.use(API + "/users", require("./r")); app.use(`${API}/${v}/items`, require("./r2"));',
        ].join("\n"),
        "server/r.js": 'const r = require("express").Router(); r.get("/", (q, s) => s.json([])); module.exports = r;',
        "server/r2.js": 'const r = require("express").Router(); r.get("/", (q, s) => s.json([])); module.exports = r;',
    });
    assert.deepStrictEqual(known.routes, ["GET /api/users", "GET /api/v2/items"]);
    const unknown = routesOf({
        "server/app.js": 'const app = require("express")(); app.use(config.apiPrefix, require("./r"));',
        "server/r.js": 'const r = require("express").Router(); r.get("/things", (q, s) => s.json([])); module.exports = r;',
        "client/a.js": 'export const a = () => fetch("/anything/here/things"); export const b = () => fetch("/stuff");',
    });
    assert.deepStrictEqual(unknown.findings, ["CR-1 GET /stuff"], "a call that matches no tail still 404s");
    // Middleware identifiers are not prefixes.
    const mw = routesOf({
        "server/app.js": 'const app = require("express")(); const auth = require("./auth"); app.use(auth, require("./r"));',
        "server/auth.js": "module.exports = (q, s, n) => n();",
        "server/r.js": 'const r = require("express").Router(); r.get("/x", (q, s) => s.end()); module.exports = r;',
    });
    assert.deepStrictEqual(mw.routes, ["GET /x"]);
});

test("E6: app.get(name) with no handler is a setting, not a route", () => {
    assert.deepStrictEqual(routeKeys('app.get("port"); req.get("Content-Type"); app.get("/a", h);'), ["GET /a @app"]);
});

test("E7: HEAD is served by GET routes and OPTIONS by any route; a non-constant method is skipped", () => {
    assert.ok(methodServes("GET", "HEAD") && methodServes("POST", "OPTIONS") && !methodServes("GET", "POST"));
    const calls = (src) => parseReactSource(src, "a.ts");
    const methodsOf = (src) => calls(src).calls.map((c) => c.method);
    assert.deepStrictEqual(methodsOf('fetch("/a", { method: "POST" } as RequestInit);'), ["POST"]);
    assert.deepStrictEqual(methodsOf('const o = { method: "DELETE" }; fetch("/a", o);'), ["DELETE"]);
    assert.deepStrictEqual(methodsOf('const M = "PUT"; fetch("/a", { method: M });'), ["PUT"]);
    const dynamic = calls("export const f = (m) => fetch('/a', { method: m });");
    assert.deepStrictEqual(dynamic.calls, []);
    assert.deepStrictEqual(dynamic.notes.map((n) => n.reason), ["dynamic-method"]);
    assert.deepStrictEqual(calls("const d = {}; fetch('/a', { ...d });").notes.map((n) => n.reason), ["dynamic-method"]);
    assert.deepStrictEqual(methodsOf("fetch('/a');"), ["GET"]);
});

test("E8: row locks, EXCLUDED and ORDER BY after UNION", () => {
    assert.deepStrictEqual(schemaRules("SELECT id FROM users WHERE id = $1 FOR UPDATE SKIP LOCKED").findings, []);
    assert.deepStrictEqual(schemaRules("SELECT emial FROM users FOR SHARE").findings, ["DR-2 users.emial"]);
    assert.deepStrictEqual(
        schemaRules("INSERT INTO users (email) VALUES ($1) ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email").findings,
        [],
    );
    assert.deepStrictEqual(
        schemaRules("INSERT INTO users (email) VALUES ($1) ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.emial").findings,
        ["DR-2 users.emial"],
    );
    assert.deepStrictEqual(schemaRules("SELECT email FROM users UNION SELECT user_id FROM orders ORDER BY email").findings, []);
    assert.deepStrictEqual(schemaRules("SELECT email FROM users UNION SELECT user_id FROM orders ORDER BY totl").findings, [
        "DR-2 orders.totl",
    ]);
});

// ---- Run E3: third edge-case sweep -------------------------------------------------------------------------------

const { naturalCompare, upMigrationText, isDownMigration } = require("../src/check");
const { isCatchAll, isStaticAssetCall } = require("../src/rules/client-server");
const { parseRoutePath: routePathE3 } = require("../src/parsers/path-template");

const ruleList = (r) => r.findings.map((f) => `${f.rule} ${f.table || f.method || ""}${f.column ? "." + f.column : ""}${f.path ? " " + f.path : ""}`);

test("E9: migration files apply in natural order; rollback files and down sections are skipped", () => {
    const names = ["10_rename.sql", "2_add.sql", "1_init.sql", "V10__c.sql", "V2__b.sql", "20240101_x.sql"];
    assert.deepStrictEqual(["002_b.sql", "010_c.sql", "001_a.sql"].sort(naturalCompare), ["001_a.sql", "002_b.sql", "010_c.sql"]);
    assert.deepStrictEqual([...names].sort(naturalCompare), [
        "1_init.sql",
        "2_add.sql",
        "10_rename.sql",
        "20240101_x.sql",
        "V2__b.sql",
        "V10__c.sql",
    ]);
    assert.ok(isDownMigration("001_users.down.sql") && isDownMigration("002-down.sql") && isDownMigration("U3__undo.sql"));
    assert.ok(!isDownMigration("001_users.up.sql") && !isDownMigration("003_countdown.sql") && !isDownMigration("V3__x.sql"));
    const text = "-- migrate:up\nCREATE TABLE a (id INT);\n-- migrate:down\nDROP TABLE a;\n";
    assert.strictEqual(upMigrationText(text).trim(), "CREATE TABLE a (id INT);");
    const goose = "-- +goose Up\nALTER TABLE a ADD COLUMN b INT;\n-- +goose Down\nALTER TABLE a DROP COLUMN b;\n";
    assert.strictEqual(upMigrationText(goose).trim(), "ALTER TABLE a ADD COLUMN b INT;");
    assert.strictEqual(upMigrationText("CREATE TABLE a (id INT);").trim(), "CREATE TABLE a (id INT);");
});

test("E9: a root migrations/ folder is used (ALTER-only files kept); db/schema.sql still wins over it", () => {
    const query = 'const pool = require("./db"); pool.query("SELECT id, email FROM users");\n';
    const root = tempProject({
        "migrations/1_init.sql": "CREATE TABLE users (id SERIAL PRIMARY KEY);\n",
        "migrations/2_email.sql": "ALTER TABLE users ADD COLUMN email TEXT;\n",
        "migrations/10_rename.sql": "ALTER TABLE users RENAME COLUMN email TO mail;\n",
        "migrations/2_email.down.sql": "ALTER TABLE users DROP COLUMN email;\n",
        "server/q.js": query,
    });
    const both = tempProject({
        "db/schema.sql": "CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT);\n",
        "migrations/1_init.sql": "CREATE TABLE users (id SERIAL PRIMARY KEY);\n",
        "server/q.js": query,
    });
    const loose = tempProject({
        "sql/001_init.sql": "CREATE TABLE users (id SERIAL PRIMARY KEY);\n",
        "sql/002_email.sql": "ALTER TABLE users ADD COLUMN email TEXT;\n",
        "server/q.js": query,
    });
    try {
        assert.deepStrictEqual(
            resolveTargets(root).schemaFiles.map((f) => path.basename(f)),
            ["1_init.sql", "2_email.sql", "10_rename.sql"],
        );
        assert.deepStrictEqual(ruleList(check(root)), ["DR-2 users.email"], "10_rename runs last, so email is renamed");
        assert.deepStrictEqual(check(both).findings, [], "db/schema.sql is used before a migrations/ folder");
        assert.deepStrictEqual(check(loose).findings, [], "an ALTER-only file next to a CREATE TABLE file is applied");
    } finally {
        [root, both, loose].forEach(cleanup);
    }
});

test("E10: a generated column keeps its table; an unreadable CREATE TABLE is kept by name and is opaque", () => {
    const gen = parseSchemaSql("CREATE TABLE u (a TEXT NOT NULL, b TEXT, full_name TEXT GENERATED ALWAYS AS (a || ' ' || b) STORED, z INT);");
    assert.deepStrictEqual(gen.notes, []);
    assert.deepStrictEqual(gen.tables[0].columns.map((c) => c.name), ["a", "b", "full_name", "z"]);
    assert.strictEqual(gen.tables[0].columns[2].isIdentity, true, "the database computes it, so INSERT need not name it");

    const kept = parseSchemaSql("CREATE TABLE b (id UUID PRIMARY KEY, period tstzrange, EXCLUDE USING gist (period WITH &&));");
    assert.strictEqual(kept.tables.length, 1);
    assert.strictEqual(kept.tables[0].name, "b");
    assert.strictEqual(kept.tables[0].opaque, true);
    assert.strictEqual(kept.tables[0].keptByName, true);
    assert.deepStrictEqual(kept.tables[0].columns.map((c) => c.name), ["id", "period"]);
    assert.ok(kept.tables[0].columns.every((c) => c.nullable && c.hasDefault), "DR-4 never fires on a table it cannot read");
    assert.match(kept.notes[0].detail, /kept by name/);

    const part = parseSchemaSql("CREATE TABLE e (id INT, at DATE) PARTITION BY RANGE (at); CREATE TABLE e1 PARTITION OF e FOR VALUES FROM ('2024-01-01') TO ('2025-01-01');");
    assert.strictEqual(part.tables.find((t) => t.name === "e1").opaque, true, "a partition lists no columns of its own");

    const root = tempProject({
        "db/schema.sql":
            "CREATE TABLE users (id SERIAL PRIMARY KEY, name TEXT NOT NULL);\n" +
            "CREATE TABLE b (id UUID PRIMARY KEY, user_id INT NOT NULL, period tstzrange, EXCLUDE USING gist (period WITH &&));\n",
        "server/q.js":
            'const pool = require("./db");\npool.query("SELECT id, room FROM b");\npool.query("INSERT INTO b (user_id) VALUES ($1)", [1]);\n' +
            'pool.query("SELECT nmae FROM users");\npool.query("SELECT id FROM bz");\n',
    });
    try {
        const r = check(root);
        assert.deepStrictEqual(ruleList(r).sort(), ["DR-1 bz", "DR-2 users.nmae"]);
        assert.ok(r.notes.some((n) => n.kind === "view-column-skip" && /table b /.test(n.detail)));
    } finally {
        cleanup(root);
    }
});

test("E11: a catch-all route only notes the calls it alone answers; a file path is a static asset", () => {
    const tpl = (p) => routePathE3(p);
    assert.ok(isCatchAll({ pathTemplate: tpl("*") }) && isCatchAll({ pathTemplate: tpl("/api/*") }));
    assert.ok(!isCatchAll({ pathTemplate: tpl("/api/files/*") }) && !isCatchAll({ pathTemplate: tpl("/api/users") }));
    assert.ok(isStaticAssetCall({ pathTemplate: tpl("/config.json") }));
    assert.ok(!isStaticAssetCall({ pathTemplate: tpl("/api/users") }) && !isStaticAssetCall({ pathTemplate: tpl("/api/users/:id") }));

    const server =
        'const express = require("express"); const app = express();\n' +
        'app.get("/api/users", (q, s) => s.json([]));\napp.get("*", (q, s) => s.sendFile("index.html"));\nmodule.exports = app;\n';
    const withCatchAll = tempProject({
        "server/app.js": server,
        "client/a.js": 'fetch("/api/userz"); fetch("/config.json"); fetch("/api/users", { method: "POST" }); fetch("/api/users");\n',
    });
    const noCatchAll = tempProject({
        "server/app.js": server.replace(/app\.get\("\*".*\n/, ""),
        "client/a.js": 'fetch("/api/userz"); fetch("/config.json");\n',
    });
    try {
        let r = check(withCatchAll);
        assert.deepStrictEqual(ruleList(r), ["CR-2 POST /api/users"], "GET * does not serve POST");
        assert.strictEqual(r.notes.filter((n) => n.kind === "catch-all-route-skip").length, 2);
        r = check(noCatchAll);
        assert.deepStrictEqual(ruleList(r), ["CR-1 GET /api/userz"]);
        assert.strictEqual(r.notes.filter((n) => n.kind === "static-asset-skip").length, 1);
    } finally {
        [withCatchAll, noCatchAll].forEach(cleanup);
    }
});

test("E12: app.use mounts every router argument, including arrays; middleware adds no routes", () => {
    const router = (p) => `const r = require("express").Router(); r.get("${p}", (q, s) => s.json([])); module.exports = r;\n`;
    const root = tempProject({
        "server/app.js":
            'const express = require("express"); const app = express(); const auth = require("./auth");\n' +
            'app.use("/api", require("./a"), require("./b"));\napp.use("/v2", [require("./c"), require("./d")]);\n' +
            'app.use("/admin", auth, require("./e"));\nmodule.exports = app;\n',
        "server/auth.js": "module.exports = (q, s, n) => n();\n",
        "server/a.js": router("/a"),
        "server/b.js": router("/b"),
        "server/c.js": router("/c"),
        "server/d.js": router("/d"),
        "server/e.js": router("/e"),
        "client/x.js": 'fetch("/api/a"); fetch("/api/b"); fetch("/v2/c"); fetch("/v2/d"); fetch("/admin/e"); fetch("/api/c");\n',
    });
    try {
        assert.deepStrictEqual(ruleList(check(root)), ["CR-1 GET /api/c"]);
    } finally {
        cleanup(root);
    }
});

// ---- Run E4: real-repo shakedown -------------------------------------------------------------------------------

test("E13: axios instances: a local module named axios is not the package; instance bases are applied", () => {
    const server =
        'const express = require("express"); const app = express();\n' +
        'app.get("/api/tasks", (q, s) => s.json([])); app.get("/api/v1/items/:id", (q, s) => s.json({}));\nmodule.exports = app;\n';
    const root = tempProject({
        "server/app.js": server,
        "client/src/axios.js": 'import axios from "axios";\nconst baseURL = import.meta.env.VITE_API || "/api";\nexport default axios.create({ baseURL });\n',
        "client/src/items.js": 'import axios from "axios";\nexport const items = axios.create({ baseURL: "http://localhost:3001/api/v1/items" });\n',
        "client/src/wrapper.js": "export default { get: (u) => window.fetch(u) };\n",
        "client/src/http.js": 'const axios = require("axios");\nconst http = axios.create({ baseURL: "/api" });\nmodule.exports = http;\n',
        "client/src/calls.js":
            'import axios from "./axios";\nimport { items } from "./items";\nimport w from "./wrapper";\nimport http from "./http";\n' +
            'axios.get("/tasks"); http.get("/tasks"); http.get("/taskz"); items.get("/7"); items.get("/7/extra");\n',
        "client/src/other.js": 'import axios from "./wrapper";\naxios.get("/nothing");\n',
    });
    try {
        const r = check(root);
        assert.deepStrictEqual(ruleList(r).sort(), ["CR-1 GET /api/taskz", "CR-3 GET /api/v1/items/7/extra"].sort());
        assert.ok(
            r.notes.some((n) => n.kind === "unrecognized-http-client" && /other\.js/.test(n.sourceFile)),
            "a local wrapper imported as axios is noted, not checked as the axios package",
        );
    } finally {
        cleanup(root);
    }
});

test("E14: pg query config objects and SQL held in a constant are checked; a reassigned name is not", () => {
    const { queries, notes } = parseExpressSource(
        'const S = "SELECT a FROM t";\nconst Q = { text: "SELECT b FROM t WHERE c = $1", values: [1] };\n' +
        'pool.query(S); pool.query(Q); pool.query({ text: `SELECT d FROM t`, values: [x] });\n' +
        'let v = "SELECT e FROM t"; v = "SELECT f FROM t"; pool.query(v);\n' +
        'function g(sql) { return pool.query(sql); }\n',
        "q.js",
    );
    assert.strictEqual(queries.length, 3);
    assert.deepStrictEqual(queries.map((q) => q.tableRefs[0]), ["t", "t", "t"]);
    assert.deepStrictEqual(notes.filter((n) => n.kind === "unverifiable-query").map((n) => n.reason), ["identifier", "identifier"]);
});

test("E15: pg_dump ALTER ... SET DEFAULT / ADD GENERATED AS IDENTITY / DROP DEFAULT are applied", () => {
    const { tables, notes } = parseSchemaSql(
        "CREATE TABLE public.users (id integer NOT NULL, name text NOT NULL, created_at timestamptz NOT NULL);\n" +
        "ALTER TABLE ONLY public.users ALTER COLUMN id SET DEFAULT nextval('public.users_id_seq'::regclass);\n" +
        "ALTER TABLE public.users ALTER COLUMN created_at SET DEFAULT now();\n" +
        "CREATE TABLE p (id bigint NOT NULL, label text NOT NULL DEFAULT 'x');\n" +
        "ALTER TABLE p ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME p_id_seq START WITH 1);\n" +
        "ALTER TABLE p ALTER COLUMN label DROP DEFAULT;\n" +
        "ALTER TABLE p ADD FOREIGN KEY (id) REFERENCES users (id) ON DELETE CASCADE NOT VALID;\n",
    );
    const col = (t, c) => tables.find((x) => x.name === t).columns.find((x) => x.name === c);
    assert.strictEqual(col("users", "id").hasDefault, true);
    assert.strictEqual(col("users", "created_at").hasDefault, true);
    assert.strictEqual(col("users", "name").hasDefault, false);
    assert.strictEqual(col("p", "id").isIdentity, true);
    assert.strictEqual(col("p", "label").hasDefault, false);
    assert.deepStrictEqual(notes, [], "a constraint-only ALTER the parser rejects is passed over");
});

test("E16: src/ is the backend when another folder is the frontend and src/ loads express", () => {
    const root = tempProject({
        "src/app.js": 'import express from "express";\nconst app = express();\napp.get("/api/tasks", (q, s) => s.json([]));\nexport default app;\n',
        "frontend/src/a.js": 'fetch("/api/tasks"); fetch("/api/task");\n',
    });
    const onlySrc = tempProject({ "src/a.js": 'fetch("/api/x");\n' });
    try {
        assert.deepStrictEqual(ruleList(check(root)), ["CR-1 GET /api/task"]);
        assert.ok(check(onlySrc).notes.some((n) => n.kind === "backend-not-located"), "src/ alone stays the frontend");
    } finally {
        [root, onlySrc].forEach(cleanup);
    }
});

// ---- Run E5: TypeScript backends -----------------------------------------------------------------------------
const { toJavaScript } = require("../src/parsers/ts-strip");
const acornForTests = require("acorn");
const parsesAsJs = (code) =>
    acornForTests.parse(code, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true });

test("E5: TypeScript types are blanked out; the JavaScript and every line number stay", () => {
    const ts = [
        'import express, { type Express, Request } from "express";',
        'import type { Server } from "http";',
        "interface Body { name: string }",
        "type Id = string;",
        "const app: Express = express();",
        'app.get("/a/:id", (req: Request<{ id: Id }>, res): void => {',
        "    const { name } = req.body as Body;",
        "    const n = (req.query.n as string)!;",
        "    res.json(<unknown>{ name, n } satisfies object);",
        "});",
        "export default app;",
    ].join("\n");
    const { code, reason } = toJavaScript(ts, "server/app.ts");
    assert.strictEqual(reason, null);
    assert.strictEqual(code.split("\n").length, ts.split("\n").length);
    parsesAsJs(code);
    assert.ok(/app\.get\("\/a\/:id"/.test(code.split("\n")[5]), "the route stays on line 6");
    assert.ok(!/interface|Request<|as Body|satisfies|: Express/.test(code), code);
    assert.strictEqual(toJavaScript("const x = 1;", "a.js").code, "const x = 1;", ".js files are untouched");
});

test("E5: enum and constructor parameter properties parse; decorators are not attempted", () => {
    const enumTs = 'enum Role { Admin = "admin", User = "user" }\nconst r = Role.Admin;\n';
    parsesAsJs(toJavaScript(enumTs, "a.ts").code);
    const classTs = "class S { constructor(private readonly db: Db, public n = 1) {} }\n";
    const js = toJavaScript(classTs, "a.ts").code;
    parsesAsJs(js);
    assert.ok(!/private|readonly|public/.test(js), js);
    const decorated = toJavaScript("@injectable()\nclass C {}\n", "a.ts");
    assert.strictEqual(decorated.code, null);
    assert.ok(/decorator/.test(decorated.reason));
});

test("E5: a route file that cannot be parsed makes its mount scope opaque, not a source of CR-1", () => {
    const root = path.join(__dirname, "..", "fixtures", "seed-cr1-beside-unparsed-route-file");
    const result = check(root);
    assert.deepStrictEqual(
        result.findings.map((f) => `${f.rule} ${f.method} ${f.path}`),
        ["CR-1 GET /api/ghosts"],
        "only the call outside /api/users is reported",
    );
    assert.strictEqual(result.notes.filter((n) => n.kind === "unparsed-route-file-skip").length, 2);
});

test("E5: a TypeScript `this` parameter is blanked with its comma", () => {
    const ts = "function h(this: Window, e: Event) { return e; }\nconst o = { m(this: void) { return 1; } };\n";
    const { code, reason } = toJavaScript(ts, "a.ts");
    assert.strictEqual(reason, null);
    parsesAsJs(code);
    assert.strictEqual(code.split("\n").length, ts.split("\n").length);
    assert.ok(!/this/.test(code), code);
});

test("E5: an unparseable entry file that only mounts routers is opaque too", () => {
    const root = tempProject({
        "server/app.js": 'const express = require("express"); const app = express();\napp.use("/api", require("./r"));\nconst = ;\n',
        "server/r.js": 'const r = require("express").Router(); r.get("/x", (q, s) => s.json({})); module.exports = r;\n',
        "client/a.js": 'export const f = () => fetch("/api/x");\nexport const g = () => fetch("/api/y");\n',
    });
    try {
        const result = check(root);
        assert.deepStrictEqual(result.findings.filter((f) => f.rule === "CR-1"), [], "no CR-1 behind an unparsed mount file");
        assert.ok(result.notes.some((n) => n.kind === "unparsed-route-file-skip"));
    } finally {
        cleanup(root);
    }
});

function main() {
    let passed = 0;
    const failures = [];

    console.log("VS-1 unit tests\n");
    for (const { name, fn } of tests) {
        try {
            fn();
            passed++;
            console.log(`  PASS  ${name}`);
        } catch (err) {
            failures.push({ name, err });
            console.log(`  FAIL  ${name}`);
            console.log(`          ${err.message.split("\n")[0]}`);
        }
    }

    console.log(`\n${passed}/${tests.length} unit tests passed`);
    return failures.length === 0 ? 0 : 1;
}

if (require.main === module) process.exitCode = main();
module.exports = { main };
