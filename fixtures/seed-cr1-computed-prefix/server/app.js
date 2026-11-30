const express = require("express");
const app = express();
const API_PREFIX = "/api/v2";
app.use(`${API_PREFIX}/users`, require("./users"));
