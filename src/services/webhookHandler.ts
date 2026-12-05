import { supabase } from "../lib/supabase";
import { resolveActions } from "../engine/actionResolver";
import {
  disconnectUserFromProject,
  pushToProject,
  pushToUser,
} from "./sseManager";
import { invalidateProjectLayout, invalidateUserLayout } from "./cacheService";

// ─── Types ────────────────────────────────────────────────────────────────────

interface WebhookPayload {
  type: "INSERT" | "UPDATE" | "DELETE";
  table: string;
  schema: string;
  record: Record<string, unknown> | null;
  old_record: Record<string, unknown> | null;
}

// ─── Main Handler ─────────────────────────────────────────────────────────────

export async function handleWebhook(payload: WebhookPayload): Promise<void> {
  // Log webhook for reliability — store before processing
  const loggedPayload: Record<string, unknown> = {
    table_name: payload.table,
    event_type: payload.type,
    ...payload,
  };

  const { data: event, error: logError } = await supabase
    .from("webhook_events")
    .insert({ payload: loggedPayload })
    .select("id")
    .single();

  if (logError || !event) {
    return;
  }

  try {
    const result = await resolveActions(payload);

    if (!result || result.actions.length === 0) {
      await markProcessed(event.id, loggedPayload, result?.projectId ?? null);
      return;
    }

    const { projectId, actions } = result;

    // ── Removed member: close their live connections to this project ───────
    // Covers removals that don't go through the API (e.g. the Supabase
    // dashboard). Runs before the project push below so they don't get it.
    if (
      payload.table === "project_members" &&
      payload.type === "DELETE" &&
      payload.old_record?.user_id &&
      projectId
    ) {
      disconnectUserFromProject(payload.old_record.user_id as string, projectId);
    }

    // ── Handle layout invalidation ──────────────────────────────────────────
    const layoutAction = actions.find((a) => a.type === "invalidate_layout");

    if (layoutAction) {
      const targetUserId = layoutAction.userId as string | undefined;

      if (targetUserId && projectId) {
        await invalidateUserLayout(targetUserId, projectId);
      } else if (projectId) {
        const memberIds = await getProjectMemberIds(projectId);
        await invalidateProjectLayout(projectId, memberIds);
      }
    }

    // ── Push actions via SSE ────────────────────────────────────────────────
    // notify_mentions is for specific users only — keep it out of the
    // project-wide broadcast, or every member sees "You were mentioned"
    const mentionAction = actions.find((a) => a.type === "notify_mentions");
    const broadcastActions = actions.filter(
      (a) => a.type !== "notify_mentions"
    );

    if (projectId) {
      pushToProject(projectId, "update", {
        actions: [...broadcastActions, { type: "invalidate_activity", projectId }],
      });
    }

    // ── Handle @mention notifications ───────────────────────────────────────
    if (mentionAction && projectId) {
      await handleMentionNotifications({
        projectId,
        userIds: mentionAction.userIds as string[],
        issueId: mentionAction.issueId as string,
        commentId: mentionAction.commentId as string,
        authorId: mentionAction.authorId as string,
      });
    }

    // ── Handle user-specific layout invalidation via SSE ───────────────────
    if (layoutAction?.userId) {
      pushToUser(layoutAction.userId as string, "update", {
        actions: [{ type: "invalidate_layout" }],
      });
    }

    await markProcessed(event.id, loggedPayload, projectId);
  } catch (err) {
    await markFailed(
      event.id,
      err instanceof Error ? err.message : "Unknown error"
    );
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function getProjectMemberIds(projectId: string): Promise<string[]> {
  const { data } = await supabase
    .from("project_members")
    .select("user_id")
    .eq("project_id", projectId);

  return data?.map((m) => m.user_id) ?? [];
}

// Notifies each mentioned user. The IDs were resolved from project members
// when the comment was posted; membership is re-checked here (someone may
// have been removed since, or the row written outside the API), so the
// issue is never revealed to outsiders. The author is never notified.
async function handleMentionNotifications({
  projectId,
  userIds,
  issueId,
  commentId,
  authorId,
}: {
  projectId: string;
  userIds: string[];
  issueId: string;
  commentId: string;
  authorId: string;
}): Promise<void> {
  if (!userIds?.length) return;

  const [{ data: members }, { data: author }, { data: issue }] =
    await Promise.all([
      supabase
        .from("project_members")
        .select("user_id")
        .eq("project_id", projectId)
        .in("user_id", userIds),
      supabase.from("users").select("name").eq("id", authorId).maybeSingle(),
      supabase.from("issues").select("title").eq("id", issueId).maybeSingle(),
    ]);

  if (!members) return;

  const who = author?.name ?? "Someone";
  const where = issue?.title ? ` on "${issue.title}"` : "";
  const message = `${who} mentioned you${where}`;

  members
    .map((m) => m.user_id as string)
    .filter((userId) => userId !== authorId)
    .forEach((userId) => {
      pushToUser(userId, "notification", {
        kind: "mention",
        message,
        projectId,
        issueId,
        commentId,
      });
    });
}

// Stamps the resolved project onto the stored payload so the activity feed
// can be filtered per project (comments only know their issue_id, so the
// project has to be resolved here rather than read from the raw record).
async function markProcessed(
  eventId: string,
  loggedPayload: Record<string, unknown>,
  projectId: string | null
): Promise<void> {
  await supabase
    .from("webhook_events")
    .update({
      processed_at: new Date().toISOString(),
      ...(projectId && { payload: { ...loggedPayload, project_id: projectId } }),
    })
    .eq("id", eventId);
}

async function markFailed(eventId: string, error: string): Promise<void> {
  await supabase.from("webhook_events").update({ error }).eq("id", eventId);
}
