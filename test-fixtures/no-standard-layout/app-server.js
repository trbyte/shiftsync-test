const express = require("express");
const { Pool } = require("pg");

const app = express();
const pool = new Pool();

app.use(express.json());

// GET /api/widgets — list all widgets
app.get("/api/widgets", async (req, res) => {
    const result = await pool.query("SELECT id, item_name, price FROM widgets");
    res.json(result.rows);
});

// POST /api/widgets — create a widget
app.post("/api/widgets", async (req, res) => {
    const { name, price } = req.body;
    // Deliberate drift: column is item_name but code inserts into name
    const result = await pool.query(
        "INSERT INTO widgets (name, price) VALUES ($1, $2) RETURNING *",
        [name, price]
    );
    res.status(201).json(result.rows[0]);
});

// GET /api/widgets/:id — get one widget
app.get("/api/widgets/:id", async (req, res) => {
    const result = await pool.query(
        "SELECT id, item_name, price FROM widgets WHERE id = $1",
        [req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: "not found" });
    res.json(result.rows[0]);
});

app.listen(3001, () => console.log("running on 3001"));

module.exports = app;
