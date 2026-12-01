const express = require("express");
const app = express();

app.use(express.json());

app.post("/api/login", (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) {
        return res.status(400).json({ error: "email and password are required" });
    }
    res.json({ token: "signed-token" });
});

module.exports = app;
