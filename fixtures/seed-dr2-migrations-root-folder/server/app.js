const pool = require('./db');
module.exports = () => pool.query('SELECT id, emial FROM users');
