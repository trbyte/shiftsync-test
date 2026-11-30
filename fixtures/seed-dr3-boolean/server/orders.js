const { Pool } = require("pg");
const pool = new Pool();

async function inlineLiteral() {
    // 'maybe' is not a BOOLEAN input (t/true/yes/on/1, f/false/no/off/0 are) -> Error.
    return pool.query("UPDATE orders SET paid = 'maybe' WHERE id = 1");
}

async function paramLiteral() {
    return pool.query("SELECT id FROM orders WHERE paid = $1", ["perhaps"]);
}

module.exports = { inlineLiteral, paramLiteral };
