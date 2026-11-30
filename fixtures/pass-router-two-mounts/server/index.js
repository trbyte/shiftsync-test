import express from "express";
import items from "./routes/items.js";
const app = express();
app.use("/api/v1/items", items);
app.use("/api/v2/items", items);
export default app;
