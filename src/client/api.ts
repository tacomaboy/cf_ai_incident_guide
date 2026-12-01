/** Browser-side identity and URLs. There is no sign-in (see "Scope" in docs/DESIGN.md). */

const WORKSPACE_KEY = "incident-guide.workspace";
const NAME_KEY = "incident-guide.name";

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
  return (localStorage.getItem(NAME_KEY) ?? "").trim().slice(0, 40);
}

export function setAuthorName(name: string): void {
  localStorage.setItem(NAME_KEY, name.trim().slice(0, 40));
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

export function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
