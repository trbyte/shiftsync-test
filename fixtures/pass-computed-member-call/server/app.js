const express = require("express");
const app = express();

// Computed member calls (Run P1): a Sequelize-style loader and a bracket route. Neither may crash the run.
const loaders = { import: (file) => ({ name: file }) };
const model = loaders["import"]("./models/user");
const handlers = { [model.name]: () => null };
handlers[model.name]();

app["get"]("/api/ping", (req, res) => res.json({ ok: true }));
app.get("/api/items", (req, res) => res.json([]));

app.listen(3000);
