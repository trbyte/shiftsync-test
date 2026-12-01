const express = require("express");
const { Pool } = require("pg");
const app = express();
const pool = new Pool();

app.get("/api/products", async (req, res) => {
    const { rows } = await pool.query("SELECT * FROM products");
    res.json(rows);
});

module.exports = app;
