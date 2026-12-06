import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Severity } from "../src/shared/incident";
import type { IncidentAgent } from "../src/worker/agents/incident-agent";
import type { InboundEvent } from "../src/worker/channels/types";
import { agent, feed, newId, record, request, sampleSuspects, settled, settleSuspect } from "./app";
import { fakeWorkersAI } from "./fake-ai";
import { TEST_CHANNEL_SECRETS } from "./secrets";

afterEach(() => vi.restoreAllMocks());

async function setup(severity: Severity | null = null) {
  const id = newId();
  const stub = await agent(id);
  await runInDurableObject(stub, (instance) => {
    instance.setState({
      ...instance.state,
      workspace: TEST_CHANNEL_SECRETS.CHANNELS_WORKSPACE,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      severity,
      links: { slackChannelId: "CINCIDENT" },
    });
  });
  return { id, stub };
}

async function finishSlackBatch(stub: DurableObjectStub<IncidentAgent>) {
  await runInDurableObject(stub, async (instance) => {
    instance.sql`UPDATE slack_inbox SET received_at = ${Date.now() - 15_001}`;
    await instance.processSlackBatch();
  });
}

function slack(index: number, text: string, mentioned = false): Extract<InboundEvent, { kind: "message" }> {
  const threadTs = `1764770000.${String(index).padStart(6, "0")}`;
  return {
    kind: "message", id: `CINCIDENT:${threadTs}`, channel: "slack", source: "slack", at: new Date().toISOString(), author: "Sam",
    text: mentioned ? `<@UGUIDE> ${text}` : text,
    slack: { text, mentioned, threadTs },
  };
}

async function readThrough(reader: ReadableStreamDefaultReader<string>, expected: string) {
  let text = "";
  while (!text.includes(expected)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`The event stream closed before sending ${expected}`);
    text += value;
  }
}

