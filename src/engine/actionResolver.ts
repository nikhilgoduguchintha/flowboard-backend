import { supabase } from "../lib/supabase";
import type { ActionResult, Action } from "../types/index";

interface WebhookPayload {
  type: "INSERT" | "UPDATE" | "DELETE";
  table: string;
  // Supabase sends record: null on DELETE (the row is in old_record), and
  // old_record: null on INSERT
  record: Record<string, unknown> | null;
  old_record: Record<string, unknown> | null;
}

type Row = Record<string, unknown>;

export async function resolveActions(
  payload: WebhookPayload
): Promise<ActionResult | null> {
  const { type: event, table, record, old_record } = payload;

  // The row the event is about: the new row, or the deleted one on DELETE
  const row = record ?? old_record;
  if (!row) return null;

  switch (table) {
    case "issues":
      return resolveIssueActions(event, record, old_record, row);

    case "sprints":
      return resolveSprintActions(event, record, old_record, row);

    case "comments":
      return resolveCommentActions(event, row);

    case "project_members":
      return resolveMemberActions(event, row);

    default:
      return null;
  }
}

// ─── Issue Actions ────────────────────────────────────────────────────────────

function resolveIssueActions(
  event: string,
  record: Row | null,
  old_record: Row | null,
  row: Row
): ActionResult {
  const actions: Action[] = [];

  if (event === "UPDATE" && record && old_record) {
    if (record.status !== old_record.status) {
      actions.push({
        type: "move_card",
        cardId: record.id as string,
        toColumn: record.status as string,
        fromColumn: old_record.status as string,
      });

      if (record.status === "done" && record.sprint_id) {
        actions.push({
          type: "update_progress",
          sprintId: record.sprint_id as string,
        });
      }

      actions.push({
        type: "show_notification",
        message: `Issue status updated to ${record.status}`,
        variant: "info",
      });
    }

    if (record.assignee_id !== old_record.assignee_id) {
      actions.push({
        type: "invalidate_issues",
        projectId: record.project_id as string,
      });
    }
  }

  if (event === "INSERT" && record) {
    actions.push({
      type: "invalidate_issues",
      projectId: record.project_id as string,
    });
    actions.push({
      type: "show_notification",
      message: `New issue created`,
      variant: "info",
    });
  }

  if (event === "DELETE" && old_record) {
    actions.push({
      type: "remove_card",
      cardId: old_record.id as string,
      projectId: old_record.project_id as string,
    });
  }

  // Layout facts computed from issues (open bugs, overdue, assigned count)
  // may have changed: clear every member's cached layout and tell open
  // boards to refetch it. Only for changes that can affect those facts, so
  // edits like a title or description change don't trigger a refetch.
  if (affectsLayout(event, record, old_record)) {
    actions.push({ type: "invalidate_layout" });
  }

  return { projectId: (row.project_id as string) ?? null, actions };
}

// Issue fields the layout rules read (see buildUserContext)
const LAYOUT_ISSUE_FIELDS = ["status", "type", "due_date", "assignee_id"];

function affectsLayout(
  event: string,
  record: Row | null,
  old_record: Row | null
): boolean {
  if (event === "INSERT" || event === "DELETE") return true;
  if (event !== "UPDATE" || !record || !old_record) return false;
  return LAYOUT_ISSUE_FIELDS.some((f) => record[f] !== old_record[f]);
}

// ─── Sprint Actions ───────────────────────────────────────────────────────────

function resolveSprintActions(
  event: string,
  record: Row | null,
  old_record: Row | null,
  row: Row
): ActionResult {
  const actions: Action[] = [];

  if (event === "UPDATE" && record && old_record) {
    const statusChanged = record.status !== old_record.status;

    if (statusChanged) {
      actions.push({ type: "invalidate_layout" });
      actions.push({
        type: "show_notification",
        message:
          record.status === "active"
            ? `Sprint "${record.name}" has started!`
            : `Sprint "${record.name}" has closed.`,
        variant: record.status === "active" ? "success" : "info",
      });
    }
  }

  return {
    projectId: (row.project_id as string) ?? null,
    actions,
  };
}

// ─── Comment Actions ──────────────────────────────────────────────────────────

async function resolveCommentActions(
  event: string,
  row: Row
): Promise<ActionResult> {
  const actions: Action[] = [];

  // Look up project_id via the issue. maybeSingle: when a whole issue is
  // deleted its comments are deleted too, and the issue is already gone —
  // projectId is then null and nothing is pushed (remove_card covers it).
  const issueId = row.issue_id as string;
  const { data: issue } = await supabase
    .from("issues")
    .select("project_id")
    .eq("id", issueId)
    .maybeSingle();

  const projectId = issue?.project_id ?? null;

  // Other viewers of the issue see a deleted comment disappear
  if (event === "DELETE") {
    actions.push({ type: "invalidate_comments", issueId });
  }

  if (event === "INSERT") {
    actions.push({
      type: "invalidate_comments",
      issueId,
    });

    // Handled server-side only (webhookHandler sends a personal notification
    // to each mentioned member); never broadcast to the project.
    // mentions holds user IDs, resolved and member-checked when posted.
    const mentions = row.mentions as string[];
    if (mentions?.length > 0) {
      actions.push({
        type: "notify_mentions",
        userIds: mentions,
        issueId,
        commentId: row.id as string,
        authorId: row.author_id as string,
      });
    }
  }

  return {
    projectId,
    issueId,
    actions,
  };
}

// ─── Member Actions ───────────────────────────────────────────────────────────

function resolveMemberActions(event: string, row: Row): ActionResult {
  const actions: Action[] = [];

  if (["INSERT", "UPDATE", "DELETE"].includes(event)) {
    actions.push({
      type: "invalidate_layout",
      userId: row.user_id as string,
    });
  }

  return {
    projectId: (row.project_id as string) ?? null,
    actions,
  };
}
