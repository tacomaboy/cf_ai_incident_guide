import { SEVERITIES, STATUSES, type JiraAssignee, type Severity, type Status } from "../../shared/incident";
import { displayName } from "../../shared/roles";
import { channelSettings, simulates } from "./config";
import { jiraOutbound } from "./jira-outbound";
import { verifyJiraSignature } from "./signatures";
import { JIRA_PRIORITIES, simulatedJira } from "./simulated";
import type { ChannelDefinition, InboundAdapter, InboundEvent } from "./types";

/**
 * Jira Cloud, with an INC ticket and signed webhooks for the configured workspace.
 */
export const jira: ChannelDefinition = {
  id: "jira",
  outbound: (env, incident, services) => {
    const { CHANNELS_WORKSPACE, JIRA_BASE_URL, JIRA_PROJECT_KEY, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_ACCOUNT_ID } = channelSettings(env);
    const previouslySimulated = !incident.links.jiraKey && incident.opening.steps.some((step) => step.name === "jira" && step.status === "skipped");
    if (
      CHANNELS_WORKSPACE && incident.workspace === CHANNELS_WORKSPACE && !previouslySimulated &&
      JIRA_BASE_URL && JIRA_PROJECT_KEY && JIRA_EMAIL && JIRA_API_TOKEN && JIRA_ACCOUNT_ID
    ) {
      return jiraOutbound({ baseUrl: JIRA_BASE_URL, projectKey: JIRA_PROJECT_KEY, email: JIRA_EMAIL, token: JIRA_API_TOKEN }, services);
    }
    return simulates(env, "jira") ? simulatedJira(services) : null;
  },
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
      const parsed = asObject(payload);
      const events = parsed ? jiraEvents(parsed, delivery, ownAccountId) : [];
      return { response: new Response(null, { status: 200 }), events };
    },
  };
}

const SEVERITY_BY_PRIORITY = new Map(
  SEVERITIES.map((severity) => [JIRA_PRIORITIES[severity].toLowerCase(), severity] as const),
);

/**
 * The changes in one Jira webhook: status, priority, assignee or a new comment. Statuses
 * match the Guide's by name. Priorities map to the severities configured in the demo site.
 */
export function jiraEvents(payload: Record<string, unknown>, delivery: string | null, ownAccountId?: string): InboundEvent[] {
  const issue = asObject(payload.issue);
  const key = text(issue?.key);
  if (!key) return [];
  const candidate = new Date(typeof payload.timestamp === "number" ? payload.timestamp : Date.now());
  const timestamp = Number.isFinite(candidate.getTime()) ? candidate.getTime() : Date.now();
  const at = new Date(timestamp).toISOString();
  const base = { channel: "jira", source: "jira" as const, route: `jira:${key}`, at };
  const eventId = delivery ?? `${String(payload.webhookEvent)}:${key}:${timestamp}`;

  if (payload.webhookEvent === "comment_created") {
    const comment = asObject(payload.comment);
    const body = jiraComment(comment?.body);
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
    if (!item) continue;
    const field = text(item.fieldId ?? item.field)?.toLowerCase();
    if (field === "assignee") {
      const assignee = changedAssignee(item, asObject(asObject(issue?.fields)?.assignee));
      if (assignee !== undefined) events.push({ ...base, ...who, id: `${eventId}:assignee`, kind: "field", field: "assignee", value: assignee });
    }
    const to = text(item.toString)?.trim().toLowerCase();
    if (!to) continue;
    if (field === "status" && (STATUSES as readonly string[]).includes(to)) {
      events.push({ ...base, ...who, id: `${eventId}:status`, kind: "field", field: "status", value: to as Status });
    }
    const severity: Severity | undefined = field === "priority" ? SEVERITY_BY_PRIORITY.get(to) : undefined;
    if (severity) events.push({ ...base, ...who, id: `${eventId}:priority`, kind: "field", field: "severity", value: severity });
  }
  return events;
}

function changedAssignee(item: Record<string, unknown>, assignee?: Record<string, unknown>): JiraAssignee | null | undefined {
  if (item.to === null || item.to === "") return null;
  const accountId = text(item.to) ?? text(assignee?.accountId);
  if (!accountId) return undefined;
  const name = displayName(item.toString) ?? displayName(assignee?.displayName) ?? accountId;
  return { accountId, name };
}

/** Jira may send plain text or Atlassian Document Format for a comment body. */
function jiraComment(body: unknown): string | undefined {
  if (typeof body === "string") return body;
  const doc = asObject(body);
  return doc?.type === "doc" ? adfText(doc).trim() : undefined;
}

const ADF_BLOCKS = new Set(["paragraph", "heading", "listItem", "blockquote", "codeBlock", "tableRow"]);

function adfText(value: unknown): string {
  const node = asObject(value);
  if (!node) return "";
  const type = text(node.type) ?? "";
  const attrs = asObject(node.attrs);
  if (type === "hardBreak") return "\n";
  if (type === "text") return text(node.text) ?? "";
  if (type === "mention" || type === "emoji") return text(attrs?.text) ?? text(attrs?.shortName) ?? "";
  if (type === "inlineCard") return text(attrs?.url) ?? "";
  const content = Array.isArray(node.content) ? node.content.map(adfText).join("") : "";
  return ADF_BLOCKS.has(type) ? `${content}\n` : content;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : undefined;
}
