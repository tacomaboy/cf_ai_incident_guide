/**
 * The incident record: the IncidentAgent's state, and what the web app shows.
 * Shared by the Worker and the client. See "Data model" in docs/DESIGN.md.
 */

export const SOURCES = ["web", "slack", "jira", "github", "cloudflare", "guide"] as const;
export type Source = (typeof SOURCES)[number];

export const SEVERITIES = ["SEV1", "SEV2", "SEV3"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const STATUSES = ["investigating", "identified", "monitoring", "resolved"] as const;
export type Status = (typeof STATUSES)[number];

export const ROLES = ["commander", "comms", "ops"] as const;
export type Role = (typeof ROLES)[number];

export const TIMELINE_KINDS = ["detection", "finding", "action", "comms", "status"] as const;
export type TimelineKind = (typeof TIMELINE_KINDS)[number];

export type TimelineEntry = {
  at: string;
  kind: TimelineKind;
  text: string;
  source: Source;
  author?: string;
};

export type Signal = {
  at: string;
  metric: string;
  value: number;
  baseline: number;
  summary: string;
  dashboardUrl: string;
};

export type SuspectedChange = {
  source: "github" | "cloudflare";
  where: string;
  kind: "pr" | "commit" | "release" | "deploy" | "config";
  title: string;
  url: string;
  at: string;
  score: number;
  reason: string;
  status: "suspected" | "confirmed" | "ruled_out";
};

export type ActionItem = {
  id: string;
  text: string;
  owner?: string;
  done: boolean;
  jiraKey?: string;
};

export type Incident = {
  id: string;
  /** Per-workspace sequence: INC-42, #inc-42-... (0 until the TeamAgent assigns one). */
  number: number;
  title: string;
  /** Drives the GitHub and Cloudflare lookups. */
  service?: string;
  severity: Severity | null;
  status: Status;
  /** ISO time; moved to the metric onset when that is earlier. */
  startedAt: string;
  /** When a person or alert first noticed. */
  detectedAt?: string;
  resolvedAt?: string;
  roles: Partial<Record<Role, string>>;
  /** In words. */
  impact?: string;
  /** Computed from Cloudflare data. */
  impactMetrics?: { failedRequests: number; percentAffected: number; minutes: number };
  links: { slackChannelId?: string; slackUrl?: string; jiraKey?: string; jiraUrl?: string };
  timeline: TimelineEntry[];
  signals: Signal[];
  suspectedChanges: SuspectedChange[];
  actionItems: ActionItem[];
  nextUpdateDue?: string;
  postmortem: { status: "none" | "drafting" | "ready" | "failed"; step?: string; markdown?: string };
};

export function blankIncident(id: string, now: Date = new Date()): Incident {
  return {
    id,
    number: 0,
    title: "",
    severity: null,
    status: "investigating",
    startedAt: now.toISOString(),
    roles: {},
    links: {},
    timeline: [],
    signals: [],
    suspectedChanges: [],
    actionItems: [],
    postmortem: { status: "none" },
  };
}

/** What GET /agents/incident-agent/:id returns. */
export type IncidentSnapshot = { agent: "IncidentAgent"; id: string; state: Incident };
