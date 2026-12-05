import { Router } from "express";
import type { Request, Response } from "express";
import { createHash, timingSafeEqual } from "crypto";
import { handleWebhook } from "../services/webhookHandler";

const router = Router();

// Constant-time comparison. Hashing first gives equal-length buffers, which
// timingSafeEqual requires, without leaking the secret's length.
function secretMatches(provided: unknown, expected: string): boolean {
  if (typeof provided !== "string" || provided.length === 0) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

router.post("/supabase", async (req: Request, res: Response): Promise<void> => {
  const expected = process.env.SUPABASE_WEBHOOK_SECRET;

  // Fail closed: with no secret configured, reject everything rather than
  // letting `undefined === undefined` authorize unauthenticated callers.
  if (!expected) {
    res.status(503).json({ error: "Webhook endpoint not configured" });
    return;
  }

  if (!secretMatches(req.headers["x-webhook-secret"], expected)) {
    res.status(401).json({ error: "Invalid webhook secret" });
    return;
  }

  // Acknowledge immediately — Supabase expects fast response
  res.status(200).json({ received: true });

  // Process asynchronously so we don't block the response
  handleWebhook(req.body).catch(() => {});
});

export default router;
