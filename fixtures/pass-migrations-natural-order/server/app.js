const express = require('express'); const pool = require('./db'); const app = express();
app.get('/api/users', async (req, res) => { const r = await pool.query('SELECT id, name, email_address FROM users'); res.json(r.rows); });
module.exports = app;
