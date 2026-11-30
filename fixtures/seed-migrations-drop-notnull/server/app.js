const pool = require("./db");
async function f() {
  await pool.query("SELECT id, name FROM members");
  await pool.query("SELECT id FROM accounts");          // EXPECT DR-1 (renamed away)
  await pool.query("SELECT id FROM junk");              // EXPECT DR-1 (dropped)
  await pool.query("SELECT nick FROM members");         // EXPECT DR-2 (dropped column)
  await pool.query("INSERT INTO members (id) VALUES ($1)", [1]); // EXPECT DR-4 name (SET NOT NULL)
}
module.exports = { f };
