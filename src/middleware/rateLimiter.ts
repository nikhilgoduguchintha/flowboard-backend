import type { Request } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";

// ─── How limiting is layered ──────────────────────────────────────────────────
//
//   every /api request ─► ipFloodGuard (per IP, very generous — stops floods,
//                         including unauthenticated ones that would otherwise
//                         hit Supabase Auth on every request)
//   /api/auth/login    ─► loginLimiter  (per IP, counts FAILED attempts only)
//   /api/auth/signup   ─► signupLimiter (per IP)
//   authenticated /api ─► userLimiter   (per logged-in user)
//   /api/events (SSE)  ─► sseLimiter    (per IP, connection attempts)
//
// Per-IP limits rely on `trust proxy` being set in production (see index.ts):
// without it, every user behind Render's proxy shares one IP and one budget.

const ip = (req: Request) => ipKeyGenerator(req.ip ?? "unknown");

const common = {
  standardHeaders: true, // RateLimit-* headers, incl. when the window resets
  legacyHeaders: false,
} as const;

// ─── Flood Guard — all /api, per IP ───────────────────────────────────────────

export const ipFloodGuard = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: 600,
  keyGenerator: ip,
  message: { error: "Too many requests from this network. Please wait a minute and try again." },
});

// ─── Login — per IP, failed attempts only ─────────────────────────────────────
// Successful logins don't count, so a real user is never locked out by
// logging in normally; password guessing is capped at 10 tries / 15 min.

export const loginLimiter = rateLimit({
  ...common,
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: ip,
  message: { error: "Too many failed login attempts. Please try again in 15 minutes." },
});

// ─── Signup / Complete Profile — per IP ───────────────────────────────────────

export const signupLimiter = rateLimit({
  ...common,
  windowMs: 60 * 60 * 1000,
  limit: 10,
  keyGenerator: ip,
  message: { error: "Too many sign-up attempts. Please try again later." },
});

// ─── Authenticated API — per user ─────────────────────────────────────────────
// Must run AFTER authenticate so req.user is set. Each user gets their own
// budget, so people on the same office network don't block each other.
// 300/min comfortably covers page loads (~15–20 requests each) plus live
// updates, while still stopping a runaway client.

export const userLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: 300,
  keyGenerator: (req: Request) =>
    req.user?.id ? `user:${req.user.id}` : `ip:${ip(req)}`,
  message: { error: "You're making requests too quickly. Please wait a moment and try again." },
});

// ─── SSE — per IP, connection attempts ────────────────────────────────────────

export const sseLimiter = rateLimit({
  ...common,
  windowMs: 15 * 60 * 1000,
  limit: 60,
  keyGenerator: ip,
  message: { error: "Too many live-update connections. Please refresh in a few minutes." },
});
