const router = require("express").Router();

function getOrder(req, res) {
    res.json({ id: req.params.id });
}

function updateOrder(req, res) {
    const { status } = req.body;
    res.json({ id: req.params.id, status });
}

// A chain on a router that another file mounts at /api.
router.route("/orders/:id").get(getOrder).patch(updateOrder);

module.exports = router;
