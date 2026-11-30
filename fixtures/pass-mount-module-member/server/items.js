import { Router } from "express";
const r = Router();
r.get("/", (q, s) => s.json([]));
export default r;
