import { slackApi } from "./slack-api";
import { verifySlackSignature } from "./signatures";
import type { InboundAdapter, InboundEvent } from "./types";

const NEW_MESSAGE_SUBTYPES = new Set([undefined, "bot_message", "thread_broadcast", "reply_broadcast", "file_share", "me_message"]);
const DIRECTORY_TIMEOUT_MS = 1_000;
const DIRECTORY_TTL_MS = 15 * 60 * 1_000;
const DIRECTORY_LIMIT = 128;
const directory = new Map<string, { value: string; expires: number }>();

type SlackMessage = Extract<InboundEvent, { kind: "message" }>;

export function slackInbound(secret: string, token?: string): InboundAdapter {
  return {
    id: "slack",
    async receive(request) {
      const body = await request.text();
      const verified = await verifySlackSignature({
        body,
        timestamp: request.headers.get("x-slack-request-timestamp"),
        signature: request.headers.get("x-slack-signature"),
        secret,
      });
      if (!verified) return { response: new Response("Bad signature.", { status: 401 }), events: [] };
      const payload = parseObject(body);
      // Slack checks the URL once, when Event Subscriptions are turned on.
      if (payload?.type === "url_verification" && typeof payload.challenge === "string") {
        return { response: Response.json({ challenge: payload.challenge }), events: [] };
      }
      const response = new Response(null, { status: 200 });
      if (payload?.type !== "event_callback") return { response, events: [] };
      const events = slackEvents(payload);
      const [event] = events;
      return {
        response,
        events,
        ...(token && event && !event.self ? { prepare: () => prepareSlackEvent(event, payload, token) } : {}),
      };
    },
  };
}

/**
 * A mention can arrive as both `message` and `app_mention`, in either order. Slack gives those
 * callbacks different event ids but the same channel and message timestamp, even across retries.
 */
export function slackEvents(payload: Record<string, unknown>, botUser = authorizedBot(payload)): SlackMessage[] {
  const event = asObject(payload.event);
  if (!event || (event.type !== "message" && event.type !== "app_mention")) return [];
  const subtype = text(event.subtype);
  if (!NEW_MESSAGE_SUBTYPES.has(subtype)) return [];
  const channel = text(event.channel);
  const ts = text(event.ts);
  const message = text(event.text) || (subtype === "file_share" ? "Shared a file in Slack." : undefined);
  if (!channel || !ts || !message) return [];
  const user = text(event.user);
  const author = user ?? text(event.username);
  const app = text(payload.api_app_id);
  const at = new Date(Number(ts) * 1_000);
  const ownMention = botUser ? `<@${botUser}>` : undefined;
  const mentions = message.match(/<@[UW][A-Z0-9]+>/g);
  const mentioned = event.type === "app_mention" || Boolean(ownMention && message.includes(ownMention));
  const tag = ownMention ?? (mentioned && mentions?.length === 1 ? mentions[0] : undefined);
  return [
    {
      id: `${channel}:${ts}`,
      channel: "slack",
      source: "slack",
      route: `slack:${channel}`,
      at: Number.isFinite(at.getTime()) ? at.toISOString() : new Date().toISOString(),
      ...(author ? { author } : {}),
      self: Boolean((botUser && user === botUser) || (app && (event.app_id === app || asObject(event.bot_profile)?.app_id === app))),
      kind: "message",
      text: message,
      slack: {
        text: (tag ? message.replaceAll(tag, "") : message).trim(),
        mentioned,
        ts,
        threadTs: text(event.thread_ts) || ts,
        ...(user ? { userId: user } : {}),
      },
    },
  ];
}

function authorizedBot(payload: Record<string, unknown>): string | undefined {
  const authorizations = Array.isArray(payload.authorizations) ? payload.authorizations.flatMap((value) => {
    const authorization = asObject(value);
    return typeof authorization?.user_id === "string" ? [authorization] : [];
  }) : [];
  const bot = authorizations.find((authorization) => authorization?.is_bot === true);
  // Bot-only subscriptions normally carry is_bot=true. Keep older callbacks with the flag omitted.
  return text((bot ?? authorizations.find((authorization) => authorization?.is_bot === undefined))?.user_id);
}

/** Directory lookups run after acknowledgment and only for a routed message. */
async function prepareSlackEvent(event: SlackMessage, payload: Record<string, unknown>, token: string): Promise<SlackMessage[]> {
  const installation = `${text(payload.team_id) ?? ""}:${text(payload.api_app_id) ?? ""}`;
  const signal = AbortSignal.timeout(DIRECTORY_TIMEOUT_MS);
  const userId = event.slack?.userId;
  const authorized = authorizedBot(payload);
  const [botUser, author] = await Promise.all([
    authorized ?? directoryValue(`${installation}:bot`, async () => {
      const result = await slackApi<{ user_id?: string }>(token, "auth.test", {}, { signal });
      return result.user_id;
    }),
    userId ? directoryValue(`${installation}:user:${userId}`, async () => {
      const { user } = await slackApi<SlackUserInfo>(token, "users.info", { user: userId }, { read: true, signal });
      return user?.profile?.display_name?.trim() || user?.profile?.real_name?.trim() || user?.real_name?.trim() || user?.name?.trim();
    }) : undefined,
  ]);
  const [normalized] = botUser && !authorized ? slackEvents(payload, botUser) : [event];
  return [{ ...normalized, ...(author ? { author } : {}) }];
}

type SlackUserInfo = {
  user?: { profile?: { display_name?: string; real_name?: string }; real_name?: string; name?: string };
};

async function directoryValue(key: string, lookup: () => Promise<string | undefined>): Promise<string | undefined> {
  const cached = directory.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  try {
    const value = await lookup();
    if (value) {
      if (directory.size >= DIRECTORY_LIMIT) directory.delete(directory.keys().next().value!);
      directory.set(key, { value, expires: Date.now() + DIRECTORY_TTL_MS });
    }
    return value;
  } catch {
    // A missing or slow Slack profile should never stop the message from reaching the incident.
    return undefined;
  }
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
