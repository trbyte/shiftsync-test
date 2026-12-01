const { Sequelize } = require("sequelize");

const db = new Sequelize(process.env.DATABASE_URL);

// ORM-managed tables are not in the raw DDL: this file's queries are not checked (D2), so no false DR-1.
async function recentOrders() {
    return db.query("SELECT id FROM orders");
}

module.exports = { recentOrders };
