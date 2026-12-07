import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IncidentSnapshot, Severity, SuspectedChange } from "../src/shared/incident";
import { Outbox } from "../src/worker/channels/outbox";
import type { SlackOperation } from "../src/worker/llm/slack-extraction";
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

  it("rejects a Slack hold with an older message time even if its basis matches the newer decision", async () => {
    const { id, stub } = await setupSlack();
    const at = new Date(Date.now() - 5_000).toISOString();
    const change: SuspectedChange = {
      source: "github", where: "acme/checkout", kind: "pr", ref: "PR #48", title: "Lower the timeout",
      url: "https://github.com/acme/checkout/pull/48", at, score: 0.5, reason: "Landed before the outage",
      status: "ruled_out", decidedAt: new Date().toISOString(), decidedBy: "Priya",
    };
    await runInDurableObject(stub, (instance) => {
      instance.setState({
        ...instance.state,
        suspectedChanges: [change],
        pendingChanges: [{
          id: "old-hold", tool: "mark_suspect", input: { change: change.ref, url: change.url, status: "confirmed" },
          at, source: "slack", summary: "Confirm PR #48 as a cause", basis: "ruled_out",
        }],
      });
    });

    const response = await postPending(id, { id: "old-hold", decision: "confirm", author: "Sam" });

    expect(response.status).toBe(409);
    expect(await response.text()).toBe("A newer decision stands: PR #48 was ruled out by Priya after this message.");
    expect(await record(id)).toMatchObject({ suspectedChanges: [change], pendingChanges: [] });
  });
});

function watchSlackReplies() {
  const add = vi.spyOn(Outbox.prototype, "add");
  return () => add.mock.calls.flatMap(([channel, event]) => channel === "slack" && event.type === "channel_reply" ? [event] : []);
}

function slackExtraction(...operations: SlackOperation[]): ModelReply {
  return { text: JSON.stringify({
    changes: operations.map((operation, message) => ({ message, operation })),
    replies: [],
  }) };
}

