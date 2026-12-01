const { Pool } = require("pg");
const pool = new Pool();

const MIN_QUANTITY = "lots";

async function byInlineLiteral() {
    // 'abc' is not a valid INTEGER: hardcoded -> certain -> Error.
    return pool.query("SELECT id FROM orders WHERE quantity = 'abc'");
}

async function byTracedConst() {
    // traced through a const into a bound param -> inferred -> Warning.
    return pool.query("SELECT id FROM orders WHERE quantity > $1", [MIN_QUANTITY]);
}

async function byParamLiteral() {
    // a literal in the params array -> Error. 3 is fine for quantity; "twelve" is not a NUMERIC.
    return pool.query("INSERT INTO orders (quantity, total) VALUES ($1, $2)", [3, "twelve"]);
}

async function numberAgainstText() {
    // a bare number compared with a TEXT column: no text = integer operator -> Error.
    return pool.query("SELECT id FROM orders WHERE note = 5");
}

module.exports = { byInlineLiteral, byTracedConst, byParamLiteral, numberAgainstText };
