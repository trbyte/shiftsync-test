const { Pool } = require("pg");
const pool = new Pool();

const legacyId = "user-42";

async function byInlineLiteral() {
    // Hardcoded literal in the SQL -> certain -> Error.
    return pool.query("SELECT email FROM users WHERE id = 'abc'");
}

async function byVariable() {
    // Value traced through a variable into a bound param -> inferred -> Warning.
    return pool.query("SELECT email FROM users WHERE id = $1", [legacyId]);
}

async function byRequest(req) {
    // Dynamic value: cannot be checked statically, no finding.
    return pool.query("SELECT email FROM users WHERE id = $1", [req.params.id]);
}

module.exports = { byInlineLiteral, byVariable, byRequest };
