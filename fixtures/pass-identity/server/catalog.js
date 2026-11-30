const { Pool } = require("pg");
const pool = new Pool();

async function addProduct(name, price) {
    const { rows } = await pool.query("INSERT INTO products (name, price) VALUES ($1, $2) RETURNING id", [name, price]);
    return rows[0].id;
}

async function placeOrder(productId) {
    await pool.query("INSERT INTO orders (product_id) VALUES ($1)", [productId]);
}

async function getProduct(id) {
    const { rows } = await pool.query("SELECT id, name, price FROM products WHERE id = $1", [id]);
    return rows[0];
}

module.exports = { addProduct, placeOrder, getProduct };
