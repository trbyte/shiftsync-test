const express = require("express");
const router = express.Router();

router.get("/:id", (req, res) => {
    res.json({ id: req.params.id });
});

router.delete("/:id", (req, res) => {
    res.status(204).end();
});

module.exports = router;
