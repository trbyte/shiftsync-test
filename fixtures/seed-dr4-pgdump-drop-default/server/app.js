const pool = require('./db');
// tags.label lost its DEFAULT, so an INSERT that omits it now fails
module.exports = (id) => pool.query('INSERT INTO tags (id) VALUES ($1)', [id]);
