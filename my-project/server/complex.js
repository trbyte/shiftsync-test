const { Pool } = require("pg");
const pool = new Pool();

async function getComplexData() {
    const res = await pool.query(
        "SELECT u.name, p.title FROM users u JOIN posts p ON u.id = p.user_id WHERE u.id = 'uuid-str'",
    );
    return res.rows;
}

async function updateViews() {
    await pool.query("UPDATE posts SET views = 'many' WHERE id = 1");
}

async function insertPost() {
    await pool.query("INSERT INTO posts (user_id, tittle, views) VALUES ('abc', 'My Post', 10)");
}

async function nullViolation() {
    await pool.query("UPDATE posts SET title = NULL WHERE id = 1");
}
