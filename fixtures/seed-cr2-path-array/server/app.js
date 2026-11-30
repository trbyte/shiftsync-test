const express = require("express");
const app = express();
app.get(["/api/status", "/api/health"], (req, res) => res.json({}));
