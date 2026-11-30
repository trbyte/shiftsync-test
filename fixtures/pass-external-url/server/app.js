const express = require("express");
const app = express();

app.get("/api/items", (req, res) => {
    res.json([]);
});

module.exports = app;
