const { Pool } = require("pg");
const pool = new Pool();

async function updateUser(id, value) {
    // Seeded DR-2: users has no column "nonexistent".
    return pool.query("UPDATE users SET nonexistent = $1 WHERE id = $2", [value, id]);
}

module.exports = { updateUser };
