import { Router } from "express";
import type { Request, Response } from "express";
import { supabase } from "../lib/supabase";
import { invalidateProjectLayout } from "../services/cacheService";
import { pushToProject } from "../services/sseManager";
import { requireMembership, requireRole } from "../middleware/authorize";
import { validate } from "../middleware/validate";
import { createSprintRules } from "../validators/sprints";

const router = Router();

// ─── Get Sprints ──────────────────────────────────────────────────────────────

router.get(
  "/:projectId/sprints",
  requireMembership,
  async (req: Request, res: Response): Promise<void> => {
    const { data, error } = await supabase
      .from("sprints")
      .select("*")
      .eq("project_id", req.params.projectId)
      .order("created_at", { ascending: false });

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    res.json({ sprints: data });
  }
);

// ─── Create Sprint — Manager Only ────────────────────────────────────────────

router.post(
  "/:projectId/sprints",
  requireRole("manager"),
  validate(createSprintRules),
  async (req: Request, res: Response): Promise<void> => {
    const { projectId } = req.params as { projectId: string };
    const { name, goal, startDate, endDate } = req.body as {
      name: string;
      goal?: string;
      startDate?: string;
      endDate?: string;
    };

    // One sprint in planning at a time: it is the next sprint to start
    const { data: planned } = await supabase
      .from("sprints")
      .select("name")
      .eq("project_id", projectId)
      .eq("status", "planning")
      .maybeSingle();

    if (planned) {
      res.status(409).json({
        error: `Sprint "${planned.name}" is already being planned. Start it before creating another.`,
      });
      return;
    }

    const { data, error } = await supabase
      .from("sprints")
      .insert({
        project_id: projectId,
        name,
        goal: goal || null,
        start_date: startDate || null,
        end_date: endDate || null,
        status: "planning",
      })
      .select()
      .single();

    if (error || !data) {
      res
        .status(400)
        .json({ error: error?.message ?? "Failed to create sprint" });
      return;
    }

    // Sprint created — sprintStatus changes from 'none' to 'planning'
    // Invalidate layout so sprint_planning section appears for managers
    const { data: members } = await supabase
      .from("project_members")
      .select("user_id")
      .eq("project_id", projectId);

    if (members) {
      await invalidateProjectLayout(
        projectId,
        members.map((m) => m.user_id)
      );
    }

    res.status(201).json({ sprint: data });
  }
);

// ─── Start Sprint — Manager Only ──────────────────────────────────────────────

router.post(
  "/:projectId/sprints/:sprintId/start",
  requireRole("manager"),
  async (req: Request, res: Response): Promise<void> => {
    const { projectId, sprintId } = req.params as {
      projectId: string;
      sprintId: string;
    };

    // Ensure no other sprint is currently active
    const { data: activeSprint } = await supabase
      .from("sprints")
      .select("id, name")
      .eq("project_id", projectId)
      .eq("status", "active")
      .maybeSingle();

    if (activeSprint) {
      res
        .status(400)
        .json({ error: `Sprint "${activeSprint.name}" is already active` });
      return;
    }

    // Only a sprint still in planning can start (never re-open a closed one)
    const { data: target } = await supabase
      .from("sprints")
      .select("status")
      .eq("id", sprintId)
      .eq("project_id", projectId)
      .maybeSingle();

    if (!target) {
      res.status(404).json({ error: "Sprint not found" });
      return;
    }

    if (target.status !== "planning") {
      res.status(400).json({ error: "Only a sprint in planning can be started" });
      return;
    }

    // Start the sprint
    const { data, error } = await supabase
      .from("sprints")
      .update({ status: "active" })
      .eq("id", sprintId)
      .eq("project_id", projectId)
      .eq("status", "planning")
      .select()
      .single();

    if (error || !data) {
      res
        .status(400)
        .json({ error: error?.message ?? "Failed to start sprint" });
      return;
    }

    // Invalidate layout cache for all project members
    const { data: members } = await supabase
      .from("project_members")
      .select("user_id")
      .eq("project_id", projectId);

    if (members) {
      await invalidateProjectLayout(
        projectId,
        members.map((m) => m.user_id)
      );
    }

    // Push SSE to all members
    pushToProject(projectId, "update", {
      actions: [
        { type: "invalidate_layout" },
        {
          type: "show_notification",
          message: `Sprint "${data.name}" has started!`,
          variant: "success",
        },
      ],
    });

    res.json({ sprint: data });
  }
);

// ─── Close Sprint — Manager Only ──────────────────────────────────────────────

router.post(
  "/:projectId/sprints/:sprintId/close",
  requireRole("manager"),
  async (req: Request, res: Response): Promise<void> => {
    const { projectId, sprintId } = req.params as {
      projectId: string;
      sprintId: string;
    };

    // Confirm the sprint belongs to this project before touching any issues
    const { data: sprint } = await supabase
      .from("sprints")
      .select("id, status")
      .eq("id", sprintId)
      .eq("project_id", projectId)
      .maybeSingle();

    if (!sprint) {
      res.status(404).json({ error: "Sprint not found" });
      return;
    }

    if (sprint.status !== "active") {
      res.status(400).json({ error: "Only an active sprint can be closed" });
      return;
    }

    // Close the sprint first. The status check in the update means only one
    // request can close it, even if two arrive at once.
    const { data, error } = await supabase
      .from("sprints")
      .update({ status: "closed" })
      .eq("id", sprintId)
      .eq("project_id", projectId)
      .eq("status", "active")
      .select()
      .maybeSingle();

    if (error || !data) {
      res.status(409).json({ error: "This sprint was already closed" });
      return;
    }

    // Then move unfinished issues back to the backlog. Settled ones (done,
    // resolved, closed) stay with the sprint they were finished in.
    const { error: moveError } = await supabase
      .from("issues")
      .update({ sprint_id: null })
      .eq("project_id", projectId)
      .eq("sprint_id", sprintId)
      .not("status", "in", "(done,resolved,closed)");

    if (moveError) {
      // Undo the close so the sprint and its issues stay in step. No issue
      // moved: a failed update changes no rows.
      await supabase
        .from("sprints")
        .update({ status: "active" })
        .eq("id", sprintId)
        .eq("project_id", projectId);

      res.status(500).json({
        error: "Couldn't move unfinished issues to the backlog, so the sprint is still active. Please try again.",
      });
      return;
    }

    // Invalidate layout for all members
    const { data: members } = await supabase
      .from("project_members")
      .select("user_id")
      .eq("project_id", projectId);

    if (members) {
      await invalidateProjectLayout(
        projectId,
        members.map((m) => m.user_id)
      );
    }

    // Push SSE
    pushToProject(projectId, "update", {
      actions: [
        { type: "invalidate_layout" },
        {
          type: "show_notification",
          message: `Sprint "${data.name}" closed. Incomplete issues moved to backlog.`,
          variant: "info",
        },
      ],
    });

    res.json({ sprint: data });
  }
);

export default router;
