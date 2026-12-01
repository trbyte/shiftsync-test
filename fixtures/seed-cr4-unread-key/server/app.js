const express = require("express");
const { Pool } = require("pg");
const app = express();
const pool = new Pool();

app.use(express.json());

app.post("/api/posts", async (req, res) => {
    const { title, content } = req.body;
    await pool.query("INSERT INTO posts (title, content) VALUES ($1, $2)", [title, content]);
    res.status(201).json({ ok: true });
});

module.exports = app;
