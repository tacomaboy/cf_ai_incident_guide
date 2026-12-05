import { getAgentByName } from "agents";
import type { TeamAgent } from "./agents/team-agent";

const WORKSPACE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const LINK_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NO_STORE = { "cache-control": "no-store" };

/** A reserved TeamAgent instance maps links to their workspace without putting its ID in the URL. */
function dashboardLinks(env: Env) {
  return getAgentByName(env.TeamAgent, "~dashboard-links");
}

export async function handleDashboardShare(request: Request, env: Env, pathname: string): Promise<Response | null> {
  if (pathname === "/api/workspaces/dashboard-link" && request.method !== "DELETE") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const workspace = request.headers.get("x-workspace");
    if (!workspace || !WORKSPACE_ID.test(workspace)) {
      return new Response("Send your workspace id in X-Workspace.", { status: 400, headers: NO_STORE });
    }
    const team = await getAgentByName(env.TeamAgent, workspace);
    const token = await team.dashboardToken();
    const links = await dashboardLinks(env);
    await links.setDashboardWorkspace(token, workspace);
    return Response.json({ token }, { headers: NO_STORE });
  }

  const token = /^\/api\/workspace-dashboards\/([^/]+)$/.exec(pathname)?.[1];
  if (!token) return null;
  if (request.method !== "GET") return methodNotAllowed("GET");
  if (!LINK_TOKEN.test(token)) return linkNotFound();
  const links = await dashboardLinks(env);
  const workspace = await links.getDashboardWorkspace(token);
  if (!workspace) return linkNotFound();
  const team = await getAgentByName(env.TeamAgent, workspace);
  const incidents = await team.sharedDashboardIncidents(token);
  if (!incidents) return linkNotFound();
  return Response.json({ incidents }, { headers: NO_STORE });
}

export async function revokeDashboardShare(env: Env, team: DurableObjectStub<TeamAgent>): Promise<void> {
  const token = await team.revokeDashboardToken();
  if (!token) return;
  const links = await dashboardLinks(env);
  await links.removeDashboardWorkspace(token);
}

function methodNotAllowed(allow: string): Response {
  return new Response("Method not allowed", { status: 405, headers: { ...NO_STORE, allow } });
}

function linkNotFound(): Response {
  return new Response("Dashboard link not found.", { status: 404, headers: NO_STORE });
}
