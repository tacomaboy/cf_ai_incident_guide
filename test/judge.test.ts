import { afterEach, describe, expect, it, vi } from "vitest";
import type { IncidentSnapshot, Severity } from "../src/shared/incident";
import { Outbox } from "../src/worker/channels/outbox";
import { chat, feed, finishSlackBatch, newId, record, request, settled, setupSlack, slack } from "./app";
import { fakeWorkersAI, said, type JudgeAnswer, type ModelReply } from "./fake-ai";

afterEach(() => vi.restoreAllMocks());

const MESSAGE = "checkout looks pretty bad for most people";
const SUMMARY = "Set the severity to SEV2";
const REPLY = "I heard your checkout report.";
const SEVERITY_SUBJECT = { kind: "severity", name: "severity" };
const setSeverity = (severity: Severity): ModelReply => ({ calls: [{ name: "set_severity", args: { severity } }] });

describe("chat judge", () => {
  it.each<{ name: string; answer: JudgeAnswer; severity: Severity | null; held: number }>([
    { name: "applies a change at 95", answer: said("SEV2"), severity: "SEV2", held: 0 },
    { name: "holds a change at 70", answer: said("SEV2", { confidence: 70 }), severity: null, held: 1 },
    { name: "still replies when the judge fails", answer: new Error("Judge unavailable"), severity: null, held: 0 },
  ])("$name", async ({ answer, severity, held }) => {
    const ai = fakeWorkersAI([setSeverity("SEV2"), { text: REPLY }], {}, () => answer);
    const id = newId();

    const reply = await chat(id, MESSAGE, { author: "Sam" });

    expect(reply.status).toBe(200);
    expect(reply.body).toContain(REPLY);
    expect(await feed(id)).toContain(`guide: ${REPLY}`);
    const state = await settled(id);
    expect(state.severity).toBe(severity);
    expect(state.pendingChanges).toHaveLength(held);
    if (held) {
      expect(state.pendingChanges[0]).toMatchObject({ tool: "set_severity", input: { severity: "SEV2" }, summary: SUMMARY });
    }
    expect(ai.judged).toContainEqual({
      subject: SEVERITY_SUBJECT,
      values: ["SEV1", "SEV2", "SEV3"],
      message: MESSAGE,
      writer: "Sam",
      guideReplyBefore: null,
      record: ["Severity now: not set"],
    });
    for (const { values, ...question } of ai.judged) {
      expect(values).toEqual(["SEV1", "SEV2", "SEV3"]);
      expect(JSON.stringify(question)).not.toContain("SEV2");
    }
    if (!(answer instanceof Error)) expect(ai.judged).toHaveLength(1);
  });
});

async function holdInChat(turns: ModelReply[] = []) {
  fakeWorkersAI([setSeverity("SEV2"), { text: REPLY }, ...turns], {}, () => said("SEV2", { confidence: 70 }));
  const id = newId();
  await chat(id, MESSAGE, { author: "Sam" });
  const state = await settled(id);
  expect(state.pendingChanges).toHaveLength(1);
  return { id, held: state.pendingChanges[0]! };
}

function postPending(id: string, body: unknown) {
  return request(`/agents/incident-agent/${id}/pending`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /pending", () => {
  it("confirms the change at the time it was held and names the confirmer", async () => {
    const { id, held } = await holdInChat();

    const response = await postPending(id, { id: held.id, decision: "confirm", author: "Priya" });

    expect(response.status).toBe(200);
    const { state } = await response.json() as IncidentSnapshot;
    expect(state).toMatchObject({ severity: "SEV2", pendingChanges: [] });
    expect(state.timeline).toContainEqual({
      at: held.at, kind: "status", text: "Severity set to SEV2.", source: "web", author: "Priya",
    });
    expect(await feed(id)).toContain(`notice: Priya confirmed a change from Sam's message in the chat: ${SUMMARY}. Severity set to SEV2.`);
    expect(await record(id)).toMatchObject({ severity: "SEV2", pendingChanges: [] });
  });

  it("dismisses the change and leaves severity alone", async () => {
    const { id, held } = await holdInChat();

    const response = await postPending(id, { id: held.id, decision: "dismiss", author: "Priya" });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ state: { severity: null, pendingChanges: [], timeline: [] } });
    expect(await record(id)).toMatchObject({ severity: null, pendingChanges: [] });
  });

  it("rejects an unknown id with 409", async () => {
    const { id, held } = await holdInChat();

    const response = await postPending(id, { id: "unknown", decision: "confirm", author: "Sam" });

    expect(response.status).toBe(409);
    expect(await record(id)).toMatchObject({ severity: null, pendingChanges: [held] });
  });

  it("rejects an invalid decision with 400", async () => {
    const { id, held } = await holdInChat();

    const response = await postPending(id, { id: held.id, decision: "maybe", author: "Sam" });

    expect(response.status).toBe(400);
    expect(await record(id)).toMatchObject({ severity: null, pendingChanges: [held] });
  });

  it("drops a change after a later severity update and rejects confirmation with 409", async () => {
    const { id, held } = await holdInChat([setSeverity("SEV1"), { text: "Recorded SEV1." }]);
    expect((await chat(id, "This incident is SEV1.", { author: "Sam" })).status).toBe(200);
    expect(await record(id)).toMatchObject({ severity: "SEV1", pendingChanges: [] });

    const response = await postPending(id, { id: held.id, decision: "confirm", author: "Priya" });

    expect(response.status).toBe(409);
    expect(await record(id)).toMatchObject({ severity: "SEV1", pendingChanges: [] });
  });
});

