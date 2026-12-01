import express from "express";
import { router as usersRouter } from "./users.js";
import * as items from "./items.js";
const app = express();
app.use("/api/users", usersRouter);
app.use("/api/items", items.default);
export default app;
