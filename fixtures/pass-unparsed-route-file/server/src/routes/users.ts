import { Router } from "express";
import { injectable } from "tsyringe";

@injectable()
class UsersController {
    list(_req: unknown, res: { json(v: unknown): void }) {
        res.json([]);
    }
}

const router = Router();
const controller = new UsersController();
router.get("/", (req, res) => controller.list(req, res));
router.get("/:id", (_req, res) => res.json({}));
export default router;
