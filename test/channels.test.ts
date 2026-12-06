import { env } from "cloudflare:workers";
import { createExecutionContext, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ActivityItem, ChannelHealth, Incident, IncidentSnapshot, PortalMembership } from "../src/shared/incident";
import type { IncidentAgent } from "../src/worker/agents/incident-agent";
import { registerChannel } from "../src/worker/channels/registry";
import { hmacSha256Hex } from "../src/worker/channels/signatures";
import type { ChannelDefinition, Delivery, IncidentEvent, InboundEvent } from "../src/worker/channels/types";
import worker from "../src/worker/index";
import { agent, chat, feed, newId, record, request, settled } from "./app";
import { fakeWorkersAI } from "./fake-ai";
import { TEST_CHANNEL_SECRETS as SECRETS } from "./secrets";

/**
 * The channel layer (#14): record changes reach every subscribed channel once and in order, a
 * channel that keeps failing is parked until Retry, and webhooks from Slack and Jira are taken
 * once, never echoed, and routed to their incident.
 *
 * "Pager" is a channel added the way any new one would be: an adapter given to the registry,
 * with no change to the agent or the Workflows. It serves only the incidents a test puts in
 * `pagerFor`, so the other tests' incidents don't see it.
 */

const pagerFor = new Set<string>();
const paged: { incident: string; event: IncidentEvent; delivery: Delivery }[] = [];
/** How many of the next deliveries to Pager fail. */
let failures = 0;

const pager: ChannelDefinition = {
  id: "pager",
  outbound: (_env, incident) =>
    pagerFor.has(incident.id)
      ? {
          id: "pager",
          label: "Pager",
          simulated: false,
          subscribes: ["opened", "severity_changed", "status_changed", "resolved"],
          provision: {
            label: "Page the on-call",
            run: async (opened) => ({ routes: [`pager:${opened.id}`], detail: "Paged the on-call" }),
          },
          async deliver(current, event, delivery) {
            if (failures > 0) {
              failures -= 1;
              throw new Error("Pager is down");
            }
            paged.push({ incident: current.id, event, delivery });
          },
        }
      : null,
};

let unregister = () => {};
beforeAll(() => {
  unregister = registerChannel(pager);
});
afterAll(() => unregister());
afterEach(() => {
  failures = 0;
  vi.restoreAllMocks();
});

/** An incident whose agent has started, with Pager on it. */
async function withPager(): Promise<string> {
  const id = newId();
  pagerFor.add(id);
  await record(id);
  return id;
}

const pagedFor = (id: string) => paged.filter((item) => item.incident === id);

/** A record change, made the way the agent's own code makes them. */
async function change(id: string, update: (incident: Incident) => Incident): Promise<void> {
  await runInDurableObject(await agent(id), (instance: IncidentAgent) => instance.setState(update(instance.state)));
}

/** What a booked retry does when it falls due: the waiting rows become due and delivery runs. */
async function retryFallsDue(id: string): Promise<void> {
  await runInDurableObject(await agent(id), async (instance: IncidentAgent) => {
    instance.sql`UPDATE outbox SET next_at = 0 WHERE parked = 0`;
    await instance.deliverOutbox();
  });
}

/**
 * Fires the agent's booked retry through its alarm, as the scheduler does when it falls due: the
 * booking and the waiting rows are made due this second, so the run still sees its own booking
 * listed, as it does in production.
 */
async function fireBookedRetry(id: string): Promise<void> {
  const stub = await agent(id);
  await runInDurableObject(stub, (instance: IncidentAgent) => {
    const due = Math.floor(Date.now() / 1000) * 1000;
    instance.sql`UPDATE cf_agents_jobs SET time = ${due} WHERE fn = 'deliverOutbox'`;
    instance.sql`UPDATE outbox SET next_at = ${due} WHERE parked = 0`;
  });
  expect(await runDurableObjectAlarm(stub)).toBe(true);
}

async function health(id: string, channel: string): Promise<ChannelHealth | undefined> {
  const response = await request(`/agents/incident-agent/${id}`);
  return ((await response.json()) as IncidentSnapshot).channels.find((health) => health.id === channel);
}

function retry(id: string, channel: string): Promise<Response> {
  return request(`/agents/incident-agent/${id}/channels`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ channel }),
  });
}

