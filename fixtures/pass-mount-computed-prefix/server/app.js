const express = require("express");
const app = express();
const PREFIX = "/api";
const v = "v1";
app.use(PREFIX + "/users", require("./routes/users"));
app.use(`/api/${v}/items`, require("./routes/items"));
app.use("/api/orders", require("./routes/orders.route"));
module.exports = app;
