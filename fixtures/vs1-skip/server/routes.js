const { Pool } = require("pg");
const pool = new Pool();

const t = "users";
pool.query(`SELECT id FROM ${t}`);
