const pool = require("./db");
async function report() {
    await pool.query("SELECT user_id, total FROM order_totals");
    await pool.query("SELECT id, user_id, total FROM big_orders");
    // "totl" is not a column of the view
    await pool.query("SELECT user_id, totl FROM order_totals");
}
module.exports = { report };
