import { Agent } from "agents";
import type { Severity, SimilarIncident } from "../../shared/incident";

/**
 * One per workspace: incident numbers, the index of past incidents and their learnings, and
 * (with #14) the routing table from Slack channels and Jira keys to incidents.
 *
 * Routes, under /agents/team-agent/:workspace:
 * - GET /   the workspace's incidents, newest first
 */
export type TeamAgentState = {
  /** Last incident number handed out, for INC-42 style keys. */
  lastIncidentNumber: number;
};

type IncidentRow = {
  id: string;
  number: number;
  title: string;
  service: string | null;
  severity: string | null;
  opened_at: string;
  resolved_at: string | null;
  summary: string | null;
  open_action_items: string;
};

export type IncidentSummary = {
  id: string;
  number: number;
  title: string;
  service?: string;
  severity: Severity | null;
  openedAt: string;
  resolvedAt?: string;
};

const MAX_SIMILAR = 3;
const MIN_SCORE = 2;
const STOPWORDS = new Set(
  "the and for are was were with from that this have has had not but our its into about since after before when what which there their they them been being api error errors issue incident"
    .split(" "),
);

export class TeamAgent extends Agent<Env, TeamAgentState> {
  initialState: TeamAgentState = { lastIncidentNumber: 0 };

  private schemaReady = false;

  async onRequest(request: Request): Promise<Response> {
    if (request.method !== "GET") {
      return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
    }
    return Response.json({ agent: "TeamAgent", id: this.name, incidents: this.listIncidents() });
  }

  /** Registers an incident and returns its number. Calling it again returns the same number. */
  registerIncident(input: { id: string; title: string; openedAt: string }): { number: number } {
    this.ensureSchema();
    const [existing] = this.sql<{ number: number }>`SELECT number FROM incidents WHERE id = ${input.id}`;
    if (existing) {
      this.sql`UPDATE incidents SET title = ${input.title} WHERE id = ${input.id}`;
      return { number: existing.number };
    }
    const number = this.state.lastIncidentNumber + 1;
    this.setState({ lastIncidentNumber: number });
    this.sql`INSERT INTO incidents (id, number, title, opened_at, open_action_items)
             VALUES (${input.id}, ${number}, ${input.title}, ${input.openedAt}, '[]')`;
    return { number };
  }

  /** Stores what a resolved incident taught, so later incidents can find it. */
  incidentResolved(input: {
    id: string;
    title: string;
    service?: string;
    severity: Severity | null;
    openedAt: string;
    resolvedAt: string;
    summary: string;
    openActionItems: string[];
  }): void {
    this.ensureSchema();
    const items = JSON.stringify(input.openActionItems.slice(0, 20));
    const updated = this.sql<{ id: string }>`
      UPDATE incidents SET title = ${input.title}, service = ${input.service ?? null},
        severity = ${input.severity}, opened_at = ${input.openedAt}, resolved_at = ${input.resolvedAt},
        summary = ${input.summary},
        open_action_items = ${items}
      WHERE id = ${input.id} RETURNING id`;
    if (updated.length > 0) return;
    const number = this.state.lastIncidentNumber + 1;
    this.setState({ lastIncidentNumber: number });
    this.sql`INSERT INTO incidents (id, number, title, service, severity, opened_at, resolved_at, summary, open_action_items)
             VALUES (${input.id}, ${number}, ${input.title}, ${input.service ?? null}, ${input.severity},
                     ${input.openedAt}, ${input.resolvedAt}, ${input.summary}, ${items})`;
  }

  /**
   * Resolved incidents that look like this one: shared keywords in the title and summary, and
   * the same service. Keyword match for the MVP; Vectorize if it misses obvious matches.
   */
  findSimilar(input: { id: string; text: string; service?: string }): SimilarIncident[] {
    this.ensureSchema();
    const wanted = keywords(input.text);
    const rows = this.sql<IncidentRow>`
      SELECT * FROM incidents WHERE resolved_at IS NOT NULL AND id != ${input.id}
      ORDER BY resolved_at DESC LIMIT 200`;
    return rows
      .map((row) => {
        const theirs = keywords(`${row.title} ${row.summary ?? ""}`);
        let score = 0;
        for (const word of wanted) if (theirs.has(word)) score += 1;
        if (input.service && row.service === input.service) score += 2;
        return { row, score };
      })
      .filter(({ score }) => score >= MIN_SCORE)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_SIMILAR)
      .map(({ row }) => ({
        id: row.id,
        number: row.number,
        title: row.title,
        ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
        ...(row.summary ? { summary: row.summary } : {}),
        openActionItems: parseList(row.open_action_items),
      }));
  }

  listIncidents(): IncidentSummary[] {
    this.ensureSchema();
    return this.sql<IncidentRow>`SELECT * FROM incidents ORDER BY number DESC LIMIT 100`.map((row) => ({
      id: row.id,
      number: row.number,
      title: row.title,
      ...(row.service ? { service: row.service } : {}),
      severity: (row.severity as Severity | null) ?? null,
      openedAt: row.opened_at,
      ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
    }));
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.sql`CREATE TABLE IF NOT EXISTS incidents (
      id TEXT PRIMARY KEY,
      number INTEGER NOT NULL UNIQUE,
      title TEXT NOT NULL,
      service TEXT,
      severity TEXT,
      opened_at TEXT NOT NULL,
      resolved_at TEXT,
      summary TEXT,
      open_action_items TEXT NOT NULL DEFAULT '[]'
    )`;
    this.schemaReady = true;
  }
}

function keywords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) ?? [];
  return new Set(words.filter((word) => !STOPWORDS.has(word)));
}

function parseList(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}
