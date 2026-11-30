const router = require("express").Router();
router.get("/", (q, s) => s.json([]));
module.exports = router;
