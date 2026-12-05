import type { Request, Response, NextFunction } from "express";
import { supabase } from "../lib/supabase";

type Role = "manager" | "developer";

// The backend uses the service-role key, which bypasses Row Level Security.
// Every route that touches project data MUST go through one of the guards
// below — the database will not enforce access for us.

// ─── Platform Level ───────────────────────────────────────────────────────────
// Checks is_manager flag on the user's global account
// Used for: create project

export function requireManager(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!req.user?.is_manager) {
    res
      .status(403)
      .json({ error: "Only platform managers can perform this action" });
    return;
  }
  next();
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function firstString(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  return null;
}

async function getMemberRole(
  projectId: string,
  userId: string
): Promise<Role | null> {
  const { data, error } = await supabase
    .from("project_members")
    .select("role")
    .eq("project_id", projectId)
    .eq("user_id", userId)
    .maybeSingle();

  if (error || !data) return null;
  return data.role as Role;
}

// ─── Project Level ────────────────────────────────────────────────────────────
// Checks role within a specific project.
// projectId resolved from: params.projectId → query.projectId → body.projectId

export function requireRole(...roles: Role[]) {
  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const projectId =
        firstString(req.params.projectId) ??
        firstString(req.query?.projectId) ??
        firstString(req.body?.projectId);

      if (!projectId) {
        res
          .status(400)
          .json({ error: "projectId is required for authorization" });
        return;
      }

      const role = await getMemberRole(projectId, req.user.id);

      if (!role) {
        res.status(403).json({ error: "You are not a member of this project" });
        return;
      }

      if (!roles.includes(role)) {
        res.status(403).json({
          error: `This action requires one of these roles: ${roles.join(", ")}`,
        });
        return;
      }

      // Attach role so route handlers don't need to re-fetch it
      req.memberRole = role;
      next();
    } catch {
      res.status(500).json({ error: "Authorization failed" });
    }
  };
}

// ─── Project Membership Check ─────────────────────────────────────────────────
// Just checks the user is a member — no role restriction

export const requireMembership = requireRole("manager", "developer");

// ─── Issue Level ──────────────────────────────────────────────────────────────
// For routes addressed by :issueId — resolves the issue's project and checks
// the caller is a member of it. Exposes the project on req.issueProjectId.

export async function requireIssueAccess(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const issueId = firstString(req.params.issueId);
    if (!issueId) {
      res.status(400).json({ error: "issueId is required" });
      return;
    }

    const { data: issue } = await supabase
      .from("issues")
      .select("project_id")
      .eq("id", issueId)
      .maybeSingle();

    // Same response for "doesn't exist" and "not yours" — don't leak existence
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    const role = await getMemberRole(issue.project_id, req.user.id);
    if (!role) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    req.memberRole = role;
    req.issueProjectId = issue.project_id;
    next();
  } catch {
    res.status(500).json({ error: "Authorization failed" });
  }
}

// ─── Reference Validation ─────────────────────────────────────────────────────
// Ensures IDs supplied in a request body belong to the given project, so a
// member of project A can't attach an issue to project B's sprint, parent
// issue, or assign it to a non-member. Returns per-field error messages
// (keyed by request field name), or null when everything is valid.

export async function validateIssueRefs(
  projectId: string,
  refs: {
    sprintId?: string | null;
    parentId?: string | null;
    assigneeId?: string | null;
  }
): Promise<Record<string, string> | null> {
  const checks: Promise<[string, string] | null>[] = [];

  if (refs.sprintId) {
    checks.push(
      Promise.resolve(
        supabase
          .from("sprints")
          .select("id")
          .eq("id", refs.sprintId)
          .eq("project_id", projectId)
          .maybeSingle()
      ).then(({ data }) =>
        data ? null : ["sprintId", "That sprint doesn't belong to this project"]
      )
    );
  }

  if (refs.parentId) {
    checks.push(
      Promise.resolve(
        supabase
          .from("issues")
          .select("id")
          .eq("id", refs.parentId)
          .eq("project_id", projectId)
          .maybeSingle()
      ).then(({ data }) =>
        data
          ? null
          : ["parentId", "That parent issue doesn't belong to this project"]
      )
    );
  }

  if (refs.assigneeId) {
    checks.push(
      getMemberRole(projectId, refs.assigneeId).then((role) =>
        role ? null : ["assigneeId", "That person isn't a member of this project"]
      )
    );
  }

  const failures = (await Promise.all(checks)).filter(
    (f): f is [string, string] => f !== null
  );
  return failures.length > 0 ? Object.fromEntries(failures) : null;
}
