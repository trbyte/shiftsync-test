const express = require("express");
const router = express.Router();

router.put("/:id", (req, res) => {
    res.json({ ok: true });
});

module.exports = router;
