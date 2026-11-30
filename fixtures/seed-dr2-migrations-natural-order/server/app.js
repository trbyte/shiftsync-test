const pool = require('./db');
// 10_rename.sql runs after 2_add_email.sql, so email is now email_address: the old name is drift.
module.exports = () => pool.query('SELECT id, email FROM users');
