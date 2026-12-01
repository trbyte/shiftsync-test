const express = require("express");
const app = express();
app.use(express.json());

app.delete("/api/items/:id", (req, res) => res.sendStatus(204));
app.get("/api/items", (req, res) => res.json([]));
app.delete("/api/items", (req, res) => res.sendStatus(204));

app.listen(3000);
