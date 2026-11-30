const express = require('express'); const app = express();
app.get('/api/tasks', (req, res) => res.json([]));
app.get('/api/tasks/:id', (req, res) => res.json({}));
app.post('/api/tasks', (req, res) => res.json({}));
app.get('/api/v1/restaurants', (req, res) => res.json([]));
app.get('/api/v1/restaurants/:id', (req, res) => res.json({}));
app.get('/api/health', (req, res) => res.json({}));
module.exports = app;
