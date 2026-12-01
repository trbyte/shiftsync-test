const express = require("express");
const app = express();
const LEGACY = "/api/legacy";
app.get(/^\/api\/old\//, (req, res) => res.json({}));
app.get(LEGACY, (req, res) => res.json({}));
const cache = new Map();
cache.get("key"); // not a route: no note
app.get("/api/items", (req, res) => res.json([]));