/** What the simulated channels posted to the feed, as "<channel>: <text>". */
async function simulatedPosts(id: string): Promise<string[]> {
  const items = await runInDurableObject(await agent(id), (instance) =>
    (instance as unknown as { activity: { latest(limit: number): ActivityItem[] } }).activity.latest(500),
  );
  return items.flatMap((item) => (item.type === "notice" && item.simulated ? [`${item.source}: ${item.text}`] : []));
}

describe("portal membership", () => {
  it("queues both destinations until linking, deduplicates reloads, and retries only the missing account", async () => {
    const id = newId();
    const email = "responder@example.invalid";
    const slack = vi.fn(async () => "joined" as const);
    const jira = vi.fn<() => Promise<"joined" | "account_not_found">>()
      .mockResolvedValueOnce("account_not_found").mockResolvedValue("joined");
    const unregister = [
      { id: "portal-slack", label: "Slack", ready: (incident: Incident) => Boolean(incident.links.slackChannelId), addParticipant: slack },
      { id: "portal-jira", label: "Jira", ready: (incident: Incident) => Boolean(incident.links.jiraKey), addParticipant: jira },
    ].map(({ id: channel, label, ready, addParticipant }) => registerChannel({
      id: channel,
      outbound: (_env, incident) => incident.id === id
        ? { id: channel, label, simulated: false, subscribes: [], canDeliver: ready, addParticipant, deliver: async () => {} }
        : null,
    }));
    const join = async (address = email, retry = false) => {
      const response = await request(`/agents/incident-agent/${id}/join`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: address, retry }),
      });
      expect(response.status).toBe(200);
      return (await response.json() as { channels: PortalMembership[] }).channels.map(({ status }) => status);
    };

    try {
      expect(await join()).toEqual(["pending", "pending"]);
      expect(await join(` ${email.toUpperCase()} `)).toEqual(["pending", "pending"]);
      expect(slack).not.toHaveBeenCalled();
      expect(jira).not.toHaveBeenCalled();

      await (await agent(id)).channelsLinked({ slackChannelId: "C1", jiraKey: "INC-1" });
      await vi.waitFor(async () => expect(await join()).toEqual(["joined", "account_not_found"]));
      expect(slack).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }), email);
      expect(jira).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }), email);
      await join(email, true);
      await vi.waitFor(async () => expect(await join()).toEqual(["joined", "joined"]));
      expect(slack).toHaveBeenCalledTimes(1);
      expect(jira).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(await record(id))).not.toContain(email);
      expect((await feed(id)).join("\n")).not.toContain(email);
    } finally {
      unregister.forEach((remove) => remove());
    }
  });

  it("keeps membership errors from blocking incident updates or another participant", async () => {
    const id = newId();
    const waiting = "pending@example.invalid";
    const subscriber = vi.fn(async () => {});
    const unregister = registerChannel({
      id: "portal-slack",
      outbound: (_env, incident) => incident.id === id ? {
        id: "portal-slack", label: "Slack", simulated: false, subscribes: ["severity_changed"],
        async addParticipant(_incident, email) {
          if (email === waiting) throw new Error("Slack request failed");
          return "joined";
        },
        deliver: subscriber,
      } : null,
    });
    const join = async (email: string) => {
      const response = await request(`/agents/incident-agent/${id}/join`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }),
      });
      expect(response.status).toBe(200);
      return (await response.json() as { channels: PortalMembership[] }).channels[0]?.status;
    };
    try {
      expect(await join(waiting)).toBe("pending");
      await change(id, (incident) => ({ ...incident, severity: "SEV2" }));
      await vi.waitFor(async () => expect(await join("other@example.invalid")).toBe("joined"));
      expect(subscriber).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id }), { type: "severity_changed", from: null, to: "SEV2" }, expect.any(Object),
      );
      expect(await join(waiting)).toBe("pending");
    } finally {
      unregister();
    }
  });
});

