const { Pool } = require("pg");
const pool = new Pool();

pool.query("SELECT u.id, o.totl FROM users u JOIN orders o ON u.id = o.user_id");
