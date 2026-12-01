const pool = require("./db");
async function run(a, b) {
    // EXCLUDED is the insert target's proposed row: EXCLUDED.nmae is drift on users.
    await pool.query("INSERT INTO users (name, email) VALUES ($1, $2) ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.nmae", [a, b]);
    // A row lock does not hide drift.
    await pool.query("SELECT emial FROM users WHERE id = $1 FOR UPDATE", [a]);
}
module.exports = { run };
