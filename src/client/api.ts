/** Browser-side identity and URLs. There is no sign-in (see "Scope" in docs/DESIGN.md). */
import type { PortalMembership, Role } from "../shared/incident";
import { displayName } from "../shared/roles";

const WORKSPACE_KEY = "incident-guide.workspace";
const NAME_KEY = "incident-guide.name";
const EMAIL_KEY = "incident-guide.work-email";

/** The workspace this browser belongs to: an unguessable id kept in localStorage. */
export function workspaceId(): string {
  const stored = localStorage.getItem(WORKSPACE_KEY);
  if (stored && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) return stored;
  const id = crypto.randomUUID();
  localStorage.setItem(WORKSPACE_KEY, id);
  return id;
}

/** The name this person chose to show on their messages, if any. */
export function authorName(): string {
  return displayName(localStorage.getItem(NAME_KEY)) ?? "";
}

export function setAuthorName(value: string): string | undefined {
  const name = displayName(value);
  if (name) localStorage.setItem(NAME_KEY, name);
  return name;
}

export function workEmail(): string {
  return localStorage.getItem(EMAIL_KEY) ?? "";
}

export function setWorkEmail(email: string): void {
  localStorage.setItem(EMAIL_KEY, email);
}

/** A new, unguessable incident id: anyone with the link can open the incident. */
export function newIncidentId(): string {
  return crypto.randomUUID();
}

export const incidentPath = (id: string) => `/incidents/${encodeURIComponent(id)}`;
export const agentPath = (id: string) => `/agents/incident-agent/${encodeURIComponent(id)}`;
export const teamPath = (workspace: string) => `/agents/team-agent/${encodeURIComponent(workspace)}`;

/** What GET /agents/team-agent/:workspace returns. */
export type IncidentSummary = {
  id: string;
  number: number;
  title: string;
  service?: string;
  severity: "SEV1" | "SEV2" | "SEV3" | null;
  openedAt: string;
  resolvedAt?: string;
};
export type TeamSnapshot = { agent: "TeamAgent"; id: string; incidents: IncidentSummary[] };

/** Deletes an incident; only the workspace that opened it may. Returns an error message, or null. */
export async function deleteIncident(id: string): Promise<string | null> {
  const response = await fetch(`/api/incidents/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "x-workspace": workspaceId() },
  });
  return response.ok ? null : (await response.text()) || "The incident couldn't be deleted.";
}

/**
 * Starts delivering to a channel again after it stopped on repeated failures (#14), such as Jira
 * being down for a while. Returns an error message, or null.
 */
export async function retryChannel(id: string, channel: string): Promise<string | null> {
  try {
    const response = await fetch(`${agentPath(id)}/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel }),
    });
    return response.ok ? null : (await response.text()) || "That didn't go through. Try again.";
  } catch {
    return "That didn't go through. Check your connection and try again.";
  }
}

/** Retries a failed opening Workflow. Progress arrives on the incident stream. */
export async function retryOpening(id: string): Promise<string | null> {
  try {
    const response = await fetch(`${agentPath(id)}/opening`, { method: "POST" });
    return response.ok ? null : (await response.text()) || "Setup couldn't be retried. Try again.";
  } catch {
    return "Setup couldn't be retried. Check your connection and try again.";
  }
}

/** Join once per incident and read the same request's delivery status on subsequent calls. */
export async function joinIncident(
  id: string,
  email: string,
  retry: boolean,
  signal: AbortSignal,
): Promise<{ channels: PortalMembership[] } | { error: string }> {
  try {
    const response = await fetch(`${agentPath(id)}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, ...(retry ? { retry: true } : {}) }),
      signal,
    });
    if (!response.ok) return { error: (await response.text()) || "Couldn't join the incident. Try again." };
    return (await response.json()) as { channels: PortalMembership[] };
  } catch {
    return { error: "Couldn't check your incident membership. Try again." };
  }
}

/**
 * Confirms or rejects a role the Guide proposed. Only the person it names may: the agent checks
 * `author` against the proposal (#37). Returns an error message, or null.
 */
export async function settleRole(
  id: string,
  role: Role,
  decision: "confirm" | "reject",
  author: string,
): Promise<string | null> {
  try {
    const response = await fetch(`${agentPath(id)}/roles`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role, decision, author }),
    });
    return response.ok ? null : (await response.text()) || "That didn't go through. Try again.";
  } catch {
    return "That didn't go through. Check your connection and try again.";
  }
}

/** Deletes this browser's workspace and every incident in it, then starts a fresh one. */
export async function deleteWorkspace(): Promise<string | null> {
  const id = workspaceId();
  const response = await fetch(`/api/workspaces/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "x-workspace": id },
  });
  if (!response.ok) return (await response.text()) || "The workspace couldn't be deleted.";
  localStorage.removeItem(WORKSPACE_KEY);
  return null;
}

export function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
