const r = require("express").Router(); r.get("/users", (q, s) => s.json([])); module.exports = r;
