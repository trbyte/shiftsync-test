const express = require("express");
const { Pool } = require("pg");
const app = express();
const pool = new Pool();

app.get("/api/members", async (req, res) => {
    const result = await pool.query('SELECT id, full_name AS "fullName" FROM members');
    res.json(result.rows);
});

module.exports = app;