describe("delivery", () => {
  it("sends each change to every subscribed channel once and in order, through a failure and retry", async () => {
    const id = await withPager();
    failures = 1;

    await change(id, (incident) => ({ ...incident, severity: "SEV2" }));
    await change(id, (incident) => ({ ...incident, status: "identified" }));
    await change(id, (incident) => ({ ...incident, severity: "SEV1" }));

    // The first delivery failed, so the three wait in order and a retry is booked.
    await vi.waitFor(async () =>
      expect(await health(id, "pager")).toEqual({
        id: "pager",
        label: "Pager",
        simulated: false,
        waiting: 3,
        parked: false,
        lastError: "Pager is down",
      }),
    );
    expect(pagedFor(id)).toEqual([]);
    const booked = await runInDurableObject(await agent(id), (instance: IncidentAgent) =>
      instance.getSchedules().map((schedule) => schedule.callback),
    );
    expect(booked).toContain("deliverOutbox");

    await retryFallsDue(id);
    // A second run finds nothing left: nothing is sent twice.
    await retryFallsDue(id);

    expect(pagedFor(id).map((item) => item.event)).toEqual([
      { type: "severity_changed", from: null, to: "SEV2" },
      { type: "status_changed", from: "investigating", to: "identified" },
      { type: "severity_changed", from: "SEV2", to: "SEV1" },
    ]);
    const deliveries = pagedFor(id).map((item) => item.delivery);
    expect(deliveries.map((delivery) => delivery.attempt)).toEqual([2, 1, 1]);
    expect(deliveries.map((delivery) => delivery.id)).toEqual([...deliveries.map((delivery) => delivery.id)].sort((a, b) => a - b));
    expect(await health(id, "pager")).toMatchObject({ waiting: 0, parked: false });
    expect((await health(id, "pager"))?.lastError).toBeUndefined();

    // The simulated channels got the same changes, posted to the feed.
    expect(await simulatedPosts(id)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^slack: .*SEV2/), expect.stringMatching(/^jira: .*SEV1/)]),
    );
  });

  it("books the next retry when a retry the scheduler runs fails again", async () => {
    const id = await withPager();
    failures = 2;

    await change(id, (incident) => ({ ...incident, severity: "SEV2" }));
    await vi.waitFor(async () => expect((await health(id, "pager"))?.lastError).toBe("Pager is down"));

    // The booked retry fires and fails too: the next one must still be booked.
    await fireBookedRetry(id);
    expect(pagedFor(id)).toEqual([]);
    const next = await runInDurableObject(await agent(id), (instance: IncidentAgent) =>
      instance.getSchedules().filter((schedule) => schedule.callback === "deliverOutbox"),
    );
    expect(next.map((schedule) => schedule.time)).toEqual([expect.any(Number)]);
    expect(next[0]!.time).toBeGreaterThan(Date.now() / 1000);

    await fireBookedRetry(id);
    expect(pagedFor(id).map((item) => item.delivery.attempt)).toEqual([3]);
    expect(await health(id, "pager")).toMatchObject({ waiting: 0, parked: false });
  });

  it("parks a channel after five failures, shows it out of sync, and Retry sends what was waiting", async () => {
    const id = await withPager();
    failures = 5;

    await change(id, (incident) => ({ ...incident, severity: "SEV3" }));
    await vi.waitFor(async () => expect((await health(id, "pager"))?.lastError).toBe("Pager is down"));
    for (let attempt = 2; attempt <= 5; attempt += 1) await retryFallsDue(id);

    expect(await health(id, "pager")).toEqual({
      id: "pager",
      label: "Pager",
      simulated: false,
      waiting: 1,
      parked: true,
      lastError: "Pager is down",
    });
    // A parked channel waits for a person: a retry falling due doesn't send it.
    await retryFallsDue(id);
    expect(pagedFor(id)).toEqual([]);

    const retried = await retry(id, "pager");
    expect(retried.status).toBe(200);
    expect(((await retried.json()) as IncidentSnapshot).channels.find((health) => health.id === "pager")).toMatchObject({
      waiting: 0,
      parked: false,
    });
    expect(pagedFor(id)).toEqual([
      { incident: id, event: { type: "severity_changed", from: null, to: "SEV3" }, delivery: expect.objectContaining({ attempt: 1 }) },
    ]);

    expect((await retry(id, "pager")).status).toBe(409);
    expect((await retry(id, "carrier-pigeon")).status).toBe(400);
  });

  it("gives a channel added only through the registry its own opening step, routes and updates", async () => {
    fakeWorkersAI();
    const id = newId();
    pagerFor.add(id);
    const workspace = `ws-${crypto.randomUUID()}`;

    await chat(id, "Search is down", { workspace });

    const state = await settled(id);
    expect(state.opening.steps.map(({ name, status }) => `${name} ${status}`)).toEqual([
      "record done",
      "jira skipped",
      "slack skipped",
      "pager done",
      "link done",
      "signals skipped",
      "changes skipped",
      "similar done",
    ]);
    expect(state.opening.steps.find((step) => step.name === "changes")?.detail).toBe("Waiting for the affected service");
    expect(state.opening.steps.find((step) => step.name === "pager")).toMatchObject({
      label: "Page the on-call",
      detail: "Paged the on-call",
    });
    expect(state.opening.steps.find((step) => step.name === "link")?.detail).toBe("0 links in the record; 1 channel routed here");
    const team = await getAgentByName(env.TeamAgent, workspace);
    expect(await team.incidentsFor([`pager:${id}`])).toEqual({ [`pager:${id}`]: id });
    await vi.waitFor(() => expect(pagedFor(id).map((item) => item.event.type)).toContain("opened"));
  });
});

