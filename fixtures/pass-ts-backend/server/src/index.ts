// Run E5: TypeScript syntax that must be stripped without changing what the code does.
import express, { type Express, Request, Response } from "express";
import type { Server } from "http";
import productsRouter from "./routes/products";

const app: Express = express();
app.use(express.json());
app.use("/api/products", productsRouter);
app.get("/api/health", (_req: Request, res: Response): void => {
    res.json({ ok: true } satisfies { ok: boolean });
});

const PORT = Number(process.env.PORT ?? 5000) as number;
const server: Server = app.listen(PORT);
export default server;
