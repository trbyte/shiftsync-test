const express = require("express");
const app = express();
const apiRouter = require("./routes");
app.use("/api", apiRouter);
app.listen(5000);