describe("Slack listening", () => {
  it("mirrors a message to an open event stream before extracting it after the quiet period", async () => {
    const ai = fakeWorkersAI([{ text: JSON.stringify({
      changes: [{ message: 0, operation: { type: "timeline", kind: "action", text: "Rolled back checkout", at: null } }],
      replies: [{ message: 0, text: "An unsolicited reply" }],
    }) }]);
    const { id, stub } = await setup();
    const response = await request(`/agents/incident-agent/${id}/events`);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      await readThrough(reader, "event: record");
      const message = slack(1, "Rolled back checkout");
      expect(await stub.receiveInbound([message, message])).toEqual({ applied: 1 });
      await readThrough(reader, "Rolled back checkout");

      await runInDurableObject(stub, async (instance) => {
        expect(instance.getSchedules().map((schedule) => schedule.callback)).toContain("processSlackBatch");
        await instance.processSlackBatch();
        expect(ai.chats).toHaveLength(0);
        instance.sql`UPDATE slack_inbox SET received_at = ${Date.now() - 15_001}`;
        const due = Math.floor(Date.now() / 1000) * 1000;
        instance.sql`UPDATE cf_agents_jobs SET time = ${due} WHERE fn = 'processSlackBatch'`;
      });
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(ai.chats).toHaveLength(1);
      expect((await record(id)).timeline).toContainEqual(expect.objectContaining({ source: "slack", author: "Sam", text: "Rolled back checkout" }));
      expect(await feed(id)).not.toContain("guide: An unsolicited reply");
    } finally {
      await reader.cancel();
    }
  });

  it("extracts ten messages together and answers only the mention", async () => {
    const ai = fakeWorkersAI([{ text: JSON.stringify({
      changes: [{ message: 0, operation: { type: "status", status: "monitoring", at: null } }],
      replies: [{ message: 9, text: "Checkout is in monitoring." }],
    }) }]);
    const { id, stub } = await setup();
    await stub.receiveInbound([
      slack(0, "Rollback is in and we are monitoring"),
      ...Array.from({ length: 8 }, (_, index) => slack(index + 1, "Watching checkout")),
      slack(9, "What's our status?", true),
    ]);
    await runInDurableObject(stub, (instance) => instance.processSlackBatch());
    expect(ai.chats).toHaveLength(1);
    expect((await record(id)).status).toBe("monitoring");
    expect(await feed(id)).toContain("guide: Checkout is in monitoring.");
  });

  it("keeps newer Jira status and severity reports that matched the record over older Slack messages", async () => {
    const ai = fakeWorkersAI([{ text: JSON.stringify({
      changes: [
        { message: 0, operation: { type: "status", status: "monitoring", at: null } },
        { message: 0, operation: { type: "severity", severity: "SEV1" } },
      ],
      replies: [],
    }) }]);
    const { id, stub } = await setup("SEV2");
    const now = Date.now();
    const older = new Date(now - 30_000).toISOString();
    const newer = new Date(now - 5_000).toISOString();
    const jira = { kind: "field", channel: "jira", source: "jira", at: newer } as const;
    await stub.receiveInbound([{ ...slack(1, "The rollback is in and we're monitoring checkout. This is SEV1."), at: older }]);
    expect(await stub.receiveInbound([
      { ...jira, id: "newer:status", field: "status", value: "investigating" },
      { ...jira, id: "newer:severity", field: "severity", value: "SEV2" },
    ])).toEqual({ applied: 0 });

    await finishSlackBatch(stub);
    expect(ai.chats).toHaveLength(1);
    expect(await record(id)).toMatchObject({ status: "investigating", severity: "SEV2", timeline: [] });
  });

  it("keeps newer Slack status and severity reports that matched the record over delayed Jira events", async () => {
    const ai = fakeWorkersAI([{ text: JSON.stringify({
      changes: [
        { message: 0, operation: { type: "status", status: "investigating", at: null } },
        { message: 0, operation: { type: "severity", severity: "SEV2" } },
      ],
      replies: [],
    }) }]);
    const { id, stub } = await setup("SEV2");
    const now = Date.now();
    const older = new Date(now - 30_000).toISOString();
    const newer = new Date(now - 5_000).toISOString();
    const jira = { kind: "field", channel: "jira", source: "jira", at: older } as const;
    await stub.receiveInbound([{ ...slack(1, "We're back to investigating checkout. This is SEV2."), at: newer }]);
    await finishSlackBatch(stub);
    expect(ai.chats).toHaveLength(1);

    expect(await stub.receiveInbound([
      { ...jira, id: "older:status", field: "status", value: "monitoring" },
      { ...jira, id: "older:severity", field: "severity", value: "SEV1" },
    ])).toEqual({ applied: 0 });
    expect(await record(id)).toMatchObject({ status: "investigating", severity: "SEV2", timeline: [] });
  });

  it("moves the status and adds action items only when a message states them (#53)", async () => {
    fakeWorkersAI([{ text: JSON.stringify({
      changes: [
        { message: 0, operation: { type: "status", status: "identified", at: null } },
        { message: 1, operation: { type: "status", status: "monitoring", at: null } },
        { message: 1, operation: { type: "action_item", text: "Roll back PR #48", owner: null } },
      ],
      replies: [],
    }) }]);
    const { id, stub } = await setup();
    const now = Date.now();
    const at = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString();
    await stub.receiveInbound([
      { ...slack(1, "PR #48 lines up with when it started"), at: at(20) },
      { ...slack(2, "Confirm PR #48 as the cause, the timeout change broke payments"), at: at(10) },
    ]);
    await finishSlackBatch(stub);
    expect(await record(id)).toMatchObject({ status: "investigating", actionItems: [], timeline: [] });

    // A status the message didn't state isn't the latest report, so it can't shadow an earlier Jira change.
    expect(await stub.receiveInbound([
      { kind: "field", channel: "jira", source: "jira", at: at(15), id: "jira:status", field: "status", value: "identified" },
    ])).toEqual({ applied: 1 });
    expect((await record(id)).status).toBe("identified");

    fakeWorkersAI([{ text: JSON.stringify({
      changes: [
        { message: 0, operation: { type: "status", status: "monitoring", at: null } },
        { message: 1, operation: { type: "action_item", text: "Raise the payment provider timeout back to 10s", owner: "Sam" } },
      ],
      replies: [],
    }) }]);
    await stub.receiveInbound([
      slack(3, "Rolled back PR #48, errors stopped"),
      slack(4, "Action item: raise the payment provider timeout back to 10s, Sam owns it"),
    ]);
    await finishSlackBatch(stub);
    const state = await record(id);
    expect(state.status).toBe("monitoring");
    expect(state.mitigatedAt).toBeDefined();
    expect(state.actionItems).toEqual([
      expect.objectContaining({ text: "Raise the payment provider timeout back to 10s", owner: "Sam" }),
    ]);
  });

  describe("changes worth a look (#17)", () => {
    async function withSuspects() {
      const { id, stub } = await setup();
      await runInDurableObject(stub, (instance) => {
        instance.setState({ ...instance.state, suspectedChanges: sampleSuspects(instance.state.startedAt) });
      });
      return { id, stub };
    }

    it("confirms a change on the command at once, without extraction", async () => {
      const ai = fakeWorkersAI();
      const { id, stub } = await withSuspects();
      await stub.receiveInbound([slack(1, "confirm PR #48", true)]);
      // Due straight away, like resolve: processing doesn't wait for the quiet period.
      await runInDurableObject(stub, (instance) => instance.processSlackBatch());

      expect(ai.chats).toHaveLength(0);
      const [pr48, health] = (await record(id)).suspectedChanges;
      expect(pr48).toMatchObject({ ref: "PR #48", status: "confirmed", decidedBy: "Sam" });
      expect(health).toMatchObject({ status: "suspected" });
      expect(await feed(id)).toContain("notice: Sam confirmed PR #48 as a cause.");
      // The other channels hear about it from the outbox (simulated Jira here).
      await vi.waitFor(async () => {
        expect((await feed(id)).some((line) => line.includes("lower payment provider timeout") && /confirmed/i.test(line))).toBe(true);
      });

      // Saying it again changes nothing, and the thread hears so.
      await stub.receiveInbound([slack(2, "Confirm pr 48 as the cause.", true)]);
      await runInDurableObject(stub, (instance) => instance.processSlackBatch());
      expect(await feed(id)).toContain("guide: PR #48 is already confirmed as a cause.");
    });

    it("rules out and reopens on the command", async () => {
      fakeWorkersAI();
      const { id, stub } = await withSuspects();
      await stub.receiveInbound([slack(1, "rule out commit 3f9a2c1", true)]);
      await runInDurableObject(stub, (instance) => instance.processSlackBatch());
      expect((await record(id)).suspectedChanges[1]).toMatchObject({ status: "ruled_out", decidedBy: "Sam" });

      await stub.receiveInbound([slack(2, "reopen 3f9a2c1", true)]);
      await runInDurableObject(stub, (instance) => instance.processSlackBatch());
      expect((await record(id)).suspectedChanges[1]).not.toHaveProperty("decidedBy");
      expect((await record(id)).suspectedChanges[1]).toMatchObject({ status: "suspected" });
      expect(await feed(id)).toContain("notice: Sam put commit 3f9a2c1 back on the list.");
    });

    it("answers a command for a change the list doesn't have with the refs it has", async () => {
      const ai = fakeWorkersAI();
      const { id, stub } = await withSuspects();
      await stub.receiveInbound([slack(1, "confirm PR 99", true)]);
      await runInDurableObject(stub, (instance) => instance.processSlackBatch());

      expect(ai.chats).toHaveLength(0);
      expect(await feed(id)).toContain('guide: No change worth a look matches "PR 99". The list has PR #48, commit 3f9a2c1.');
      expect((await record(id)).suspectedChanges.map((change) => change.status)).toEqual(["suspected", "suspected"]);
    });

    it("leaves a mention that only starts like a command to extraction", async () => {
      const ai = fakeWorkersAI([{ text: JSON.stringify({ changes: [], replies: [] }) }]);
      const { stub } = await withSuspects();
      await stub.receiveInbound([slack(1, "confirm checkout is back for everyone", true)]);
      await finishSlackBatch(stub);
      expect(ai.chats).toHaveLength(1);
    });

    it("applies a decision a message states, and ignores one it only asks about", async () => {
      fakeWorkersAI([{ text: JSON.stringify({
        changes: [
          { message: 0, operation: { type: "suspect", change: "commit 3f9a2c1", status: "confirmed" } },
          { message: 1, operation: { type: "suspect", change: "PR #48", status: "confirmed" } },
        ],
        replies: [],
      }) }]);
      const { id, stub } = await withSuspects();
      await stub.receiveInbound([slack(1, "was it the health change?"), slack(2, "the timeout deploy was the cause")]);
      await finishSlackBatch(stub);

      const [pr48, health] = (await record(id)).suspectedChanges;
      expect(pr48).toMatchObject({ status: "confirmed", decidedBy: "Sam" });
      expect(health).toMatchObject({ status: "suspected" });
    });

    it("keeps a decision made after the message over a delayed extraction", async () => {
      fakeWorkersAI([{ text: JSON.stringify({
        changes: [{ message: 0, operation: { type: "suspect", change: "PR #48", status: "ruled_out" } }],
        replies: [],
      }) }]);
      const { id, stub } = await withSuspects();
      await stub.receiveInbound([{ ...slack(1, "PR 48 is unrelated"), at: new Date(Date.now() - 30_000).toISOString() }]);
      const url = (await record(id)).suspectedChanges[0]!.url;
      const confirmed = await request(`/agents/incident-agent/${id}/suspects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url, decision: "confirm", author: "Ana" }),
      });
      expect(confirmed.status).toBe(200);

      await finishSlackBatch(stub);
      expect((await record(id)).suspectedChanges[0]).toMatchObject({ status: "confirmed", decidedBy: "Ana" });
    });

    it("runs a command once when extraction fails, so a retry can't undo a newer decision", async () => {
      // The first extraction can't be read, so the batch is kept for a retry; the retry finds nothing.
      fakeWorkersAI([{ text: "not json" }, { text: JSON.stringify({ changes: [], replies: [] }) }]);
      const { id, stub } = await withSuspects();
      await stub.receiveInbound([slack(1, "confirm PR #48", true), slack(2, "looking at the provider's dashboards")]);
      await runInDurableObject(stub, (instance) => instance.processSlackBatch());
      const pr48 = (await record(id)).suspectedChanges[0]!;
      expect(pr48).toMatchObject({ status: "confirmed", decidedBy: "Sam" });

      // Undone on the web before the retry.
      expect((await settleSuspect(id, pr48.url, "reopen", "Ana")).status).toBe(200);
      await runInDurableObject(stub, async (instance) => {
        expect(instance.sql<{ attempts: number }>`SELECT attempts FROM slack_inbox`).toEqual([{ attempts: 1 }]);
        instance.sql`UPDATE slack_inbox SET retry_at = 0, received_at = ${Date.now() - 15_001}`;
        await instance.processSlackBatch();
        expect(instance.sql`SELECT * FROM slack_inbox`).toEqual([]);
      });

      expect((await record(id)).suspectedChanges[0]).toMatchObject({ status: "suspected" });
      const lines = await feed(id);
      expect(lines.filter((line) => line.includes("confirmed PR #48"))).toEqual(["notice: Sam confirmed PR #48 as a cause."]);
      expect(lines.filter((line) => line.startsWith("guide:"))).toEqual([]);
    });

    it("lets a later message in the same batch win over an older command", async () => {
      fakeWorkersAI([{ text: JSON.stringify({
        changes: [{ message: 0, operation: { type: "suspect", change: "PR #48", status: "ruled_out" } }],
        replies: [],
      }) }]);
      const { id, stub } = await withSuspects();
      const older = { ...slack(1, "confirm PR #48", true), at: new Date(Date.now() - 20_000).toISOString() };
      await stub.receiveInbound([older, slack(2, "PR #48 wasn't the cause.")]);
      await runInDurableObject(stub, (instance) => instance.processSlackBatch());

      expect((await record(id)).suspectedChanges[0]).toMatchObject({ status: "ruled_out", decidedBy: "Sam" });
      expect(await feed(id)).toContain("guide: A newer decision stands: PR #48 was ruled out by Sam after this message.");
    });

    it("keeps a change put back on the list over a delayed extraction from before", async () => {
      fakeWorkersAI([{ text: JSON.stringify({
        changes: [{ message: 0, operation: { type: "suspect", change: "PR #48", status: "confirmed" } }],
        replies: [],
      }) }]);
      const { id, stub } = await withSuspects();
      const url = (await record(id)).suspectedChanges[0]!.url;
      expect((await settleSuspect(id, url, "confirm", "Ana")).status).toBe(200);
      await stub.receiveInbound([{ ...slack(1, "PR 48 was the cause"), at: new Date(Date.now() - 30_000).toISOString() }]);
      expect((await settleSuspect(id, url, "reopen", "Ana")).status).toBe(200);

      await finishSlackBatch(stub);
      expect((await record(id)).suspectedChanges[0]).toMatchObject({ status: "suspected" });
    });
  });

  it("resolves a tagged command even when an unrecognized duplicate arrived first", async () => {
    const ai = fakeWorkersAI();
    const { id, stub } = await setup();
    const command = slack(1, "resolve", true);
    const plain = slack(1, command.text);
    expect(await stub.receiveInbound([plain, command, command])).toEqual({ applied: 1 });
    await runInDurableObject(stub, (instance) => instance.processSlackBatch());
    const state = await settled(id);
    expect(state.status).toBe("resolved");
    expect(state.postmortem.status).toBe("done");
    expect(state.timeline).toContainEqual(expect.objectContaining({ source: "slack", author: "Sam", text: "Incident resolved." }));
    expect(ai.chats).toHaveLength(0);
  });
});
