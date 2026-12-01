const { Pool } = require("pg");
const pool = new Pool();

async function getProfile(userId) {
    // Seeded DR-1: user_profiles is not in the schema.
    const { rows } = await pool.query("SELECT bio FROM user_profiles WHERE user_id = $1", [userId]);
    return rows[0];
}

module.exports = { getProfile };
