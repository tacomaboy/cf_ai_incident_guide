import { getAgentByName } from "agents";
import { revokeDashboardShare } from "./dashboard-share";

/**
 * Deleting data, on request from the browser that owns it (see "Memory" in docs/DESIGN.md).
 *
 * - DELETE /api/incidents/:id    one incident: its record, conversation, reminders and runs
 * - DELETE /api/workspaces/:id   the workspace's index and every incident in it
 *
 * Both take the browser's workspace id (the X-Workspace header). An incident can only be deleted
 * from the workspace that opened it, and a workspace only by a browser that holds its id.
 *
 * The Worker does the deleting, not the agents themselves: Agent.destroy() wipes the agent's
 * storage and aborts its isolate, so it can't answer the request that asked for it.
 */

const INCIDENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const WORKSPACE_ID = /^[A-Za-z0-9_-]{8,64}$/;

export async function handleDeletion(request: Request, env: Env, pathname: string): Promise<Response | null> {
  const incident = /^\/api\/incidents\/([^/]+)$/.exec(pathname);
  const workspace = /^\/api\/workspaces\/([^/]+)$/.exec(pathname);
  if (!incident && !workspace) return null;
  if (request.method !== "DELETE") return new Response("Method not allowed", { status: 405, headers: { allow: "DELETE" } });

  const caller = request.headers.get("x-workspace");
  if (!caller || !WORKSPACE_ID.test(caller)) return new Response("Send your workspace id in X-Workspace.", { status: 400 });

  if (incident?.[1]) {
    const id = decodeURIComponent(incident[1]);
    if (!INCIDENT_ID.test(id)) return new Response("Not found", { status: 404 });
    const deleted = await deleteIncident(env, id, caller);
    if (!deleted) return new Response("Only the workspace that opened this incident can delete it.", { status: 403 });
    return new Response(null, { status: 204 });
  }

  const id = decodeURIComponent(workspace?.[1] ?? "");
  if (id !== caller) return new Response("You can only delete your own workspace.", { status: 403 });
  const team = await getAgentByName(env.TeamAgent, id);
  const ids = await team.incidentIds();
  for (const incidentId of ids) await deleteIncident(env, incidentId, id);
  await revokeDashboardShare(env, team);
  await destroy(team);
  return Response.json({ deletedIncidents: ids.length });
}

/** Stops and wipes one incident, and drops it from its workspace's index. */
async function deleteIncident(env: Env, id: string, workspace: string): Promise<boolean> {
  const stub = await getAgentByName(env.IncidentAgent, id);
  const { allowed, workspace: owner } = await stub.prepareForDeletion(workspace);
  if (!allowed) return false;
  if (owner) {
    const team = await getAgentByName(env.TeamAgent, owner);
    await team.forgetIncident(id);
  }
  await destroy(stub);
  return true;
}

/** destroy() aborts the agent's isolate, so the call itself ends in an error that means success. */
async function destroy(stub: { destroy(): Promise<void> }): Promise<void> {
  try {
    await stub.destroy();
  } catch {
    // Expected: the isolate is gone.
  }
}
