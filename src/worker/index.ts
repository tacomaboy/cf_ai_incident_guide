import { routeAgentRequest } from "agents";
import { handleDashboardShare } from "./dashboard-share";
import { handleDeletion } from "./deletion";
import { checkAiLimit, checkDecisionLimit } from "./limits";
import { handleWebhook } from "./webhooks";

export { IncidentAgent } from "./agents/incident-agent";
export { TeamAgent } from "./agents/team-agent";
export { IncidentOpenWorkflow } from "./workflows/incident-open";
export { PostmortemWorkflow } from "./workflows/postmortem";

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/health") {
      return Response.json({ ok: true, service: "incident-guide" });
    }
    // POST /webhooks/slack, /webhooks/jira: verified, answered at once, then routed to the incident.
    const webhook = await handleWebhook(request, env, ctx, pathname);
    if (webhook) return webhook;

    const dashboard = await handleDashboardShare(request, env, pathname);
    if (dashboard) return dashboard;

    // DELETE /api/incidents/:id and /api/workspaces/:id
    const deletion = await handleDeletion(request, env, pathname);
    if (deletion) return deletion;

    // Routes that spend Workers AI, and decisions every channel hears about, are rate limited per
    // client before they reach an agent.
    const limited = (await checkAiLimit(request, env, pathname)) ?? (await checkDecisionLimit(request, env, pathname));
    if (limited) return limited;

    // /agents/incident-agent/:id and /agents/team-agent/:id, over plain HTTP only. The app never
    // uses WebSockets, and the Agents SDK would let a WebSocket client replace an agent's state.
    return (
      (await routeAgentRequest(request, env, {
        onBeforeConnect: () => new Response("This app doesn't use WebSockets.", { status: 403 }),
      })) ?? new Response("Not found", { status: 404 })
    );
  },
} satisfies ExportedHandler<Env>;
