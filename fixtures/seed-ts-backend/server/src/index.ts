import express, { Request, Response } from "express";
import usersRouter from "./routes/users";
const app = express();
app.use(express.json());
app.use("/api/users", usersRouter);
const PORT: number = Number(process.env.PORT) || 5000;
app.listen(PORT, () => console.log(`up on ${PORT}`));
