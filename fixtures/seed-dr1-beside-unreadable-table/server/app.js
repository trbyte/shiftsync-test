const pool = require('./db');
async function run(a) {
  await pool.query('SELECT id, period FROM bookings WHERE id = $1', ['not-a-uuid']);
  await pool.query("SELECT id FROM bookings WHERE id = 'abc'");
  await pool.query('SELECT secret_col FROM bookings');
  await pool.query('INSERT INTO bookings (user_id) VALUES ($1)', [a]);
  await pool.query('SELECT nmae FROM users');
  await pool.query('SELECT id FROM bookingz');
}
module.exports = { run };
