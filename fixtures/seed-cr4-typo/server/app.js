const express = require("express");
const { Pool } = require("pg");
const app = express();
const pool = new Pool();

app.use(express.json());

app.post("/api/users", async (req, res) => {
    const { name, email } = req.body;
    const { rows } = await pool.query("INSERT INTO users (name, email) VALUES ($1, $2) RETURNING id", [name, email]);
    res.status(201).json({ id: rows[0].id });
});

module.exports = app;
