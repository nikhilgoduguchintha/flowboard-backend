import { Router } from "express";
import type { Request, Response } from "express";
import { supabase } from "../lib/supabase";
import type { IssueType, IssuePriority } from "../types/index.js";
import {
  requireMembership,
  requireIssueAccess,
  validateIssueRefs,
} from "../middleware/authorize";
import { validate } from "../middleware/validate";
import {
  createIssueRules,
  updateIssueRules,
  updateStatusRules,
  isStatusAllowed,
  BUG_ONLY_MESSAGE,
} from "../validators/issues";

// An issue's type is fixed once created, so a status change is checked
// against the type stored on the issue
async function statusErrorFor(issueId: string, status: string): Promise<string | null> {
  const { data } = await supabase.from("issues").select("type").eq("id", issueId).single();
  return data && !isStatusAllowed(data.type, status) ? BUG_ONLY_MESSAGE : null;
}

const router = Router();

// ─── Get Issues for Project ───────────────────────────────────────────────────

router.get(
  "/:projectId/issues",
  requireMembership,
  async (req: Request, res: Response): Promise<void> => {
    const { sprintId, type, status, assigneeId } = req.query as Record<
      string,
      string
    >;

    let query = supabase
      .from("issues")
      .select(
        `
      *,
      assignee:users!issues_assignee_id_fkey ( id, name, user_handle, avatar_seed ),
      reporter:users!issues_reporter_id_fkey ( id, name, user_handle, avatar_seed )
    `
      )
      .eq("project_id", req.params.projectId)
      .order("created_at", { ascending: false });

    if (sprintId) query = query.eq("sprint_id", sprintId);
    if (type) query = query.eq("type", type);
    if (status) query = query.eq("status", status);
    if (assigneeId) query = query.eq("assignee_id", assigneeId);

    const { data, error } = await query;

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    res.json({ issues: data });
  }
);

// ─── Get Single Issue ─────────────────────────────────────────────────────────

router.get(
  "/issues/:issueId",
  requireIssueAccess,
  async (req: Request, res: Response): Promise<void> => {
    const { data, error } = await supabase
      .from("issues")
      .select(
        `
      *,
      assignee:users!issues_assignee_id_fkey ( id, name, user_handle, avatar_seed ),
      reporter:users!issues_reporter_id_fkey ( id, name, user_handle, avatar_seed )
    `
      )
      .eq("id", req.params.issueId)
      .single();

    if (error || !data) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    res.json({ issue: data });
  }
);

// ─── Create Issue ─────────────────────────────────────────────────────────────

router.post(
  "/:projectId/issues",
  requireMembership,
  validate(createIssueRules),
  async (req: Request, res: Response): Promise<void> => {
    const { projectId } = req.params as { projectId: string };
    // Shape and format already checked by createIssueRules
    const {
      type,
      title,
      description,
      status,
      priority,
      assigneeId,
      sprintId,
      parentId,
      storyPoints,
      dueDate,
      typeFields,
    } = req.body as {
      type: IssueType;
      title: string;
      description?: string | null;
      status?: string;
      priority?: IssuePriority;
      assigneeId?: string | null;
      sprintId?: string | null;
      parentId?: string | null;
      storyPoints?: number | null;
      dueDate?: string | null;
      typeFields?: Record<string, unknown>;
    };

    const refErrors = await validateIssueRefs(projectId, {
      sprintId,
      parentId,
      assigneeId,
    });
    if (refErrors) {
      res
        .status(400)
        .json({ error: Object.values(refErrors)[0], fields: refErrors });
      return;
    }

    // ── Auto-promote: if sprint is assigned, start at todo not backlog ────────
    const requestedStatus = status ?? "backlog";
    const autoPromoted = !!sprintId && requestedStatus === "backlog";
    const resolvedStatus = autoPromoted ? "todo" : requestedStatus;

    // Get next issue number for this project
    const { data: issueNumber } = await supabase.rpc("next_issue_number", {
      p_project_id: projectId,
    });

    const { data, error } = await supabase
      .from("issues")
      .insert({
        project_id: projectId,
        issue_number: issueNumber,
        type,
        title,
        description: description ?? null,
        status: resolvedStatus,
        priority: priority ?? "medium",
        assignee_id: assigneeId ?? null,
        reporter_id: req.user.id,
        sprint_id: sprintId ?? null,
        parent_id: parentId ?? null,
        story_points: storyPoints ?? null,
        due_date: dueDate ?? null,
        type_fields: typeFields ?? {},
      })
      .select()
      .single();

    if (error || !data) {
      // Input is validated above, so this is unexpected — don't leak DB details
      res.status(500).json({ error: "Couldn't create the issue. Please try again." });
      return;
    }

    res.status(201).json({ issue: data, autoPromoted });
  }
);

