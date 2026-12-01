const express = require("express");
const router = express.Router();
const asyncHandler = (fn) => (req, res, next) => fn(req, res, next);
router.get("/", asyncHandler(async (req, res) => res.json([])));
exports.router = router;
