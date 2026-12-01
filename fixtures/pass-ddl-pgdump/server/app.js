const pool = require("./db");
async function f(id) {
  await pool.query("SELECT id, email, tags, meta->>'theme' AS theme, feeling FROM users WHERE id = $1", [id]);
  await pool.query("SELECT user_id, total FROM orders WHERE user_id = $1", [id]);
  await pool.query("SELECT user_id, total FROM order_totals WHERE user_id = $1", [id]);
  await pool.query("SELECT key, value FROM app.settings");
  await pool.query('SELECT "id", "order" FROM "user"');
  await pool.query("INSERT INTO users (email) VALUES ($1)", ["a"]);
}
module.exports = { f };
