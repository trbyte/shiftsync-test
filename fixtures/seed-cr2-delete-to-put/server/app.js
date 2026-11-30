const express = require("express");
const itemsRouter = require("./routes/items");
const app = express();

app.use("/api/items", itemsRouter);

module.exports = app;
