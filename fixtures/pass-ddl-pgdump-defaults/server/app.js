const pool = require('./db');
async function run(a) {
  await pool.query('INSERT INTO users (name) VALUES ($1)', [a]);
  await pool.query('INSERT INTO posts (title) VALUES ($1)', [a]);
}
module.exports = { run };
