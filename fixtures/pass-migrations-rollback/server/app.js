const pool = require('./db');
async function run(a, b) {
  await pool.query('SELECT id, name, bio FROM users');
  await pool.query('INSERT INTO posts (user_id, title) VALUES ($1, $2)', [a, b]);
}
module.exports = { run };
