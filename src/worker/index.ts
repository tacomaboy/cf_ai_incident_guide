import { routeAgentRequest } from "agents";
import { handleDeletion } from "./deletion";
import { checkAiLimit } from "./limits";
import { handleJiraWebhook, handleSlackWebhook } from "./webhooks";

export { IncidentAgent } from "./agents/incident-agent";
export { TeamAgent } from "./agents/team-agent";
export { IncidentOpenWorkflow } from "./workflows/incident-open";
export { PostmortemWorkflow } from "./workflows/postmortem";

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/health") {
      return Response.json({ ok: true, service: "incident-guide" });
    }
    if (pathname === "/webhooks/slack") return handleSlackWebhook(request);
    if (pathname === "/webhooks/jira") return handleJiraWebhook(request);

    // DELETE /api/incidents/:id and /api/workspaces/:id
    const deletion = await handleDeletion(request, env, pathname);
    if (deletion) return deletion;

    // Routes that spend Workers AI are rate limited per client before they reach an agent.
    const limited = await checkAiLimit(request, env, pathname);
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
