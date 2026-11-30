import express from "express";
import usersRouter from "./routes/users";

const app = express();
app.use("/api/users", usersRouter);
app.get("/api/health", (_req, res) => res.send("ok"));
app.listen(3000);
