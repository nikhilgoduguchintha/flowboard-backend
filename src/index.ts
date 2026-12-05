import "dotenv/config";
import express from "express";
import cors from "cors";
import type { RequestHandler } from "express";

import { ipFloodGuard, userLimiter, sseLimiter } from "./middleware/rateLimiter";
import { authenticate } from "./middleware/authenticate";

import authRoutes from "./routes/auth";
import layoutRoutes from "./routes/layout";
import projectRoutes from "./routes/projects";
import memberRoutes from "./routes/members";
import sprintRoutes from "./routes/sprints";
import issueRoutes from "./routes/issues";
import commentRoutes from "./routes/comments";
import searchRoutes from "./routes/search";
import activityRoutes from "./routes/activity";
import eventRoutes from "./routes/events";
import webhookRoutes from "./routes/webhooks";
import healthRoutes from "./routes/health";

const app = express();
const PORT = process.env.PORT ?? 3000;

// ─── Proxy Trust ──────────────────────────────────────────────────────────────
// Behind a reverse proxy (Render), req.ip is the proxy's address unless we
// trust X-Forwarded-For — and then every user shares one rate-limit budget.
// TRUST_PROXY = number of proxy hops in front of the app. Render sets
// RENDER=true, so default to 1 hop there. Locally, leave it off: trusting the
// header with no proxy in front would let clients spoof their IP.
const trustProxy = process.env.TRUST_PROXY ?? (process.env.RENDER ? "1" : "");
if (trustProxy) {
  app.set("trust proxy", Number(trustProxy));
}

// ─── Global Middleware ────────────────────────────────────────────────────────

const allowedOrigins = (process.env.FRONTEND_URL ?? "http://localhost:5173")
  .split(",")
  .map((url) => url.trim());

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (mobile apps, curl, Postman)
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error(`CORS blocked: ${origin}`));
      }
    },
    credentials: true,
  })
);

app.use(express.json());

// ─── Public Routes ────────────────────────────────────────────────────────────

// Health check — no auth, no rate limit
// Render uses this to verify service is alive
app.use("/health", healthRoutes);

// Flood guard — generous per-IP cap on every /api request (incl. auth),
// applied before authentication so token floods can't hammer Supabase Auth
app.use("/api", ipFloodGuard);

// Auth routes — no JWT needed; login/signup carry their own strict limiters
app.use("/api/auth", authRoutes);

// Webhook — no JWT auth, verified by webhook secret instead
app.use("/webhooks", webhookRoutes);

// ─── Protected Routes — JWT Required ─────────────────────────────────────────

// SSE verifies its own token (EventSource can't send headers) and has its own
// limiter, so it skips authenticate and the per-user limiter.
const exceptSse =
  (mw: RequestHandler): RequestHandler =>
  (req, res, next) =>
    req.path === "/events" ? next() : mw(req, res, next);

// authenticate first so the per-user limiter can key on req.user.id
app.use("/api", exceptSse(authenticate), exceptSse(userLimiter));

// Layout — SDUI engine endpoint
app.use("/api/layout", layoutRoutes);

// SSE — persistent connection, own rate limiter
app.use("/api/events", sseLimiter, eventRoutes);

// Projects
app.use("/api/projects", projectRoutes);

// Members — nested under projects
app.use("/api/projects", memberRoutes);

// Sprints — nested under projects
app.use("/api/projects", sprintRoutes);

// Issues — both /api/projects/:id/issues and /api/issues/:id
app.use("/api/projects", issueRoutes);
app.use("/api", issueRoutes);

// Comments — both /api/issues/:id/comments and /api/comments/:id
app.use("/api", commentRoutes);

// Search — nested under projects
app.use("/api/projects", searchRoutes);

// Activity feed — nested under projects
app.use("/api/projects", activityRoutes);

// ─── 404 Handler ─────────────────────────────────────────────────────────────

app.use((_req, res) => {
  res.status(404).json({ error: "Route not found" });
});

// ─── Global Error Handler ─────────────────────────────────────────────────────

app.use(
  (
    err: Error,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    res.status(500).json({ error: "Internal server error" });
  }
);

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT);

export default app;
