import { Agent } from "agents";

/**
 * One per workspace: the routing table (Slack channel or Jira key to incident), the index
 * of past incidents and their learnings, and the workspace's channel configuration.
 *
 * Scaffold only. Routing arrives with #14 and memory with #6.
 */
export type TeamAgentState = {
  /** Last incident number handed out, for INC-42 style keys. */
  lastIncidentNumber: number;
};

export class TeamAgent extends Agent<Env, TeamAgentState> {
  initialState: TeamAgentState = { lastIncidentNumber: 0 };

  /** Requests to /agents/team-agent/:id/* arrive here. */
  async onRequest(request: Request): Promise<Response> {
    if (request.method === "GET") {
      return Response.json({ agent: "TeamAgent", id: this.name, state: this.state });
    }
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
  }
}
