const r = require("express").Router(); r.get("/stats", (q, s) => s.json({})); module.exports = r;
