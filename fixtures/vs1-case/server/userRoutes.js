const { Pool } = require("pg");
const pool = new Pool();

pool.query("SELECT id, fullName FROM users");
