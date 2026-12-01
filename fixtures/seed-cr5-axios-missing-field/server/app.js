const express = require("express");
const app = express();

app.get("/api/settings", (req, res) => {
    res.json({ theme: "dark", language: "en" });
});

module.exports = app;
