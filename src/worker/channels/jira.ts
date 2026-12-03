import { SEVERITIES, STATUSES, type Severity, type Status } from "../../shared/incident";
import { channelSettings, simulates } from "./config";
import { verifyJiraSignature } from "./signatures";
import { JIRA_PRIORITIES, simulatedJira } from "./simulated";
import type { ChannelDefinition, InboundAdapter, InboundEvent } from "./types";

/**
 * Jira. Outbound is simulated until the real adapter lands with #16 (a ticket per incident, kept
 * current). Inbound is Jira's webhooks at /webhooks/jira, live once JIRA_WEBHOOK_SECRET and
 * CHANNELS_WORKSPACE are set: status and priority changes, and comments.
 */
export const jira: ChannelDefinition = {
  id: "jira",
  outbound: (env, _incident, services) => (simulates(env, "jira") ? simulatedJira(services) : null),
  inbound: (env) => {
    const { JIRA_WEBHOOK_SECRET, JIRA_ACCOUNT_ID, CHANNELS_WORKSPACE } = channelSettings(env);
    return JIRA_WEBHOOK_SECRET && CHANNELS_WORKSPACE ? jiraInbound(JIRA_WEBHOOK_SECRET, JIRA_ACCOUNT_ID) : null;
  },
};

export function jiraInbound(secret: string, ownAccountId?: string): InboundAdapter {
  return {
    id: "jira",
    async receive(request) {
      const body = await request.text();
      // Jira signs the body with the webhook's secret: X-Hub-Signature: sha256=<hex>.
      if (!(await verifyJiraSignature({ body, signature: request.headers.get("x-hub-signature"), secret }))) {
        return { response: new Response("Bad signature.", { status: 401 }), events: [] };
      }
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        return { response: new Response("Not JSON.", { status: 400 }), events: [] };
      }
      // The same across Jira's retries, so a retried delivery is dropped as a duplicate.
      const delivery = request.headers.get("x-atlassian-webhook-identifier");
      const events = asObject(payload) ? jiraEvents(asObject(payload)!, delivery, ownAccountId) : [];
      return { response: new Response(null, { status: 200 }), events };
    },
  };
}

const SEVERITY_BY_PRIORITY = new Map(
  SEVERITIES.map((severity) => [JIRA_PRIORITIES[severity].toLowerCase(), severity] as const),
);

/**
 * The changes in one Jira webhook: a status or priority change on the incident's ticket (one
 * event each), or a new comment. Statuses match the Guide's by name (the demo site's workflow is
 * set up that way, #18); priorities map to severities as in JIRA_PRIORITIES.
 */
export function jiraEvents(payload: Record<string, unknown>, delivery: string | null, ownAccountId?: string): InboundEvent[] {
  const key = text(asObject(payload.issue)?.key);
  if (!key) return [];
  const timestamp = typeof payload.timestamp === "number" ? payload.timestamp : Date.now();
  const at = new Date(timestamp).toISOString();
  const base = { channel: "jira", source: "jira" as const, route: `jira:${key}`, at };
  const eventId = delivery ?? `${String(payload.webhookEvent)}:${key}:${timestamp}`;

  if (payload.webhookEvent === "comment_created") {
    const comment = asObject(payload.comment);
    const body = text(comment?.body);
    const author = asObject(comment?.author);
    if (!comment || body === undefined) return [];
    return [
      {
        ...base,
        id: `comment:${text(comment.id) ?? eventId}`,
        ...(text(author?.displayName) ? { author: text(author?.displayName)! } : {}),
        self: Boolean(ownAccountId && text(author?.accountId) === ownAccountId),
        kind: "message",
        text: body,
      },
    ];
  }

  if (payload.webhookEvent !== "jira:issue_updated") return [];
  const user = asObject(payload.user);
  const who = {
    ...(text(user?.displayName) ? { author: text(user?.displayName)! } : {}),
    self: Boolean(ownAccountId && text(user?.accountId) === ownAccountId),
  };
  const items = Array.isArray(asObject(payload.changelog)?.items) ? (asObject(payload.changelog)!.items as unknown[]) : [];
  const events: InboundEvent[] = [];
  for (const raw of items) {
    const item = asObject(raw);
    const field = text(item?.field)?.toLowerCase();
    const to = text(item?.toString)?.trim().toLowerCase();
    if (!to) continue;
    if (field === "status" && (STATUSES as readonly string[]).includes(to)) {
      events.push({ ...base, ...who, id: `${eventId}:status`, kind: "field", field: "status", value: to as Status });
    }
    const severity: Severity | undefined = field === "priority" ? SEVERITY_BY_PRIORITY.get(to) : undefined;
    if (severity) events.push({ ...base, ...who, id: `${eventId}:priority`, kind: "field", field: "severity", value: severity });
  }
  return events;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : undefined;
}
