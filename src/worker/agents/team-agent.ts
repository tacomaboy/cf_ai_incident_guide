import { Agent, getAgentByName, type Connection } from "agents";
import type { Severity, SimilarIncident } from "../../shared/incident";
import { cosine, embed } from "../llm/embeddings";

/**
 * One per workspace: incident numbers, the index of past incidents and what they taught, and
 * (with #14) the routing table from Slack channels and Jira keys to incidents. This is the
 * workspace's memory across incidents.
 *
 * Routes, under /agents/team-agent/:workspace:
 * - GET /                        the workspace's incidents, newest first
 * - GET /similar?text=&service=  how each resolved incident scores against a description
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
  embedding: string | null;
};

type DashboardRow = Pick<IncidentRow, "id" | "number" | "title" | "service" | "severity" | "opened_at" | "resolved_at"> & {
  requested_responders: string | null;
};

export type IncidentSummary = {
  id: string;
  number: number;
  title: string;
  service?: string;
  severity: Severity | null;
  openedAt: string;
  resolvedAt?: string;
  requestedResponders?: string[];
};

export type SimilarityScore = {
  number: number;
  title: string;
  score: number;
  meaning: number;
  sharedWords: number;
  sameService: boolean;
};

const MAX_SIMILAR = 3;
/** Combined score a past incident needs to count as similar; calibrated in docs/DESIGN.md. */
const MIN_SCORE = 0.7;
const WORD_WEIGHT = 0.02;
const MAX_WORDS_COUNTED = 5;
const SERVICE_WEIGHT = 0.06;
/** Past incidents without a vector get one on the next search, this many at a time. */
const BACKFILL_BATCH = 20;
const DASHBOARD_BACKFILL_BATCH = 8;
const DASHBOARD_TOKEN_KEY = "dashboard-token";
const STOPWORDS = new Set(
  "the and for are was were with from that this have has had not but our its into about since after before when what which there their they them been being api error errors issue incident"
    .split(" "),
);

export class TeamAgent extends Agent<Env, TeamAgentState> {
  initialState: TeamAgentState = { lastIncidentNumber: 0 };

  private schemaReady = false;
  private dashboardBackfill?: Promise<void>;

  /** Only the agent's own code changes its state: never a client (see the WebSocket note in index.ts). */
  validateStateChange(_next: TeamAgentState, source: Connection | "server"): void {
    if (source !== "server") throw new Error("The workspace can't be changed by a client.");
  }

  /** Keep the same link across repeated or concurrent requests to share the workspace. */
  dashboardToken(): string {
    const storage = this.ctx.storage.kv;
    const existing = storage.get<string>(DASHBOARD_TOKEN_KEY);
    if (existing) return existing;
    const token = crypto.randomUUID();
    storage.put(DASHBOARD_TOKEN_KEY, token);
    return token;
  }

  revokeDashboardToken(): string | undefined {
    const storage = this.ctx.storage.kv;
    const token = storage.get<string>(DASHBOARD_TOKEN_KEY);
    storage.delete(DASHBOARD_TOKEN_KEY);
    return token;
  }

  async sharedDashboardIncidents(token: string): Promise<IncidentSummary[] | null> {
    if (this.ctx.storage.kv.get(DASHBOARD_TOKEN_KEY) !== token) return null;
    const incidents = await this.listIncidents();
    return this.ctx.storage.kv.get(DASHBOARD_TOKEN_KEY) === token ? incidents : null;
  }

  /** The reserved dashboard-links TeamAgent uses these RPCs as a reverse lookup. */
  setDashboardWorkspace(token: string, workspace: string): void {
    this.ctx.storage.kv.put(`dashboard:${token}`, workspace);
  }

  getDashboardWorkspace(token: string): string | undefined {
    return this.ctx.storage.kv.get<string>(`dashboard:${token}`);
  }

  removeDashboardWorkspace(token: string): void {
    this.ctx.storage.kv.delete(`dashboard:${token}`);
  }

