const express = require("express");
const app = express();
const { Pool } = require("pg");
const pool = new Pool();
const userRoutes = require("./routes/users");

app.use(express.json());
app.use("/api/users", userRoutes);

app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
});

async function getUser(id) {
    const res = await pool.query("SELECT id, name, email FROM users WHERE id = 'abc'");
    return res.rows[0];
}

async function dynamicQuery(tableName) {
    await pool.query("SELECT * FROM " + tableName);
}

async function insertAndReturn() {
    const res = await pool.query("INSERT INTO users (name, email) VALUES ('Test', 'test@test.com') RETURNING *");
    return res.rows[0];
}

async function insertAndReturnId() {
    const res = await pool.query(
        "INSERT INTO users (name, email) VALUES ('Test', 'test@test.com') RETURNING id, email",
    );
    return res.rows[0];
}

async function insertAll() {
    await pool.query("INSERT INTO users VALUES (1, 'Test', 'test@test.com', CURRENT_TIMESTAMP)");
}

module.exports = app;
