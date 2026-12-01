"use strict";
/**
 * test/contract-cases.js — edge cases for the Run B field-contract rules (CR-4, CR-5, XR-1) and their D3 skip notes.
 * Each case is a tiny project (schema + one Express file + one React file) with the exact findings and
 * unresolved-* notes it must produce. Used by test/unit.js.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { check } = require("../src/check");

const SCHEMA = `CREATE TABLE users (id SERIAL PRIMARY KEY, full_name TEXT NOT NULL, email TEXT NOT NULL, bio TEXT, created_at TIMESTAMP DEFAULT NOW());`;
const HEAD = `const express = require("express"); const { Pool } = require("pg"); const app = express(); const pool = new Pool();\n`;

const cases = {
    "rest destructure in handler -> CR-4 skip": {
        server: `app.post("/api/u", (req, res) => { const { name, ...rest } = req.body; res.json({ ok: true }); });`,
        client: `axios.post("/api/u", { name: "a", junk: 1 });`,
        want: { findings: [], notes: ["unresolved-body-contract"] },
    },
    "console.log(req.body) -> CR-4 skip": {
        server: `app.post("/api/u", (req, res) => { console.log(req.body); const { name } = req.body; res.json({ ok: true }); });`,
        client: `axios.post("/api/u", { name: "a", junk: 1 });`,
        want: { findings: [], notes: ["unresolved-body-contract"] },
    },
    "imported middleware -> CR-4 skip": {
        server: `const { auth } = require("./auth"); app.post("/api/u", auth, (req, res) => { const { name } = req.body; res.json({ ok: true }); });`,
        client: `axios.post("/api/u", { name: "a", junk: 1 });`,
        want: { findings: [], notes: ["unresolved-body-contract"] },
    },
    "express.json() route middleware is harmless -> CR-4 fires": {
        server: `app.post("/api/u", express.json(), (req, res) => { const { name } = req.body; res.json({ ok: true }); });`,
        client: `axios.post("/api/u", { name: "a", junk: 1 });`,
        want: { findings: ["CR-4 junk"], notes: [] },
    },
    "default value -> optional, validated elsewhere ignored": {
        server: `app.post("/api/u", (req, res) => { const { name, bio = "" } = req.body; if (!bio) return res.status(400).json({ e: 1 }); res.json({ ok: true }); });`,
        client: `axios.post("/api/u", { name: "a" });`,
        want: { findings: [], notes: [] },
    },
    "typeof validation is not proof of required": {
        server: `app.post("/api/u", (req, res) => { const { name, email } = req.body; if (typeof email !== "string") return res.status(400).json({ e: 1 }); res.json({ ok: true }); });`,
        client: `axios.post("/api/u", { name: "a" });`,
        want: { findings: [], notes: [] },
    },
    "renamed destructure feeds NOT NULL insert": {
        server: `app.post("/api/u", async (req, res) => { const { name: fullName, mail } = req.body; await pool.query("INSERT INTO users (full_name, email) VALUES ($1, $2)", [fullName, mail]); res.json({ ok: true }); });`,
        client: `axios.post("/api/u", { mail: "x" });`,
        want: { findings: ["CR-4 name"], notes: [] },
    },
    "nullable column is not required": {
        server: `app.post("/api/u", async (req, res) => { const { email, full_name, bio } = req.body; await pool.query("INSERT INTO users (full_name, email, bio) VALUES ($1, $2, $3)", [full_name, email, bio]); res.json({ ok: true }); });`,
        client: `axios.post("/api/u", { email: "x", full_name: "y" });`,
        want: { findings: [], notes: [] },
    },
    "response spread -> CR-5 skip": {
        server: `app.get("/api/u", (req, res) => { const u = {}; res.json({ ...u, id: 1 }); });`,
        client: `async function f() { const { data } = await axios.get("/api/u"); return data.anything; }`,
        want: { findings: [], notes: ["unresolved-response-shape"] },
    },
    "rows.map response -> skip, not XR-1": {
        server: `app.get("/api/u", async (req, res) => { const { rows } = await pool.query("SELECT id FROM users"); res.json(rows.map((r) => ({ x: r.id }))); });`,
        client: `async function f() { const { data } = await axios.get("/api/u"); return data.map((u) => u.x); }`,
        want: { findings: [], notes: ["unresolved-response-shape"] },
    },
    "optional chaining + then(r => r.data).then(list)": {
        server: `app.get("/api/u", async (req, res) => { const { rows } = await pool.query("SELECT id, email FROM users"); res.json(rows); });`,
        client: `function f(set) { return axios.get("/api/u").then((r) => r.data).then((list) => list?.map((u) => u?.email + u.full_name)); }`,
        want: { findings: ["XR-1 full_name"], notes: [] },
    },
    "unnamed expression column -> skip not fire": {
        server: `app.get("/api/u", async (req, res) => { const { rows } = await pool.query("SELECT id, id + 1 FROM users"); res.json(rows); });`,
        client: `async function f() { const { data } = await axios.get("/api/u"); return data.map((u) => u.next); }`,
        want: { findings: [], notes: ["unresolved-response-shape"] },
    },
    "unquoted camel alias is folded by Postgres -> XR-1": {
        server: `app.get("/api/u", async (req, res) => { const { rows } = await pool.query("SELECT id, full_name AS fullName FROM users"); res.json(rows); });`,
        client: `async function f() { const { data } = await axios.get("/api/u"); return data.map((u) => u.fullName); }`,
        want: { findings: ["XR-1 fullName"], notes: [] },
    },
    "COUNT(*) is returned as count": {
        server: `app.get("/api/n", async (req, res) => { const { rows } = await pool.query("SELECT COUNT(*) FROM users"); res.json(rows[0]); });`,
        client: `async function f() { const r = await fetch("/api/n"); const d = await r.json(); return d.count; }`,
        want: { findings: [], notes: [] },
    },
    "INSERT without RETURNING sends no columns -> XR-1": {
        server: `app.post("/api/u", async (req, res) => { const { email, full_name } = req.body; const result = await pool.query("INSERT INTO users (email, full_name) VALUES ($1, $2)", [email, full_name]); res.json(result.rows[0]); });`,
        client: `async function f() { const { data } = await axios.post("/api/u", { email: "a", full_name: "b" }); return data.id; }`,
        want: { findings: ["XR-1 id"], notes: [] },
    },
    "res.json(result) sends the pg Result -> skip": {
        server: `app.get("/api/u", async (req, res) => { const result = await pool.query("SELECT id FROM users"); res.json(result); });`,
        client: `async function f() { const { data } = await axios.get("/api/u"); return data.rows; }`,
        want: { findings: [], notes: ["unresolved-response-shape"] },
    },
    "setState(res.data) -> frontend skip": {
        server: `app.get("/api/u", (req, res) => res.json({ a: 1 }));`,
        client: `function f(set) { axios.get("/api/u").then((res) => set(res.data)); }`,
        want: { findings: [], notes: ["unresolved-response-use"] },
    },
    "nested destructure of axios data + CR-5": {
        server: `app.get("/api/u", (req, res) => res.json({ user: { id: 1 }, total: 2 }));`,
        client: `async function f() { const { data: { user, count } } = await axios.get("/api/u"); return [user, count]; }`,
        want: { findings: ["CR-5 count"], notes: [] },
    },
    "same-file named handler": {
        server: `async function create(req, res) { const { email } = req.body; res.status(201).json({ id: 1 }); } app.post("/api/u", create);`,
        client: `async function f() { const { data } = await axios.post("/api/u", { email: "a", emial: "b" }); return data.id; }`,
        want: { findings: ["CR-4 emial"], notes: [] },
    },
    "array index element and filter chain": {
        server: `app.get("/api/u", async (req, res) => { const { rows } = await pool.query("SELECT id, email FROM users"); res.json(rows); });`,
        client: `async function f() { const r = await fetch("/api/u"); const list = await r.json(); return [list[0].email, list.filter((u) => u.id).map((u) => u.email), list.length]; }`,
        want: { findings: [], notes: [] },
    },
    "data passed into JSX prop -> skip": {
        server: `app.get("/api/u", (req, res) => res.json({ a: 1 }));`,
        client: `async function f() { const { data } = await axios.get("/api/u"); return <List items={data} />; }`,
        want: { findings: [], notes: ["unresolved-response-use"] },
    },
    "GET with no body and response from req.query untouched": {
        server: `app.get("/api/u", (req, res) => { res.json({ q: req.query.q }); });`,
        client: `async function f() { const { data } = await axios.get("/api/u", { params: { q: 1 } }); return data.q; }`,
        want: { findings: [], notes: [] },
    },
};

/** Runs one case; returns { ok, got, kinds }. */
function runCase(c) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "shiftsync-case-"));
    try {
        const files = {
            "db/schema.sql": SCHEMA,
            "server/app.js": `${HEAD}${c.server}\nmodule.exports = app;\n`,
            "client/c.jsx": `import axios from "axios";\n${c.client}\n`,
        };
        for (const [rel, text] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
            fs.writeFileSync(path.join(root, rel), text);
        }
        const result = check(root);
        const got = result.findings.map((f) => `${f.rule} ${f.field || f.column || f.path}`).sort();
        const kinds = result.notes.map((n) => n.kind).filter((k) => k.startsWith("unresolved-")).sort();
        const ok =
            JSON.stringify(got) === JSON.stringify([...c.want.findings].sort()) &&
            JSON.stringify(kinds) === JSON.stringify([...c.want.notes].sort());
        return { ok, got, kinds };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

module.exports = { cases, runCase };
