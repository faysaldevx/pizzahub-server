import express from "express";
import cors from "cors";
import "dotenv/config";

const app = express();
const port = process.env.PORT || 8000;
const CLIENT_URL = process.env.CLIENT_URL || "http://localhost:3000";

// ---------- Middlewares ----------
app.use(cors({ origin: [CLIENT_URL], credentials: true }));
app.use(express.json());

// ---------- Health Check ----------
app.get("/", (req, res) => {
  res.send({ message: "PizzaHub server is running 🍕" });
});

// ---------- Start Server ----------
// On Vercel the app is exported as a serverless function, so we only listen locally
if (process.env.NODE_ENV !== "production") {
  app.listen(port, () => {
    console.log(`PizzaHub server running on port ${port}`);
  });
}

export default app;
