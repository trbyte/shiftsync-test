const express = require("express");
const { Pool } = require("pg");
const router = express.Router();
const pool = new Pool();

router.get("/", async (req, res) => {
    const { rows } = await pool.query("SELECT id, name, price FROM items");
    res.json(rows);
});

router.get("/:id", async (req, res) => {
    const { rows } = await pool.query("SELECT id, name, price FROM items WHERE id = $1", [req.params.id]);
    res.json(rows[0]);
});

router.post("/", async (req, res) => {
    const { name, price } = req.body;
    await pool.query("INSERT INTO items (name, price) VALUES ($1, $2)", [name, price]);
    res.status(201).json({ ok: true });
});

module.exports = router;
