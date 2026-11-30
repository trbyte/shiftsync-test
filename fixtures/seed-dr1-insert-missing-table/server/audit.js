const { Pool } = require("pg");
const pool = new Pool();

async function audit(action) {
    // Seeded DR-1: audit_log is not in the schema.
    await pool.query("INSERT INTO audit_log (action) VALUES ($1)", [action]);
}

module.exports = { audit };
