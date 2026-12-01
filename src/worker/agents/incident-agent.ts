import { Agent } from "agents";

/**
 * One per incident, and the single source of truth for it: the record, the activity feed,
 * reminders and the outbox that keeps Slack, Jira and the web view in step.
 *
 * Scaffold only. The record, chat (#3, #5), Workflows (#4) and storage (#6) build on this.
 */
export type IncidentAgentState = {
  /** Set when the incident is opened; null until then. */
  openedAt: string | null;
};

export class IncidentAgent extends Agent<Env, IncidentAgentState> {
  initialState: IncidentAgentState = { openedAt: null };

  /** Requests to /agents/incident-agent/:id/* arrive here. */
  async onRequest(request: Request): Promise<Response> {
    if (request.method === "GET") {
      return Response.json({ agent: "IncidentAgent", id: this.name, state: this.state });
    }
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
  }
}
