import { Router } from "express";
export const router = Router();
router.get("/", (q, s) => s.json([]));