describe("events from the channels", () => {
  const message = (overrides: Partial<InboundEvent> = {}): InboundEvent =>
    ({
      id: "C0TEST:1764770000.000100",
      channel: "slack",
      source: "slack",
      at: new Date().toISOString(),
      author: "Sam",
      kind: "message",
      text: "Rolling back the deploy now",
      ...overrides,
    }) as InboundEvent;

  it("takes a message once, and drops a repeat and the Guide's own posts", async () => {
    const id = await withPager();
    const stub = await agent(id);

    expect(await stub.receiveInbound([message()])).toEqual({ applied: 1 });
    expect(await stub.receiveInbound([message()])).toEqual({ applied: 0 });
    expect(await stub.receiveInbound([message({ id: "C0TEST:1764770000.000200", text: "Posted by the Guide", self: true })])).toEqual({
      applied: 0,
    });
    expect(
      await stub.receiveInbound([
        { id: "d1:status", channel: "jira", source: "jira", at: new Date().toISOString(), self: true, kind: "field", field: "status", value: "monitoring" },
      ]),
    ).toEqual({ applied: 0 });

    expect((await feed(id)).filter((line) => line.startsWith("slack"))).toEqual(["slack Sam: Rolling back the deploy now"]);
    expect((await record(id)).status).toBe("investigating");
  });

  it("applies a newer status change from Jira, notes it, passes it on, and doesn't send it back", async () => {
    const id = await withPager();
    const stub = await agent(id);
    const at = new Date().toISOString();

    const field = { channel: "jira", source: "jira", author: "Priya", kind: "field", field: "status" } as const;
    expect(await stub.receiveInbound([{ ...field, id: "d1:status", at, value: "identified" }])).toEqual({ applied: 1 });

    const state = await record(id);
    expect(state.status).toBe("identified");
    expect(state.timeline).toContainEqual({
      at,
      kind: "status",
      source: "jira",
      author: "Priya",
      text: "Status changed from investigating to identified in Jira by Priya.",
    });
    await vi.waitFor(() =>
      expect(pagedFor(id).map((item) => item.event)).toEqual([{ type: "status_changed", from: "investigating", to: "identified" }]),
    );
    const posts = await simulatedPosts(id);
    expect(posts).toContain("slack: Status: Investigating → **Identified**.");
    expect(posts.some((post) => post.startsWith("jira:"))).toBe(false);

    // A change made before the record's last one doesn't undo it.
    const earlier = new Date(Date.parse(at) - 60_000).toISOString();
    expect(await stub.receiveInbound([{ ...field, id: "d0:status", at: earlier, value: "monitoring" }])).toEqual({ applied: 0 });
    expect((await record(id)).status).toBe("identified");
  });

  it("keeps a change undone in Jira undone when the webhooks arrive out of order", async () => {
    const id = await withPager();
    await change(id, (incident) => ({ ...incident, severity: "SEV2" }));
    const stub = await agent(id);
    const jira = { channel: "jira", source: "jira", author: "Priya", kind: "field" } as const;
    const t1 = new Date(Date.now() - 60_000).toISOString();
    const t2 = new Date().toISOString();

    // In Jira: moved to identified and SEV1 at t1, and back to investigating and SEV2 at t2. The
    // undo arrives first and matches the record; the change it undid arrives after it.
    expect(
      await stub.receiveInbound([
        { ...jira, id: "d2:status", at: t2, field: "status", value: "investigating" },
        { ...jira, id: "d2:priority", at: t2, field: "severity", value: "SEV2" },
      ]),
    ).toEqual({ applied: 0 });
    expect(
      await stub.receiveInbound([
        { ...jira, id: "d1:status", at: t1, field: "status", value: "identified" },
        { ...jira, id: "d1:priority", at: t1, field: "severity", value: "SEV1" },
      ]),
    ).toEqual({ applied: 0 });

    const state = await record(id);
    expect(state.status).toBe("investigating");
    expect(state.severity).toBe("SEV2");
    expect(state.timeline.filter((entry) => entry.source === "jira")).toEqual([]);
  });
});

