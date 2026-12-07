/** Browser-side identity and URLs. There is no sign-in (see "Scope" in docs/DESIGN.md). */
import type { PortalMembership, Role } from "../shared/incident";
import { displayName } from "../shared/roles";
import type { SuspectDecision } from "../shared/suspects";

const WORKSPACE_KEY = "incident-guide.workspace";
const DASHBOARD_KEY = "incident-guide.dashboard";
const NAME_KEY = "incident-guide.name";
const EMAIL_KEY = "incident-guide.work-email";
const DASHBOARD_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The workspace this browser belongs to: an unguessable id kept in localStorage. */
export function workspaceId(): string {
  const stored = localStorage.getItem(WORKSPACE_KEY);
  if (stored && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) return stored;
  const id = crypto.randomUUID();
  localStorage.setItem(WORKSPACE_KEY, id);
  return id;
}

export function dashboardToken(): string | null {
  const link = window.location.pathname === "/" ? new URLSearchParams(window.location.search).get("workspace") : null;
  if (link && DASHBOARD_TOKEN.test(link)) return link;
  const saved = localStorage.getItem(DASHBOARD_KEY);
  return saved && DASHBOARD_TOKEN.test(saved) ? saved : null;
}

export function setDashboardToken(token: string | null): void {
  if (token) localStorage.setItem(DASHBOARD_KEY, token);
  else localStorage.removeItem(DASHBOARD_KEY);
}

export async function workspaceShareUrl(): Promise<string> {
  const res = await fetch("/api/workspaces/dashboard-link", {
    method: "POST",
    headers: { "x-workspace": workspaceId() },
  });
  if (!res.ok) throw new Error("Couldn't create a workspace link.");
  const { token } = (await res.json()) as { token: string };
  const url = new URL("/", window.location.origin);
  url.searchParams.set("workspace", token);
  return url.href;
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

export function setWorkEmail(email: string): string {
  const saved = email.trim();
  if (saved) localStorage.setItem(EMAIL_KEY, saved);
  else localStorage.removeItem(EMAIL_KEY);
  return saved;
}

/** A new, unguessable incident id: anyone with the link can open the incident. */
export function newIncidentId(): string {
  return crypto.randomUUID();
}

export const incidentPath = (id: string) => `/incidents/${encodeURIComponent(id)}`;
export const agentPath = (id: string) => `/agents/incident-agent/${encodeURIComponent(id)}`;
export const teamPath = (workspace: string) => `/agents/team-agent/${encodeURIComponent(workspace)}`;
export const dashboardPath = (token: string) => `/api/workspace-dashboards/${encodeURIComponent(token)}`;

/** What GET /agents/team-agent/:workspace returns. */
export type IncidentSummary = {
  id: string;
  number: number;
  title: string;
  service?: string;
  severity: "SEV1" | "SEV2" | "SEV3" | null;
  openedAt: string;
  resolvedAt?: string;
  requestedResponders?: string[];
};
export type TeamSnapshot = { incidents: IncidentSummary[] };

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

/**
 * Confirms a change worth a look as a cause, rules it out, or puts it back (#17). Anyone may; the
 * name only says who decided. Returns an error message, or null.
 */
export async function settleSuspect(
  id: string,
  url: string,
  decision: SuspectDecision,
  author: string,
): Promise<string | null> {
  try {
    const response = await fetch(`${agentPath(id)}/suspects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url, decision, author }),
    });
    return response.ok ? null : (await response.text()) || "That didn't go through. Try again.";
  } catch {
    return "That didn't go through. Check your connection and try again.";
  }
}

export type PendingDecision = "confirm" | "dismiss";

/** Confirms or dismisses a waiting change. The updated record arrives over the stream. */
export async function settlePending(
  incidentId: string,
  id: string,
  decision: PendingDecision,
  author: string,
): Promise<string | null> {
  try {
    const response = await fetch(`${agentPath(incidentId)}/pending`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, decision, author }),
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
