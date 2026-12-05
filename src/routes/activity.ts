import { Router } from "express";
import type { Request, Response } from "express";
import { supabase } from "../lib/supabase";
import { requireMembership } from "../middleware/authorize";

const router = Router();

// ─── Project Activity Feed ────────────────────────────────────────────────────
// Processed webhook events for one project. Replaces the frontend's direct
// read of webhook_events, which returned every project's events.

router.get(
  "/:projectId/activity",
  requireMembership,
  async (req: Request, res: Response): Promise<void> => {
    const { data, error } = await supabase
      .from("webhook_events")
      .select("id, payload, created_at")
      .eq("payload->>project_id", req.params.projectId)
      .not("processed_at", "is", null)
      .order("created_at", { ascending: false })
      .limit(50);

    if (error) {
      res.status(500).json({ error: "Failed to load activity" });
      return;
    }

    res.json({ events: data });
  }
);

export default router;
