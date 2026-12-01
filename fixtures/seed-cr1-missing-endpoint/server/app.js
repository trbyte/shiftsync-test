const express = require("express");
const app = express();

app.get("/api/products", (req, res) => {
    res.json({ items: [] });
});

module.exports = app;
