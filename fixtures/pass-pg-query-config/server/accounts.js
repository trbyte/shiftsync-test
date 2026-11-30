const { pool } = require("./db");
const LIST_SQL = "SELECT id, account_name, balance FROM tblaccount WHERE user_id = $1";
async function list(userId) {
  await pool.query({ text: `SELECT * FROM tblaccount WHERE user_id = $1`, values: [userId] });
  await pool.query(LIST_SQL, [userId]);
  const createQuery = { text: "INSERT INTO tblaccount (user_id, account_name) VALUES ($1, $2) RETURNING *", values: [userId, "main"] };
  await pool.query(createQuery);
}
async function many(rows) {
  // reassigned: never trusted, skipped with a note
  let sql = "SELECT nope FROM tblaccount";
  sql = "SELECT id FROM tblaccount";
  await pool.query(sql);
}
module.exports = { list, many };
