const { Pool } = require("pg");
const pool = new Pool();

async function findUser() {
    // Seeded SE-02 / DR-3: 'abc' is not a UUID; Postgres rejects it at runtime.
    const { rows } = await pool.query("SELECT id, email FROM users WHERE id = 'abc'");
    return rows[0];
}

module.exports = { findUser };
