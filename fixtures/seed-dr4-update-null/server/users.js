const { Pool } = require("pg");
const pool = new Pool();

async function clearName(id) {
    // Seeded DR-4: explicit NULL written to a NOT NULL column.
    await pool.query("UPDATE users SET full_name = NULL WHERE id = $1", [id]);
}

module.exports = { clearName };
