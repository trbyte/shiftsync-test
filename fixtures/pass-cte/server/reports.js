const { Pool } = require("pg");
const pool = new Pool();

// "recent" and "big" are CTE names, not tables. The CTE bodies read real tables (orders, users).
async function recentOrderIds() {
    return pool.query("WITH recent AS (SELECT id FROM orders) SELECT id FROM recent");
}

async function bigSpenders(minTotal) {
    return pool.query(
        "WITH big AS (SELECT user_id, total FROM orders WHERE total > $1) SELECT u.email, b.total FROM users u JOIN big b ON b.user_id = u.id",
        [minTotal],
    );
}

module.exports = { recentOrderIds, bigSpenders };
