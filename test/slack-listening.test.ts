import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InboundEvent } from "../src/worker/channels/types";
import { agent, feed, newId, record, request, settled } from "./app";
import { fakeWorkersAI } from "./fake-ai";
import { TEST_CHANNEL_SECRETS } from "./secrets";

afterEach(() => vi.restoreAllMocks());

async function setup() {
  const id = newId();
  const stub = await agent(id);
  await runInDurableObject(stub, (instance) => {
    instance.setState({
      ...instance.state,
      workspace: TEST_CHANNEL_SECRETS.CHANNELS_WORKSPACE,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      links: { slackChannelId: "CINCIDENT" },
    });
  });
  return { id, stub };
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
