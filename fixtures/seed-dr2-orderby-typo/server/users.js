const pool = require("./db");
async function list() {
    // "n" is an alias, so ORDER BY n is fine; "nmae" is neither an alias nor a column.
    await pool.query("SELECT team, COUNT(*) AS n FROM users GROUP BY team ORDER BY n");
    await pool.query("SELECT id, name AS label FROM users ORDER BY nmae");
}
module.exports = { list };
