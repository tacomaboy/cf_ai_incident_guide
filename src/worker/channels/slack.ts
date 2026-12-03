import { channelSettings, simulates } from "./config";
import { verifySlackSignature } from "./signatures";
import { simulatedSlack } from "./simulated";
import type { ChannelDefinition, InboundAdapter, InboundEvent } from "./types";

/**
 * Slack. Outbound is simulated until the real adapter lands with #15 (a channel per incident,
 * posts and the kickoff message). Inbound is the Events API at /webhooks/slack, live once
 * SLACK_SIGNING_SECRET and CHANNELS_WORKSPACE are set.
 */
export const slack: ChannelDefinition = {
  id: "slack",
  outbound: (env, _incident, services) => (simulates(env, "slack") ? simulatedSlack(services) : null),
  inbound: (env) => {
    const { SLACK_SIGNING_SECRET, CHANNELS_WORKSPACE } = channelSettings(env);
    return SLACK_SIGNING_SECRET && CHANNELS_WORKSPACE ? slackInbound(SLACK_SIGNING_SECRET) : null;
  },
};

export function slackInbound(secret: string, now: () => number = Date.now): InboundAdapter {
  return {
    id: "slack",
    async receive(request) {
      const body = await request.text();
      const verified = await verifySlackSignature({
        body,
        timestamp: request.headers.get("x-slack-request-timestamp"),
        signature: request.headers.get("x-slack-signature"),
        secret,
        now: now(),
      });
      if (!verified) return { response: new Response("Bad signature.", { status: 401 }), events: [] };
      const payload = parseObject(body);
      // Slack checks the URL once, when Event Subscriptions are turned on.
      if (payload?.type === "url_verification" && typeof payload.challenge === "string") {
        return { response: Response.json({ challenge: payload.challenge }), events: [] };
      }
      const events = payload?.type === "event_callback" ? slackEvents(payload) : [];
      return { response: new Response(null, { status: 200 }), events };
    },
  };
}

/** Message subtypes that are new messages; edits, deletions, joins and the like are skipped. */
const NEW_MESSAGE_SUBTYPES = new Set([undefined, "bot_message", "thread_broadcast", "file_share"]);

/**
 * The messages in one Events API callback. A message that mentions the Guide arrives twice (as
 * `message` and as `app_mention`, with different event ids), so the id is the message's own:
 * its channel and timestamp, which a retry keeps too.
 */
export function slackEvents(payload: Record<string, unknown>): InboundEvent[] {
  const event = asObject(payload.event);
  if (!event || (event.type !== "message" && event.type !== "app_mention")) return [];
  const subtype = typeof event.subtype === "string" ? event.subtype : undefined;
  if (!NEW_MESSAGE_SUBTYPES.has(subtype)) return [];
  const channel = text(event.channel);
  const ts = text(event.ts);
  const message = text(event.text);
  if (!channel || !ts || message === undefined) return [];
  // The installation's own bot user: its posts are the Guide's, and must not come back as news.
  const botUser = text(asObject(Array.isArray(payload.authorizations) ? payload.authorizations[0] : undefined)?.user_id);
  const user = text(event.user);
  const seconds = Number(ts);
  return [
    {
      id: `${channel}:${ts}`,
      channel: "slack",
      source: "slack",
      route: `slack:${channel}`,
      at: Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : new Date().toISOString(),
      ...(user ? { author: user } : text(event.username) ? { author: text(event.username)! } : {}),
      self: Boolean(botUser && user === botUser),
      kind: "message",
      text: message,
    },
  ];
}

function parseObject(body: string): Record<string, unknown> | undefined {
  try {
    return asObject(JSON.parse(body));
  } catch {
    return undefined;
  }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
