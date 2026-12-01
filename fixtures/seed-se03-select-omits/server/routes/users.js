const express = require("express");
const { Pool } = require("pg");
const router = express.Router();
const pool = new Pool();

router.get("/", async (req, res) => {
    const { rows } = await pool.query("SELECT id, full_name FROM users");
    res.json(rows);
});

module.exports = router;
