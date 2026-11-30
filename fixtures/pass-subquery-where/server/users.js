const { Pool } = require("pg");
const pool = new Pool();

// user_id belongs to orders (the subquery's FROM), not to users.
async function buyers() {
    return pool.query("SELECT id FROM users WHERE id IN (SELECT user_id FROM orders)");
}

// Unqualified user_id inside a correlated EXISTS also belongs to orders.
async function buyersWithEmail() {
    return pool.query("SELECT id, email FROM users u WHERE EXISTS (SELECT 1 FROM orders WHERE user_id = u.id)");
}

// Correlated subquery in the SELECT list, qualified columns.
async function orderCounts() {
    return pool.query(
        "SELECT u.id, (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS order_count FROM users u",
    );
}

module.exports = { buyers, buyersWithEmail, orderCounts };
