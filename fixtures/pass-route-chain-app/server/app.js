const express = require("express");
const app = express();
app.use(express.json());

function listItems(req, res) {
    res.json([]);
}

function createItem(req, res) {
    const { name } = req.body;
    res.status(201).json({ id: 1, name });
}

// Both methods are registered on one path.
app.route("/api/items").get(listItems).post(createItem);

module.exports = app;
