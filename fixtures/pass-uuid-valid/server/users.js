const { Pool } = require("pg");
const pool = new Pool();

async function knownUser() {
    return pool.query("SELECT email FROM users WHERE id = '3f2b8c1e-9d4a-4b7e-8f2a-1c3d5e7f9a0b'");
}

async function byId(req) {
    return pool.query("SELECT email FROM users WHERE id = $1", [req.params.id]);
}

async function rename(id, email) {
    return pool.query("UPDATE users SET email = $1 WHERE id = $2", [email, id]);
}

async function byEmail() {
    return pool.query("SELECT id FROM users WHERE email = 'a@b.com'");
}

module.exports = { knownUser, byId, rename, byEmail };
