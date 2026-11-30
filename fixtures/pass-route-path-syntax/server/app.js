const express = require("express");
const app = express();
app.get("/api/docs/:id?", (req, res) => res.json({}));
app.get(["/api/status", "/api/health"], (req, res) => res.json({}));
app.get("/api/files/*", (req, res) => res.json({}));
app.get("/api/orders/:id(\\d+)", (req, res) => res.json({}));
app.get(`/api/version`, (req, res) => res.json({}));
