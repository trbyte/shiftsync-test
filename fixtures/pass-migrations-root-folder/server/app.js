const pool = require('./db');
module.exports = () => pool.query('SELECT id, email FROM users');
