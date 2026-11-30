const express = require("express"); const app = express();
const auth = require("./auth"); const admin = require("./routes/admin"); const api = require("./routes/api");
app.use(express.json());
app.use(auth);
app.use("/api/admin", auth, admin);
app.use("/api", api);
