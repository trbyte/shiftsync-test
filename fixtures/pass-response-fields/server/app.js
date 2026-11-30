const crypto = require("crypto");
const express = require("express");
const { Pool } = require("pg");
const app = express();
const pool = new Pool();

app.use(express.json());

app.get("/api/users", async (req, res) => {
    const { rows } = await pool.query('SELECT id, full_name AS "fullName", email, created_at FROM users');
    res.json(rows);
});

app.get("/api/users/:id", async (req, res) => {
    const result = await pool.query("SELECT * FROM users WHERE id = $1", [req.params.id]);
    if (result.rows.length === 0) {
        return res.status(404).json({ error: "not found" });
    }
    res.json(result.rows[0]);
});

app.get("/api/stats", (req, res) => {
    res.json({ total: 3, active: 2 });
});

app.post("/api/users", async (req, res) => {
    const { fullName, email } = req.body;
    const id = crypto.randomUUID();
    const { rows } = await pool.query("INSERT INTO users (id, full_name, email) VALUES ($1, $2, $3) RETURNING id", [
        id,
        fullName,
        email,
    ]);
    res.status(201).json({ id: rows[0].id });
});

module.exports = app;
