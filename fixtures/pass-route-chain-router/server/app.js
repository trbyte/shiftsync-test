const express = require("express");
const app = express();
app.use(express.json());

const r = express.Router();
r.route("/items/:id")
    .get((req, res) => res.json({ id: req.params.id }))
    .put((req, res) => {
        const { name } = req.body;
        res.json({ id: req.params.id, name });
    })
    .delete((req, res) => res.status(204).end());

app.use("/api", r);
app.use("/api", require("./routes/orders"));

module.exports = app;
