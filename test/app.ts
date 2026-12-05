import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { vi } from "vitest";
import type { ActivityItem, Incident, IncidentSnapshot, SuspectedChange } from "../src/shared/incident";

/**
 * The web app's requests, made to the Worker the way the browser makes them. Each test uses its
 * own incident id and client address: storage is shared by the tests in a file, and the rate
 * limits count per address.
 */

const ORIGIN = "https://guide.test";

export const WORKSPACE = "test-workspace-0001";

export function newId(): string {
  return `test-${crypto.randomUUID()}`;
}

/** A client address of its own, so one test's requests don't count against another's limits. */
export function newClient(): string {
  const n = () => Math.floor(Math.random() * 254) + 1;
  return `10.${n()}.${n()}.${n()}`;
}

export function request(path: string, init: RequestInit & { client?: string } = {}): Promise<Response> {
  const { client, headers, ...rest } = init;
  return exports.default.fetch(`${ORIGIN}${path}`, {
    ...rest,
    headers: { "cf-connecting-ip": client ?? newClient(), ...(headers as Record<string, string> | undefined) },
  });
}

export type ChatOptions = { author?: string; client?: string; workspace?: string };

/** Sends one chat message and reads the reply stream to the end, as the page does. */
export async function chat(id: string, text: string, options: ChatOptions & { messageId?: string } = {}) {
  return postChat(
    id,
    JSON.stringify({
      message: { id: options.messageId ?? crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] },
      timeZone: "UTC",
      workspace: options.workspace ?? WORKSPACE,
      ...(options.author ? { author: options.author } : {}),
    }),
    options.client,
  );
}

/** POST /chat with any body; reads the reply to the end and waits for the agent to save it. */
export async function postChat(id: string, body: string, client?: string) {
  const response = await request(`/agents/incident-agent/${id}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    ...(client ? { client } : {}),
  });
  const text = await response.text();
  if (response.ok) await idle(id);
  return { status: response.status, body: text };
}

/** The incident's activity feed, oldest first, each item as one line of text. */
export async function feed(id: string): Promise<string[]> {
  const stub = await agent(id);
  const items = await runInDurableObject(stub, (instance) =>
    (instance as unknown as { activity: { latest(limit: number): ActivityItem[] } }).activity.latest(500),
  );
  return items.map((item) =>
    item.type === "notice"
      ? `${item.tone === "warning" ? "warning" : "notice"}: ${item.text}`
      : `${item.source}${item.author ? ` ${item.author}` : ""}: ${item.message.parts
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join(" ")}`,
  );
}

/** The incident record. */
export async function record(id: string): Promise<Incident> {
  const response = await request(`/agents/incident-agent/${id}`);
  if (!response.ok) throw new Error(`GET the record: ${response.status} ${await response.text()}`);
  return ((await response.json()) as IncidentSnapshot).state;
}

/** Confirm or Reject on a proposed role, from the page posting as `author`. */
export function settleRole(id: string, role: string, decision: string, author?: string) {
  return request(`/agents/incident-agent/${id}/roles`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ role, decision, ...(author ? { author } : {}) }),
  });
}

/** Waits for the opening Workflow (and any postmortem) to settle. */
export async function settled(id: string): Promise<Incident> {
  return vi.waitFor(
    async () => {
      const state = await record(id);
      if (state.opening.status === "running" || state.postmortem.status === "running") throw new Error("still running");
      return state;
    },
    { timeout: 10_000, interval: 50 },
  );
}

/**
 * Two changes worth a look, as a scan of the simulated GitHub history records them (#17): PR #48
 * deployed 2 minutes before the start, and commit 3f9a2c1 50 minutes before it.
 */
export function sampleSuspects(startedAt: string): SuspectedChange[] {
  const at = (minutes: number) => new Date(Date.parse(startedAt) + minutes * 60_000).toISOString();
  const fixture = "https://github.com/tacomaboy/cf_ai_incident_guide/blob/main/src/worker/changes/fixture.ts";
  const common = { source: "github", where: "acme/checkout", status: "suspected", simulated: true } as const;
  return [
    {
      ...common,
      kind: "deploy",
      ref: "PR #48",
      title: "checkout: lower payment provider timeout to 2s",
      url: `${fixture}#pr-48`,
      at: at(-2),
      score: 0.98,
      reason: "Lowers the payment provider timeout below its usual latency.",
    },
    {
      ...common,
      kind: "commit",
      ref: "commit 3f9a2c1",
      title: "Add cart item count to /health",
      url: `${fixture}#commit-3f9a2c1`,
      at: at(-50),
      score: 0.48,
      reason: "Only touches the health endpoint.",
    },
  ];
}

/** The incident's agent, for reaching inside it with runInDurableObject. */
export function agent(id: string) {
  return getAgentByName(env.IncidentAgent, id);
}

/**
 * Waits until the agent has saved the Guide's reply: the page's copy of the stream can end a
 * moment before the agent's own copy, which holds the next message back until then.
 */
async function idle(id: string): Promise<void> {
  const stub = await agent(id);
  await vi.waitFor(
    async () => {
      const busy = await runInDurableObject(stub, (instance) => (instance as unknown as { replying: boolean }).replying);
      if (busy) throw new Error("still replying");
    },
    { timeout: 5_000, interval: 20 },
  );
}