describe("webhooks", () => {
  /** A webhook request to the Worker, waiting for the routing it does after answering. */
  async function webhook(channel: string, body: string, headers: Record<string, string>): Promise<Response> {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(`https://guide.test/webhooks/${channel}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
  }

  async function routedIncident(key: string): Promise<string> {
    const id = await withPager();
    const team = await getAgentByName(env.TeamAgent, SECRETS.CHANNELS_WORKSPACE);
    await team.addRoutes(id, [key]);
    return id;
  }

  it("takes a signed Jira comment once, routed by its issue key, and refuses a bad signature", async () => {
    const key = `INC-${Math.floor(Math.random() * 1e6)}`;
    const id = await routedIncident(`jira:${key}`);
    const timestamp = Date.now();
    const commentText = "Customer reports are dropping off";
    const body = JSON.stringify({
      webhookEvent: "comment_created",
      timestamp,
      issue: { key },
      comment: { id: "10001", body: commentText, author: { displayName: "Priya", accountId: "priya-1" } },
    });
    const signed = { "x-hub-signature": `sha256=${await hmacSha256Hex(SECRETS.JIRA_WEBHOOK_SECRET, body)}`, "x-atlassian-webhook-identifier": "wh-1" };

    expect((await webhook("jira", body, { ...signed, "x-hub-signature": `sha256=${"0".repeat(64)}` })).status).toBe(401);
    expect((await webhook("jira", body, signed)).status).toBe(200);
    // Jira retrying the same delivery.
    expect((await webhook("jira", body, signed)).status).toBe(200);

    expect((await feed(id)).filter((line) => line.startsWith("jira"))).toEqual([`jira Priya: ${commentText}`]);
    expect((await record(id)).timeline.filter((entry) => entry.source === "jira")).toEqual([
      { at: new Date(timestamp).toISOString(), kind: "comment", source: "jira", author: "Priya", text: commentText },
    ]);
    await vi.waitFor(async () => {
      const posts = (await simulatedPosts(id)).filter((post) => post.includes(commentText));
      expect(posts).toEqual([expect.stringMatching(/^slack:/)]);
    });
  });

  it("syncs signed Jira assignee changes once, preserves the confirmed commander, and drops older changes", async () => {
    const key = `INC-${Math.floor(Math.random() * 1e6)}`;
    const id = await routedIncident(`jira:${key}`);
    await change(id, (incident) => ({ ...incident, roles: { ...incident.roles, commander: "Sam" } }));
    const now = Date.now();
    const sendAssigneeChange = async (delivery: string, timestamp: number, to: string | null, toString: string | null) => {
      const body = JSON.stringify({
        webhookEvent: "jira:issue_updated",
        timestamp,
        issue: { key },
        user: { displayName: "Priya", accountId: "priya-1" },
        changelog: { items: [{ field: "assignee", to, toString }] },
      });
      const signature = await hmacSha256Hex(SECRETS.JIRA_WEBHOOK_SECRET, body);
      expect((await webhook("jira", body, { "x-hub-signature": `sha256=${signature}`, "x-atlassian-webhook-identifier": delivery })).status).toBe(200);
    };

    await sendAssigneeChange("assignee-set", now - 2_000, "taylor-1", "Taylor");
    await sendAssigneeChange("assignee-set", now - 2_000, "taylor-1", "Taylor");
    await sendAssigneeChange("assignee-older", now - 3_000, "alex-1", "Alex");
    const assigned = await record(id);
    expect(assigned.jiraAssignee).toEqual({ accountId: "taylor-1", name: "Taylor" });
    expect(assigned.roles.commander).toBe("Sam");
    expect(assigned.timeline.filter((entry) => entry.source === "jira")).toEqual([
      expect.objectContaining({ at: new Date(now - 2_000).toISOString(), author: "Priya", text: expect.stringContaining("Taylor") }),
    ]);

    await sendAssigneeChange("assignee-clear", now - 1_000, null, null);
    // The latest webhook reports the same value, so it updates ordering without a new entry.
    await sendAssigneeChange("assignee-stays-clear", now, null, null);
    await sendAssigneeChange("assignee-delayed", now - 500, "alex-1", "Alex");
    const cleared = await record(id);
    expect(cleared.jiraAssignee).toBeNull();
    expect(cleared.roles.commander).toBe("Sam");
    expect(cleared.timeline.filter((entry) => entry.source === "jira").slice(1)).toEqual([
      expect.objectContaining({ at: new Date(now - 1_000).toISOString(), author: "Priya", text: expect.stringContaining("cleared") }),
    ]);
    await vi.waitFor(async () => {
      const posts = (await simulatedPosts(id)).filter((post) => /assignee/i.test(post));
      expect(posts).toEqual([expect.stringMatching(/^slack: .*Taylor/), expect.stringMatching(/^slack: .*cleared/i)]);
    });
  });

  it("drops the Guide's own Jira changes", async () => {
    const key = `INC-${Math.floor(Math.random() * 1e6)}`;
    const id = await routedIncident(`jira:${key}`);
    const body = JSON.stringify({
      webhookEvent: "jira:issue_updated",
      timestamp: Date.now(),
      issue: { key },
      user: { displayName: "Incident Guide", accountId: SECRETS.JIRA_ACCOUNT_ID },
      changelog: { items: [{ field: "status", toString: "Monitoring" }] },
    });
    const signed = { "x-hub-signature": `sha256=${await hmacSha256Hex(SECRETS.JIRA_WEBHOOK_SECRET, body)}`, "x-atlassian-webhook-identifier": "wh-2" };

    expect((await webhook("jira", body, signed)).status).toBe(200);
    const comment = JSON.stringify({
      webhookEvent: "comment_created",
      timestamp: Date.now(),
      issue: { key },
      comment: { id: "10002", body: "Posted by the Guide", author: { displayName: "Incident Guide", accountId: SECRETS.JIRA_ACCOUNT_ID } },
    });
    expect((await webhook("jira", comment, {
      "x-hub-signature": `sha256=${await hmacSha256Hex(SECRETS.JIRA_WEBHOOK_SECRET, comment)}`,
      "x-atlassian-webhook-identifier": "wh-3",
    })).status).toBe(200);
    const state = await record(id);
    expect(state.status).toBe("investigating");
    expect(state.timeline.filter((entry) => entry.source === "jira")).toEqual([]);
    expect((await feed(id)).filter((line) => line.startsWith("jira"))).toEqual([]);
    expect((await simulatedPosts(id)).filter((post) => post.includes("Posted by the Guide"))).toEqual([]);
  });

  it("answers Slack's URL check, takes a message once, and drops the bot's own", async () => {
    const channel = `C${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const id = await routedIncident(`slack:${channel}`);
    const slack = async (payload: unknown) => {
      const body = JSON.stringify(payload);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = `v0=${await hmacSha256Hex(SECRETS.SLACK_SIGNING_SECRET, `v0:${timestamp}:${body}`)}`;
      return webhook("slack", body, { "x-slack-request-timestamp": timestamp, "x-slack-signature": signature });
    };
    const callback = (event: Record<string, unknown>) => ({ type: "event_callback", authorizations: [{ user_id: "UGUIDE" }], event });

    const check = await slack({ type: "url_verification", challenge: "challenge-123" });
    expect(await check.json()).toEqual({ challenge: "challenge-123" });

    const text = { channel, user: "U123", text: "<@UGUIDE> is checkout back?", ts: "1764770000.000100" };
    expect((await slack(callback({ type: "message", ...text }))).status).toBe(200);
    // The same message again, as the mention Slack also sends for it.
    expect((await slack(callback({ type: "app_mention", ...text }))).status).toBe(200);
    expect((await slack(callback({ type: "message", channel, user: "UGUIDE", text: "Status: investigating", ts: "1764770001.000100" }))).status).toBe(200);

    expect((await feed(id)).filter((line) => line.startsWith("slack"))).toEqual(["slack U123: <@UGUIDE> is checkout back?"]);

    const unsigned = await webhook("slack", JSON.stringify(callback({ type: "message", ...text })), {});
    expect(unsigned.status).toBe(401);
  });

  it("is a 404 for a channel that doesn't exist", async () => {
    expect((await webhook("carrier-pigeon", "{}", {})).status).toBe(404);
  });
});
