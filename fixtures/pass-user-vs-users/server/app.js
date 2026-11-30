const express = require("express");
const app = express();

app.use(express.json());

// The signed-in user.
app.get("/api/user", (req, res) => {
    res.json({ id: 1 });
});

// The user directory.
app.get("/api/users", (req, res) => {
    res.json([]);
});

app.post("/api/users", (req, res) => {
    const { email } = req.body;
    res.status(201).json({ email });
});

module.exports = app;
