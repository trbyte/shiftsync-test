const pool = require("./db");
async function stats() {
    await pool.query("SELECT team, COUNT(*) AS n FROM users GROUP BY team ORDER BY n DESC");
    await pool.query("SELECT LOWER(name) AS lname FROM users ORDER BY lname");
    await pool.query("SELECT u.name, COUNT(p.id) AS post_count FROM users u LEFT JOIN posts p ON p.user_id = u.id GROUP BY u.name ORDER BY post_count DESC");
    await pool.query("SELECT name, CASE WHEN team IS NULL THEN 0 ELSE 1 END AS has_team FROM users ORDER BY has_team, name");
    await pool.query("SELECT date_trunc('day', NOW()) AS day, COUNT(*) AS total FROM posts GROUP BY day ORDER BY day");
    await pool.query("SELECT id, ROW_NUMBER() OVER (PARTITION BY team ORDER BY id) AS rn FROM users ORDER BY rn");
    await pool.query("SELECT u.id, (SELECT COUNT(*) FROM posts p WHERE p.user_id = u.id) AS n FROM users u ORDER BY n");
}
module.exports = { stats };
