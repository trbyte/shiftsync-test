const { Pool } = require("pg");
const pool = new Pool();

async function createUser(email) {
    // Seeded DR-4: full_name is NOT NULL with no default, and the INSERT omits it.
    await pool.query("INSERT INTO users (email) VALUES ($1)", [email]);
}

module.exports = { createUser };
