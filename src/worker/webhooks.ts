import { getAgentByName } from "agents";
import { channelSettings } from "./channels/config";
import { inboundFor } from "./channels/registry";
import type { InboundEvent } from "./channels/types";

/**
 * Inbound webhooks: POST /webhooks/<channel>, such as /webhooks/slack and /webhooks/jira (#14).
 *
 * The channel's adapter verifies the signature and the Worker answers at once, because Slack
 * retries a webhook that isn't answered within 3 seconds. The events are routed afterwards: the
 * connected workspace's TeamAgent says which incident each belongs to, and that incident's agent
 * drops repeats and the Guide's own posts, then applies the rest. See "Channels" in docs/DESIGN.md.
 */

const WEBHOOK_PATH = /^\/webhooks\/([a-z0-9-]+)\/?$/;
const MAX_BODY_BYTES = 256 * 1024;

export async function handleWebhook(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  pathname: string,
): Promise<Response | null> {
  if (!pathname.startsWith("/webhooks/")) return null;
  const channel = WEBHOOK_PATH.exec(pathname)?.[1];
  const adapter = channel ? inboundFor(env, channel) : null;
  if (!adapter) return new Response("That channel isn't connected.", { status: 404 });
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY_BYTES) {
    return new Response("Too large.", { status: 413 });
  }

  const { response, events, prepare } = await adapter.receive(request);
  // One line per webhook, so `wrangler tail` (or the dev server's output) shows Slack and Jira getting
  // through while they are being set up (docs/demo-setup.md). No content: messages stay out of the logs.
  const received = `webhook ${adapter.id}: HTTP ${response.status}, ${events.length} event${events.length === 1 ? "" : "s"}`;
  if (events.length === 0) {
    console.log(received);
  } else {
    ctx.waitUntil(
      routeInbound(env, events, prepare)
        .then((routed) => console.log(`${received}, ${routed} routed to an incident`))
        .catch((error) => console.error(`routing ${adapter.id} events failed`, error)),
    );
  }
  return response;
}

/** Hands each event to its incident's agent. Returns how many found an incident. */
export async function routeInbound(
  env: Env,
  events: InboundEvent[],
  prepare?: (events: InboundEvent[]) => Promise<InboundEvent[]>,
): Promise<number> {
  const workspace = channelSettings(env).CHANNELS_WORKSPACE;
  if (!workspace) return 0;
  const keys = [...new Set(events.flatMap((event) => (event.route ? [event.route] : [])))];
  if (keys.length === 0) return 0;
  const team = await getAgentByName(env.TeamAgent, workspace);
  const routes = await team.incidentsFor(keys);

  const byIncident = new Map<string, InboundEvent[]>();
  for (const event of events) {
    const incidentId = event.route ? routes[event.route] : undefined;
    if (!incidentId) continue;
    byIncident.set(incidentId, [...(byIncident.get(incidentId) ?? []), event]);
  }
  let routed = 0;
  for (const [incidentId, batch] of byIncident) {
    const agent = await getAgentByName(env.IncidentAgent, incidentId);
    await agent.receiveInbound(prepare ? await prepare(batch) : batch);
    routed += batch.length;
  }
  return routed;
}