function watchSlackReplies() {
  const add = vi.spyOn(Outbox.prototype, "add");
  return () => add.mock.calls.flatMap(([channel, event]) => channel === "slack" && event.type === "channel_reply" ? [event] : []);
}

async function extractSeverityOnSlack(confidence: number) {
  const ai = fakeWorkersAI([{ text: JSON.stringify({
    changes: [{ message: 0, operation: { type: "severity", severity: "SEV2" } }],
    replies: [],
  }) }], {}, () => said("SEV2", { confidence }));
  const { id, stub } = await setupSlack();
  const replies = watchSlackReplies();
  const message = slack(1, MESSAGE);
  await stub.receiveInbound([message]);
  await finishSlackBatch(stub);
  return { id, stub, ai, replies, threadTs: message.slack!.threadTs };
}

describe("Slack judge", () => {
  it("queues one reply when an unmentioned message holds a change, then confirms it in the same thread", async () => {
    const { id, stub, ai, replies, threadTs } = await extractSeverityOnSlack(70);
    expect(await record(id)).toMatchObject({
      severity: null,
      pendingChanges: [{ tool: "set_severity", input: { severity: "SEV2" }, source: "slack", threadTs }],
    });
    expect(replies()).toEqual([{ type: "channel_reply", threadTs, text: expect.stringContaining("@Incident Guide confirm") }]);
    expect(ai.chats).toHaveLength(1);
    expect(ai.judged).toEqual([expect.objectContaining({ message: MESSAGE, subject: SEVERITY_SUBJECT })]);

    await stub.receiveInbound([slack(2, "confirm", true, threadTs)]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({ severity: "SEV2", pendingChanges: [] });
    expect(ai.chats).toHaveLength(1);
    expect(ai.judged).toHaveLength(1);
  });

  it("dismisses a held change in its thread and replies to the dismissal", async () => {
    const { id, stub, ai, replies, threadTs } = await extractSeverityOnSlack(70);
    expect((await record(id)).pendingChanges).toHaveLength(1);

    await stub.receiveInbound([slack(2, "dismiss", true, threadTs)]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({ severity: null, pendingChanges: [] });
    expect(replies()).toHaveLength(2);
    expect(replies().at(-1)).toEqual({ type: "channel_reply", threadTs, text: `Dismissed: ${SUMMARY}.` });
    expect(ai.chats).toHaveLength(1);
  });

  it("answers confirmation in a thread with nothing waiting", async () => {
    const ai = fakeWorkersAI();
    const { stub } = await setupSlack();
    const replies = watchSlackReplies();
    const command = slack(1, "confirm", true);

    await stub.receiveInbound([command]);
    await finishSlackBatch(stub);

    expect(replies()).toEqual([{
      type: "channel_reply", threadTs: command.slack!.threadTs, text: "Nothing in this thread is waiting for confirmation.",
    }]);
    expect(ai.chats).toEqual([]);
    expect(ai.judged).toEqual([]);
  });

  it("applies a change at 95 without replying to an unmentioned message", async () => {
    const { id, ai, replies } = await extractSeverityOnSlack(95);

    expect(await record(id)).toMatchObject({ severity: "SEV2", pendingChanges: [] });
    expect(replies()).toEqual([]);
    expect(ai.judged).toEqual([expect.objectContaining({ message: MESSAGE, subject: SEVERITY_SUBJECT })]);
  });

  it("runs a resolve command without asking the judge", async () => {
    const ai = fakeWorkersAI();
    const { id, stub } = await setupSlack();

    await stub.receiveInbound([slack(1, "resolve", true)]);
    await finishSlackBatch(stub);

    expect((await settled(id)).status).toBe("resolved");
    expect(ai.chats).toEqual([]);
    expect(ai.judged).toEqual([]);
  });
});