// ─── Update Issue ─────────────────────────────────────────────────────────────

router.patch(
  "/issues/:issueId",
  requireIssueAccess,
  validate(updateIssueRules),
  async (req: Request, res: Response): Promise<void> => {
    // Shape and format already checked by updateIssueRules.
    // undefined = "not sent, leave unchanged"; null = "clear this field".
    const {
      title,
      description,
      status,
      priority,
      assigneeId,
      sprintId,
      storyPoints,
      dueDate,
      typeFields,
    } = req.body as {
      title?: string;
      description?: string | null;
      status?: string;
      priority?: IssuePriority;
      assigneeId?: string | null;
      sprintId?: string | null;
      storyPoints?: number | null;
      dueDate?: string | null;
      typeFields?: Record<string, unknown>;
    };

    if (status !== undefined) {
      const statusError = await statusErrorFor(req.params.issueId as string, status);
      if (statusError) {
        res.status(400).json({ error: statusError, fields: { status: statusError } });
        return;
      }
    }

    const refErrors = await validateIssueRefs(req.issueProjectId!, {
      sprintId,
      assigneeId,
    });
    if (refErrors) {
      res
        .status(400)
        .json({ error: Object.values(refErrors)[0], fields: refErrors });
      return;
    }

    // ── Auto-promote: if sprint is being assigned, check current status ───────
    let autoPromoted = false;
    let resolvedStatus = status;

    if (sprintId && status === undefined) {
      // Sprint is being set but status wasn't explicitly changed
      // Fetch current issue to check its status
      const { data: current } = await supabase
        .from("issues")
        .select("status")
        .eq("id", req.params.issueId)
        .single();

      if (current?.status === "backlog") {
        resolvedStatus = "todo";
        autoPromoted = true;
      }
    }

    const { data, error } = await supabase
      .from("issues")
      .update({
        ...(title !== undefined && { title }),
        ...(description !== undefined && { description }),
        ...(resolvedStatus !== undefined && { status: resolvedStatus }),
        ...(priority !== undefined && { priority }),
        ...(assigneeId !== undefined && { assignee_id: assigneeId }),
        ...(sprintId !== undefined && { sprint_id: sprintId }),
        ...(storyPoints !== undefined && { story_points: storyPoints }),
        ...(dueDate !== undefined && { due_date: dueDate }),
        ...(typeFields !== undefined && { type_fields: typeFields }),
        updated_at: new Date().toISOString(),
      })
      .eq("id", req.params.issueId)
      .select()
      .single();

    if (error || !data) {
      res.status(500).json({ error: "Couldn't save the issue. Please try again." });
      return;
    }

    res.json({ issue: data, autoPromoted });
  }
);

// ─── Update Status Only — Drag and Drop ──────────────────────────────────────

router.patch(
  "/issues/:issueId/status",
  requireIssueAccess,
  validate(updateStatusRules),
  async (req: Request, res: Response): Promise<void> => {
    const { status } = req.body as { status: string };

    const statusError = await statusErrorFor(req.params.issueId as string, status);
    if (statusError) {
      res.status(400).json({ error: statusError, fields: { status: statusError } });
      return;
    }

    const { data, error } = await supabase
      .from("issues")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("id", req.params.issueId)
      .select()
      .single();

    if (error || !data) {
      res.status(500).json({ error: "Couldn't update the status. Please try again." });
      return;
    }

    res.json({ issue: data });
  }
);

// ─── Delete Issue ─────────────────────────────────────────────────────────────

router.delete(
  "/issues/:issueId",
  requireIssueAccess,
  async (req: Request, res: Response): Promise<void> => {
    const { error } = await supabase
      .from("issues")
      .delete()
      .eq("id", req.params.issueId);

    if (error) {
      res.status(400).json({ error: error.message });
      return;
    }

    res.json({ message: "Issue deleted successfully" });
  }
);

export default router;
