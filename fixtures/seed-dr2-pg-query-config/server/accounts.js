const { pool } = require("./db");
const TOTAL_SQL = "SELECT SUM(balanse) AS total FROM tblaccount WHERE user_id = $1";
async function run(userId) {
  await pool.query({ text: "SELECT account_nmae FROM tblaccount WHERE user_id = $1", values: [userId] });
  await pool.query(TOTAL_SQL, [userId]);
}
module.exports = { run };
