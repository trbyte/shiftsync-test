const express = require("express");
const app = express();

app.get("/api/orders/:orderId/items", (req, res) => {
    res.json([]);
});

module.exports = app;
