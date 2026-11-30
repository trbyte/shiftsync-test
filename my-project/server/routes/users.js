const express = require("express");
const router = express.Router();
const { Pool } = require("pg");
const pool = new Pool();

// GET /api/users (when mounted at /api/users)
router.get("/", async (req, res) => {
    const result = await pool.query("SELECT id, name, email FROM users");
    res.json(result.rows);
});

// GET /api/users/:id
router.get("/:id", async (req, res) => {
    const result = await pool.query("SELECT id, name, email FROM users WHERE id = $1", [req.params.id]);
    res.json(result.rows[0]);
});

// PUT /api/users/:id
router.put("/:id", async (req, res) => {
    const { name } = req.body;
    await pool.query("UPDATE users SET name = $1 WHERE id = $2", [name, req.params.id]);
    res.json({ success: true });
});

module.exports = router;
