// Run E5: a TypeScript Express backend. Types are stripped; routes, queries and body keys are checked.
import { Router, Request, Response } from "express";
import pool from "../db";
interface NewUser { name: string; email: string }
type Id = string;
const router = Router();
router.get("/", async (_req: Request, res: Response): Promise<void> => {
  const { rows } = await pool.query("SELECT id, name FROM users");
  res.json(rows);
});
router.get("/:id", async (req: Request<{ id: Id }>, res: Response) => {
  const result = await pool.query("SELECT id, nmae FROM users WHERE id = $1", [req.params.id as string]);
  res.json(result.rows[0]!);
});
router.post("/", async (req: Request, res: Response) => {
  const { name, email } = req.body as NewUser;
  await pool.query("INSERT INTO users (name, email) VALUES ($1, $2)", [name, email]);
  res.status(201).json({ ok: true });
});
export default router;
