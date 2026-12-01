const { Pool } = require("pg");
const pool = new Pool();

async function findUser() {
    // Seeded SE-02 / DR-3: the hardcoded bound value is not a UUID.
    const { rows } = await pool.query("SELECT id, email FROM users WHERE id = $1", ["not-a-uuid"]);
    return rows[0];
}

module.exports = { findUser };
