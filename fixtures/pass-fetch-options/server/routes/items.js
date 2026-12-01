const express = require("express");
const { Pool } = require("pg");
const router = express.Router();
const pool = new Pool();

router.get("/", async (req, res) => {
    const { rows } = await pool.query("SELECT id, name, price FROM items");
    res.json(rows);
});

router.post("/", async (req, res) => {
    const { name, price } = req.body;
    const { rows } = await pool.query("INSERT INTO items (name, price) VALUES ($1, $2) RETURNING id, name, price", [
        name,
        price,
    ]);
    res.status(201).json(rows[0]);
});

module.exports = router;
