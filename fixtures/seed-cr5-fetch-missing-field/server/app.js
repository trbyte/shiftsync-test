const express = require("express");
const app = express();

app.get("/api/profile", (req, res) => {
    const user = req.user;
    res.json({ id: user.id, fullName: user.full_name, email: user.email });
});

module.exports = app;
