import { Router } from "express";
import type { Request, Response } from "express";
import { supabase } from "../lib/supabase";
import { requireIssueAccess } from "../middleware/authorize";

const router = Router();

// ─── Get Comments for Issue ───────────────────────────────────────────────────

router.get(
  "/issues/:issueId/comments",
  requireIssueAccess,
  async (req: Request, res: Response): Promise<void> => {
    const { data, error } = await supabase
      .from("comments")
      .select(
        `
      *,
      users ( id, name, user_handle, avatar_seed )
    `
      )
      .eq("issue_id", req.params.issueId)
      .order("created_at", { ascending: true });

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    res.json({ comments: data });
  }
);

// ─── Add Comment ──────────────────────────────────────────────────────────────

router.post(
  "/issues/:issueId/comments",
  requireIssueAccess,
  async (req: Request, res: Response): Promise<void> => {
    const { content } = req.body as { content: string };

    if (!content?.trim()) {
      res.status(400).json({ error: "Comment content is required" });
      return;
    }

    // Extract @mentions from content: "@" at the start or after whitespace
    // (so "name@example.com" isn't a mention). Handles are stored lowercase,
    // so "@Nikhil" counts too; duplicates are dropped and the list is capped.
    const handles = [
      ...new Set(
        [...content.matchAll(/(?:^|\s)@([A-Za-z0-9_-]{3,20})/g)].map((m) =>
          m[1].toLowerCase()
        )
      ),
    ].slice(0, 20);

    // comments.mentions is uuid[]: store the user IDs of mentioned project
    // members. Unknown handles and non-members are dropped (the comment still
    // posts), and so is the author — you don't get notified of yourself.
    let mentions: string[] = [];
    if (handles.length > 0) {
      const { data: mentioned, error: lookupError } = await supabase
        .from("project_members")
        .select("user_id, users!inner ( user_handle )")
        .eq("project_id", req.issueProjectId!)
        .in("users.user_handle", handles);

      if (lookupError) {
        res.status(500).json({ error: "Couldn't add comment. Please try again." });
        return;
      }

      mentions = (mentioned ?? [])
        .map((m) => m.user_id as string)
        .filter((id) => id !== req.user.id);
    }

    const { data, error } = await supabase
      .from("comments")
      .insert({
        issue_id: req.params.issueId,
        author_id: req.user.id,
        content: content.trim(),
        mentions,
      })
      .select(
        `
      *,
      users ( id, name, user_handle, avatar_seed )
    `
      )
      .single();

    if (error || !data) {
      // Don't send database errors to the client
      res.status(500).json({ error: "Couldn't add comment. Please try again." });
      return;
    }

    res.status(201).json({ comment: data });
  }
);

// ─── Delete Comment — Author Only ─────────────────────────────────────────────

router.delete(
  "/comments/:commentId",
  async (req: Request, res: Response): Promise<void> => {
    const { error } = await supabase
      .from("comments")
      .delete()
      .eq("id", req.params.commentId)
      .eq("author_id", req.user.id); // ensures only author can delete

    if (error) {
      res.status(400).json({ error: error.message });
      return;
    }

    res.json({ message: "Comment deleted successfully" });
  }
);

export default router;
