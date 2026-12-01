const pool = require("./db");
async function run(a, b) {
    await pool.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [a]);
    await pool.query("SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE SKIP LOCKED", [a]);
    await pool.query("INSERT INTO users (name, email) VALUES ($1, $2) ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name, updated_at = now() RETURNING id", [a, b]);
    await pool.query("SELECT name FROM users UNION SELECT title FROM posts ORDER BY name");
    await pool.query("SELECT meta -> 'prefs' ->> 'theme' AS theme, name || ' <' || email || '>' AS label FROM users ORDER BY label");
    await pool.query("SELECT id FROM users WHERE id = ANY($1::int[])", [a]);
    await pool.query("SELECT id, score FROM users ORDER BY score DESC NULLS LAST");
    await pool.query("SELECT p.id, p.title, u.name AS author FROM posts p INNER JOIN users u ON u.id = p.user_id ORDER BY author");
    await pool.query("SELECT COUNT(DISTINCT user_id) AS authors FROM posts");
    await pool.query("SELECT users.id, posts.title FROM users, posts WHERE posts.user_id = users.id");
}
module.exports = { run };
