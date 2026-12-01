const express = require("express");
const { Pool } = require("pg");
const reports = require("./reports");
const { saveProfile } = require("./profiles");
const app = express();
const pool = new Pool();

app.use(express.json());

// Body handed to a helper: the keys it reads are not visible here (D3).
app.post("/api/profile", async (req, res) => {
    const body = req.body;
    await saveProfile(body);
    res.json({ ok: true });
});

app.get("/api/feed", async (req, res) => {
    const { rows } = await pool.query("SELECT id, title FROM posts");
    res.json(rows);
});

// Handler in another file: its response is not analyzed (D3).
app.get("/api/report", reports.build);

module.exports = app;
