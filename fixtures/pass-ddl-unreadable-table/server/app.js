const pool = require('./db');
async function run(a,b,c) {
  await pool.query('INSERT INTO users (first_name, last_name, "Email") VALUES ($1, $2, $3)', [a,b,c]);
  await pool.query('SELECT id, full_name, bio, created_at FROM users WHERE id = $1', [a]);
  await pool.query('INSERT INTO purchases (user_id, total) VALUES ($1, $2)', [a,b]);
  await pool.query('SELECT p.id, p.status, p.tags FROM purchases p WHERE p.user_id = $1', [a]);
  await pool.query('SELECT Id, First_Name FROM Users');
  await pool.query('SELECT id, period, room FROM bookings WHERE user_id = $1', [a]);
  await pool.query('INSERT INTO bookings (user_id) VALUES ($1)', [a]);
  await pool.query('SELECT id, at FROM events_2024');
}
module.exports = { run };