async function extractSeverityOnSlack(confidence: number, later?: { operation: SlackOperation; answer: JudgeAnswer }) {
  const turns = [slackExtraction({ type: "severity", severity: "SEV2" })];
  if (later) turns.push(slackExtraction(later.operation));
  const ai = fakeWorkersAI(turns, {}, ({ message }) => message === MESSAGE || !later ? said("SEV2", { confidence }) : later.answer);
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

  it.each(["confirm", "dismiss"] as const)("runs %s on the earlier hold and leaves a later hold in the same batch waiting", async (decision) => {
    const { id, stub, ai, threadTs } = await extractSeverityOnSlack(70, {
      operation: { type: "status", status: "monitoring", at: null },
      answer: said("monitoring", { confidence: 70 }),
    });
    const state = await record(id);
    expect(state.pendingChanges).toHaveLength(1);
    const at = Date.parse(state.pendingChanges[0]!.at);
    const later = "Looks much better now.";

    await stub.receiveInbound([
      { ...slack(2, decision, true, threadTs), at: new Date(at + 1).toISOString() },
      { ...slack(3, later, false, threadTs), at: new Date(at + 2).toISOString() },
    ]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({
      status: "investigating", severity: decision === "confirm" ? "SEV2" : null,
      pendingChanges: [{ tool: "set_status", input: { status: "monitoring" }, threadTs }],
    });
    expect(ai.judged.map(({ message }) => message)).toEqual([MESSAGE, later]);
  });

  it("leaves a replacement hold waiting when the command's hold is gone", async () => {
    const { id, stub, replies, threadTs } = await extractSeverityOnSlack(70, {
      operation: { type: "severity", severity: "SEV1" }, answer: said("SEV1", { confidence: 70 }),
    });
    const at = Date.parse((await record(id)).pendingChanges[0]!.at);
    await stub.receiveInbound([
      { ...slack(2, "confirm", true, threadTs), at: new Date(at + 1).toISOString() },
      { ...slack(3, "Things look worse.", false, threadTs), at: new Date(at + 2).toISOString() },
    ]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({
      severity: null, pendingChanges: [{ tool: "set_severity", input: { severity: "SEV1" }, threadTs }],
    });
    expect(replies().at(-1)?.text).toBe("Nothing in this thread is waiting for confirmation.");
  });

  it("announces only the status hold still waiting after the batch", async () => {
    const earlier = "That's where we are.";
    const later = "Looks much better now.";
    const ai = fakeWorkersAI([slackExtraction(
      { type: "status", status: "identified", at: null },
      { type: "status", status: "monitoring", at: null },
    )], {}, ({ message }) => said(message === earlier ? "identified" : "monitoring", { confidence: 70 }));
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    const message = slack(1, earlier);
    const threadTs = message.slack!.threadTs;

    await stub.receiveInbound([message, slack(2, later, false, threadTs)]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({
      status: "investigating", pendingChanges: [{ tool: "set_status", input: { status: "monitoring" }, threadTs }],
    });
    expect(ai.judged.map(({ message }) => message)).toEqual([earlier, later]);
    expect(replies()).toEqual([{ type: "channel_reply", threadTs, text: expect.stringContaining("move the status to monitoring") }]);
    expect(replies()[0]!.text).not.toContain("identified");
  });

  const jira = { kind: "field", channel: "jira", source: "jira" } as const;
  it.each([
    ["severity", { type: "severity", severity: "SEV2" }, { ...jira, field: "severity", value: "SEV3" }, said("SEV2", { confidence: 70 })],
    ["status", { type: "status", status: "monitoring", at: null }, { ...jira, field: "status", value: "identified" }, said("monitoring", { confidence: 70 })],
  ] as const)("doesn't hold a delayed Slack %s when Jira repeated the current value after the message", async (field, operation, report, answer) => {
    const ai = fakeWorkersAI([slackExtraction(operation)], {}, () => answer);
    const { id, stub } = await setupSlack();
    const now = Date.now();
    const ago = (ms: number) => new Date(now - ms).toISOString();
    await stub.receiveInbound([{ ...report, id: `first:${field}`, at: ago(60_000) }]);
    await stub.receiveInbound([{ ...slack(1, MESSAGE), at: ago(30_000) }]);
    await stub.receiveInbound([{ ...report, id: `again:${field}`, at: ago(5_000) }]);
    await finishSlackBatch(stub);

    expect(ai.judged).toHaveLength(1);
    expect(await record(id)).toMatchObject({ [field]: report.value, pendingChanges: [] });
  });

  it("won't confirm a held Slack severity once Jira reported the field again", async () => {
    fakeWorkersAI([slackExtraction({ type: "severity", severity: "SEV2" })], {}, () => said("SEV2", { confidence: 70 }));
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    const now = Date.now();
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const report = { ...jira, field: "severity", value: "SEV1" } as const;
    await stub.receiveInbound([{ ...report, id: "first:severity", at: ago(60_000) }]);
    const message = { ...slack(1, MESSAGE), at: ago(30_000) };
    await stub.receiveInbound([message]);
    await finishSlackBatch(stub);
    expect((await record(id)).pendingChanges).toMatchObject([{ input: { severity: "SEV2" } }]);

    await stub.receiveInbound([{ ...report, id: "again:severity", at: ago(5_000) }]);
    await stub.receiveInbound([slack(2, "confirm", true, message.slack!.threadTs)]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({ severity: "SEV1", pendingChanges: [] });
    expect(replies().at(-1)?.text).toContain("reported again after that message");
  });

  it("won't confirm a held status once Jira reported the field after the time it takes effect", async () => {
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    const now = Date.now();
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const report = { ...jira, field: "status", value: "identified" } as const;
    await stub.receiveInbound([{ ...report, id: "first:status", at: ago(50_000) }]);
    const threadTs = "1764770000.000001";
    await runInDurableObject(stub, (instance) => {
      instance.setState({
        ...instance.state,
        pendingChanges: [{
          id: "held", tool: "set_status", input: { status: "monitoring", at: ago(40_000) }, summary: "Move the status to monitoring",
          at: ago(10_000), source: "slack", author: "Sam", threadTs, basis: "identified",
        }],
      });
    });

    await stub.receiveInbound([{ ...report, id: "again:status", at: ago(30_000) }]);
    await stub.receiveInbound([slack(2, "confirm", true, threadTs)]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({ status: "identified", pendingChanges: [] });
    expect(replies().at(-1)?.text).toContain("reported again after that message");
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
