const { Pool } = require("pg");
const pool = new Pool();
const QTY = "5";
async function a() { return pool.query("SELECT id FROM orders WHERE quantity = '5'"); }
async function b() { return pool.query("UPDATE orders SET paid = 'true' WHERE id = 1"); }
async function c() { return pool.query("SELECT id FROM orders WHERE quantity > $1", [QTY]); }
async function d() { return pool.query("INSERT INTO orders (quantity, total, note) VALUES ($1, $2, $3)", [3, "12.50", 7]); }
async function e() { return pool.query("SELECT id FROM orders WHERE paid = $1", [true]); }
async function f() { return pool.query("UPDATE orders SET paid = 't', total = 0 WHERE id = $1", [2]); }
async function g(req) { return pool.query("SELECT id FROM orders WHERE quantity = $1", [req.query.q]); }
module.exports = { a, b, c, d, e, f, g };
