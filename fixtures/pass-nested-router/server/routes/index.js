const router = require("express").Router();
const usersRouter = require("./users");
router.use("/users", usersRouter);
router.use("/admin", require("./admin"));
module.exports = router;