  async onRequest(request: Request): Promise<Response> {
    if (request.method !== "GET") {
      return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
    }
    const url = new URL(request.url);
    const path = url.pathname.split("/").slice(4).filter(Boolean).join("/");
    if (path === "") {
      return Response.json(
        { agent: "TeamAgent", id: this.name, incidents: await this.listIncidents() },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (path === "similar") {
      const text = (url.searchParams.get("text") ?? "").slice(0, 2000);
      if (!text.trim()) return new Response("Pass ?text=", { status: 400 });
      const service = url.searchParams.get("service") ?? undefined;
      return Response.json(await this.score({ id: "", text, ...(service ? { service } : {}) }));
    }
    return new Response("Not found", { status: 404 });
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
    this.sql`INSERT INTO incidents (id, number, title, opened_at, open_action_items, requested_responders)
             VALUES (${input.id}, ${number}, ${input.title}, ${input.openedAt}, '[]', '[]')`;
    return { number };
  }

  /** Stores what a resolved incident taught, with a vector of its meaning, so later incidents can find it. */
  async incidentResolved(input: {
    id: string;
    title: string;
    service?: string;
    severity: Severity | null;
    openedAt: string;
    resolvedAt: string;
    summary: string;
    openActionItems: string[];
  }): Promise<void> {
    this.ensureSchema();
    const items = JSON.stringify(input.openActionItems.slice(0, 20));
    const [vector] = await embed(this.env, [indexText(input.title, input.service ?? null, input.summary)]);
    const embedding = vector ? JSON.stringify(vector) : null;
    const updated = this.sql<{ id: string }>`
      UPDATE incidents SET title = ${input.title}, service = ${input.service ?? null},
        severity = ${input.severity}, opened_at = ${input.openedAt}, resolved_at = ${input.resolvedAt},
        summary = ${input.summary}, open_action_items = ${items}, embedding = ${embedding}
      WHERE id = ${input.id} RETURNING id`;
    if (updated.length > 0) return;
    const number = this.state.lastIncidentNumber + 1;
    this.setState({ lastIncidentNumber: number });
    this.sql`INSERT INTO incidents (id, number, title, service, severity, opened_at, resolved_at, summary, open_action_items, embedding)
             VALUES (${input.id}, ${number}, ${input.title}, ${input.service ?? null}, ${input.severity},
                     ${input.openedAt}, ${input.resolvedAt}, ${input.summary}, ${items}, ${embedding})`;
  }

  /**
   * Resolved incidents that look like this one. Mostly by meaning (cosine similarity of
   * embeddings), nudged up by shared words and the same service, so "can't complete purchases"
   * finds "Checkout API returning 5xx errors". Vectors are compared in code: a workspace holds
   * hundreds of incidents at most, so a vector index (Vectorize) would add a resource for no gain.
   */
  async findSimilar(input: { id: string; text: string; service?: string }): Promise<SimilarIncident[]> {
    const scored = await this.score(input);
    const rows = new Map(this.resolvedRows(input.id).map((row) => [row.number, row]));
    return scored
      .filter((match) => match.score >= MIN_SCORE)
      .slice(0, MAX_SIMILAR)
      .flatMap((match) => {
        const row = rows.get(match.number);
        if (!row) return [];
        return [
          {
            id: row.id,
            number: row.number,
            title: row.title,
            ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
            ...(row.summary ? { summary: row.summary } : {}),
            openActionItems: parseList(row.open_action_items),
          },
        ];
      });
  }

  /** The incident owns the requests. Only update its existing index row, so deletion wins. */
  setDashboardRequests(incidentId: string, responders: string): void {
    this.ensureSchema();
    this.sql`UPDATE incidents SET requested_responders = ${responders}
             WHERE id = ${incidentId} AND resolved_at IS NULL`;
  }

  async listIncidents(): Promise<IncidentSummary[]> {
    this.ensureSchema();
    let rows = this.dashboardRows();
    const missing = rows.filter((row) => !row.resolved_at && row.requested_responders === null).slice(0, DASHBOARD_BACKFILL_BATCH);
    if (missing.length > 0) {
      this.dashboardBackfill ??= this.backfillDashboardRequests(missing).finally(() => {
        this.dashboardBackfill = undefined;
      });
      await this.dashboardBackfill;
      rows = this.dashboardRows();
    }
    return rows.map((row) => {
      const responders = row.resolved_at ? [] : parseList(row.requested_responders ?? "[]");
      return {
        id: row.id,
        number: row.number,
        title: row.title,
        ...(row.service ? { service: row.service } : {}),
        severity: (row.severity as Severity | null) ?? null,
        openedAt: row.opened_at,
        ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
        ...(responders.length > 0 ? { requestedResponders: responders } : {}),
      };
    });
  }

  private dashboardRows(): DashboardRow[] {
    return this.sql<DashboardRow>`SELECT id, number, title, service, severity, opened_at, resolved_at, requested_responders
                                 FROM incidents ORDER BY number DESC LIMIT 100`;
  }

  /** Older active incidents may already have pending role proposals. Read each once. */
  private async backfillDashboardRequests(rows: DashboardRow[]): Promise<void> {
    await Promise.all(rows.map(async (row) => {
      try {
        const incident = await getAgentByName(this.env.IncidentAgent, row.id);
        const responders = await incident.dashboardRequestsFor(this.name);
        this.sql`UPDATE incidents SET requested_responders = ${JSON.stringify(responders)}
                 WHERE id = ${row.id} AND requested_responders IS NULL AND resolved_at IS NULL`;
      } catch (error) {
        console.warn("backfilling dashboard requests failed", row.id, error);
      }
    }));
  }

  /** Every incident id in the workspace, for deleting the workspace. */
  incidentIds(): string[] {
    this.ensureSchema();
    return this.sql<{ id: string }>`SELECT id FROM incidents`.map((row) => row.id);
  }

  /** Removes one incident from the index, and its webhook routes, when it is deleted. */
  forgetIncident(id: string): void {
    this.ensureSchema();
    this.sql`DELETE FROM incidents WHERE id = ${id}`;
    this.sql`DELETE FROM channel_routes WHERE incident_id = ${id}`;
  }

  // ---- Webhook routing (#14) ----

  /**
   * Records which incident a channel's webhooks belong to, by routing key ("slack:C0123",
   * "jira:INC-12"). Set when IncidentOpenWorkflow links a new incident's channels.
   */
  addRoutes(incidentId: string, keys: string[]): void {
    this.ensureSchema();
    for (const key of keys) {
      this.sql`INSERT OR REPLACE INTO channel_routes (key, incident_id) VALUES (${key}, ${incidentId})`;
    }
  }

  /** The incident each routing key belongs to; keys with no incident are left out. */
  incidentsFor(keys: string[]): Record<string, string> {
    this.ensureSchema();
    const found: Record<string, string> = {};
    for (const key of keys) {
      const [row] = this.sql<{ incident_id: string }>`SELECT incident_id FROM channel_routes WHERE key = ${key}`;
      if (row) found[key] = row.incident_id;
    }
    return found;
  }

  /** Every resolved incident scored against a description, best first. */
  private async score(input: { id: string; text: string; service?: string }): Promise<SimilarityScore[]> {
    const rows = this.resolvedRows(input.id);
    if (rows.length === 0) return [];
    await this.backfill(rows);
    const [query] = await embed(this.env, [input.text]);
    const wanted = keywords(input.text);
    const service = input.service?.toLowerCase();
    return rows
      .map((row) => {
        const vector = row.embedding ? (JSON.parse(row.embedding) as number[]) : null;
        const meaning = query && vector ? cosine(query, vector) : 0;
        const theirs = keywords(`${row.title} ${row.summary ?? ""}`);
        let sharedWords = 0;
        for (const word of wanted) if (theirs.has(word)) sharedWords += 1;
        const sameService = Boolean(service && row.service?.toLowerCase() === service);
        const score =
          meaning + WORD_WEIGHT * Math.min(sharedWords, MAX_WORDS_COUNTED) + (sameService ? SERVICE_WEIGHT : 0);
        return {
          number: row.number,
          title: row.title,
          score: round(score),
          meaning: round(meaning),
          sharedWords,
          sameService,
        };
      })
      .sort((a, b) => b.score - a.score);
  }

  /** Gives resolved incidents saved before embeddings existed a vector, a batch at a time. */
  private async backfill(rows: IncidentRow[]): Promise<void> {
    const missing = rows.filter((row) => !row.embedding).slice(0, BACKFILL_BATCH);
    if (missing.length === 0) return;
    const vectors = await embed(this.env, missing.map((row) => indexText(row.title, row.service, row.summary ?? "")));
    missing.forEach((row, index) => {
      const vector = vectors[index];
      if (!vector) return;
      row.embedding = JSON.stringify(vector);
      this.sql`UPDATE incidents SET embedding = ${row.embedding} WHERE id = ${row.id}`;
    });
  }

  private resolvedRows(excludeId: string): IncidentRow[] {
    this.ensureSchema();
    return this.sql<IncidentRow>`
      SELECT * FROM incidents WHERE resolved_at IS NOT NULL AND id != ${excludeId}
      ORDER BY resolved_at DESC LIMIT 200`;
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
      open_action_items TEXT NOT NULL DEFAULT '[]',
      embedding TEXT,
      requested_responders TEXT
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS channel_routes (
      key TEXT PRIMARY KEY,
      incident_id TEXT NOT NULL
    )`;
    // Workspaces created before embeddings existed get the column added.
    const columns = this.sql<{ name: string }>`SELECT name FROM pragma_table_info('incidents')`;
    if (!columns.some((column) => column.name === "embedding")) {
      this.sql`ALTER TABLE incidents ADD COLUMN embedding TEXT`;
    }
    if (!columns.some((column) => column.name === "requested_responders")) {
      this.sql`ALTER TABLE incidents ADD COLUMN requested_responders TEXT`;
    }
    this.schemaReady = true;
  }
}

/** What an incident is about, for its vector: title, service and what the postmortem found. */
function indexText(title: string, service: string | null, summary: string): string {
  return [title, service ? `Service: ${service}.` : "", summary].filter(Boolean).join("\n");
}

function keywords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) ?? [];
  return new Set(words.filter((word) => !STOPWORDS.has(word)));
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function parseList(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}
