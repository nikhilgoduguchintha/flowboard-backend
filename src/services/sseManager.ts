import { randomUUID } from "crypto";
import type { Response } from "express";

// ─── Types ────────────────────────────────────────────────────────────────────

interface SSEClient {
  id: string;
  userId: string;
  projectId: string;
  res: Response;
  connectedAt: Date;
}

// ─── State ────────────────────────────────────────────────────────────────────
//
// Each open EventSource (one per browser tab / project page) is its own
// connection, so a user can have several at once — e.g. two tabs, or two
// projects side by side — and closing one never affects the others.

// connectionId → client
const clients = new Map<string, SSEClient>();

// userId → connectionIds
const userIndex = new Map<string, Set<string>>();

// projectId → connectionIds
const projectIndex = new Map<string, Set<string>>();

// Upper bound per user so a runaway client can't hold unlimited sockets.
// When exceeded, the oldest connection is closed (its tab will reconnect if
// it is still open).
const MAX_CONNECTIONS_PER_USER = 10;

function addToIndex(index: Map<string, Set<string>>, key: string, id: string) {
  let set = index.get(key);
  if (!set) {
    set = new Set();
    index.set(key, set);
  }
  set.add(id);
}

function removeFromIndex(
  index: Map<string, Set<string>>,
  key: string,
  id: string
) {
  const set = index.get(key);
  if (!set) return;
  set.delete(id);
  if (set.size === 0) index.delete(key);
}

// ─── Register ─────────────────────────────────────────────────────────────────

// Returns the connection id; pass it to removeClient when the request closes.
export function registerClient(
  userId: string,
  projectId: string,
  res: Response
): string {
  const userConnections = userIndex.get(userId);
  if (userConnections && userConnections.size >= MAX_CONNECTIONS_PER_USER) {
    // Sets keep insertion order, so the first id is the oldest connection
    const oldestId = userConnections.values().next().value as string;
    const oldest = clients.get(oldestId);
    removeClient(oldestId);
    oldest?.res.end();
  }

  const id = randomUUID();
  clients.set(id, { id, userId, projectId, res, connectedAt: new Date() });
  addToIndex(userIndex, userId, id);
  addToIndex(projectIndex, projectId, id);
  return id;
}

// ─── Remove ───────────────────────────────────────────────────────────────────

export function removeClient(connectionId: string): void {
  const client = clients.get(connectionId);
  if (!client) return;

  clients.delete(connectionId);
  removeFromIndex(userIndex, client.userId, connectionId);
  removeFromIndex(projectIndex, client.projectId, connectionId);
}

// ─── Send ─────────────────────────────────────────────────────────────────────

function send(connectionId: string, event: string, data: unknown): void {
  const client = clients.get(connectionId);
  if (!client) return;

  if (client.res.writableEnded || client.res.destroyed) {
    removeClient(connectionId);
    return;
  }

  try {
    client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    removeClient(connectionId);
  }
}

// Copy the id set before iterating: send() may remove dead connections
function sendToAll(ids: Set<string> | undefined, event: string, data: unknown) {
  if (!ids || ids.size === 0) return;
  [...ids].forEach((id) => send(id, event, data));
}

// ─── Push to User (every open connection of that user) ───────────────────────

export function pushToUser(userId: string, event: string, data: unknown): void {
  sendToAll(userIndex.get(userId), event, data);
}

// ─── Push to Project (every connection watching that project) ────────────────

export function pushToProject(
  projectId: string,
  event: string,
  data: unknown
): void {
  sendToAll(projectIndex.get(projectId), event, data);
}

// ─── Push to All ──────────────────────────────────────────────────────────────

export function pushToAll(event: string, data: unknown): void {
  sendToAll(new Set(clients.keys()), event, data);
}

// ─── Revoke Access ────────────────────────────────────────────────────────────
// Closes every connection a user has open on a project — used when they are
// removed from it, so an already-open tab stops receiving its events.
// The "revoked" event tells the client not to reconnect (it would get a 403).
// Returns how many connections were closed.

export function disconnectUserFromProject(
  userId: string,
  projectId: string
): number {
  const ids = [...(userIndex.get(userId) ?? [])].filter(
    (id) => clients.get(id)?.projectId === projectId
  );

  ids.forEach((id) => {
    const client = clients.get(id);
    send(id, "revoked", {
      projectId,
      message: "You were removed from this project",
    });
    removeClient(id);
    client?.res.end();
  });

  return ids.length;
}

// ─── Stats ────────────────────────────────────────────────────────────────────

export function getConnectionCount(): number {
  return clients.size;
}

export function getProjectConnectionCount(projectId: string): number {
  return projectIndex.get(projectId)?.size ?? 0;
}

export function getConnectionStats(): {
  total: number;
  users: number;
  projects: Record<string, number>;
} {
  const projects: Record<string, number> = {};
  projectIndex.forEach((ids, projectId) => {
    projects[projectId] = ids.size;
  });
  return { total: clients.size, users: userIndex.size, projects };
}
