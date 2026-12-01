const { Pool } = require("pg");
const pool = new Pool();

async function copyCart(orderId, cartId) {
    await pool.query(
        "INSERT INTO order_items (order_id, product_id, quantity) SELECT $1, product_id, quantity FROM cart_item WHERE cart_id = $2",
        [orderId, cartId],
    );
}

async function copyCartJoined(orderId, cartId) {
    await pool.query(
        "INSERT INTO order_items (order_id, product_id, quantity) SELECT $1, ci.product_id, ci.quantity FROM cart_item ci JOIN products p ON p.id = ci.product_id WHERE ci.cart_id = $2",
        [orderId, cartId],
    );
}

module.exports = { copyCart, copyCartJoined };
