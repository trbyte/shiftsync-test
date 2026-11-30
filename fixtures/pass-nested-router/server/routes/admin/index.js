const express = require("express");
const router = express.Router();
const reports = express.Router();
reports.get("/daily", (req, res) => res.json([]));
router.use("/reports", reports);
module.exports = router;
