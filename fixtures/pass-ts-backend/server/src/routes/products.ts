import { Router, Request, Response, NextFunction } from "express";
import service, { type NewProduct } from "../services/products.service";
import pool from "../db";

const router = Router();

router.get("/", async (_req: Request, res: Response) => {
    res.json(await service.findAll());
});

router.get("/:id", async (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
    try {
        res.json(await service.findOne(Number(req.params.id)));
    } catch (err: unknown) {
        next(err as Error);
    }
});

router.post("/", async (req: Request, res: Response) => {
    const { name, price } = req.body as NewProduct;
    if (!name) {
        res.status(400).json({ error: "name is required" });
        return;
    }
    const { rows } = await pool.query("INSERT INTO products (name, price) VALUES ($1, $2) RETURNING id", [name, price]);
    res.status(201).json(rows[0]);
});

router.delete("/:id", async (req: Request, res: Response) => {
    await service.remove(<number>(<unknown>req.params.id));
    res.sendStatus(204);
});

export default router;
