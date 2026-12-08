import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IncidentSnapshot, Severity, SuspectedChange } from "../src/shared/incident";
import { simulatedSlackTs } from "../src/shared/slack-time";
import { Outbox } from "../src/worker/channels/outbox";
import { slackEvents } from "../src/worker/channels/slack-inbound";
import type { ChannelAdapter } from "../src/worker/channels/types";
import { JUDGE_MODEL } from "../src/worker/llm/judge";
import { CHAT_MODEL } from "../src/worker/llm/model";
import type { SlackOperation } from "../src/worker/llm/slack-extraction";
import { chat, feed, finishSlackBatch, finishSlackDelivery, newId, record, request, sampleSuspects, settled, settleSuspect, setupSlack, slack, storedRecord } from "./app";
import { fakeWorkersAI, said, systemPrompt, type JudgeAnswer, type ModelReply } from "./fake-ai";

afterEach(() => vi.restoreAllMocks());

const MESSAGE = "checkout looks pretty bad for most people";
const SUMMARY = "Set the severity to SEV2";
const REPLY = "I heard your checkout report.";
const SEVERITY_SUBJECT = { kind: "severity", name: "severity" };
const jira = { kind: "field", channel: "jira", source: "jira" } as const;
const setSeverity = (severity: Severity): ModelReply => ({ calls: [{ name: "set_severity", args: { severity } }] });

async function setupWebChat(severity: Severity | null = null) {
  const { id, stub } = await setupSlack(severity);
  await runInDurableObject(stub, (instance) => instance.setState({
    ...instance.state,
    startedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    opening: { ...instance.state.opening, status: "done" },
  }));
  return { id, stub };
}

async function duringWebTurn(
  ai: ReturnType<typeof fakeWorkersAI>, id: string, message: string, changeRecord: () => Promise<void>,
) {
  let waitingAt: number | undefined;
  let resume = false;
  const run = ai.run.getMockImplementation()!;
  ai.run.mockImplementation(async (model, input, options) => {
    if (model === CHAT_MODEL && waitingAt === undefined) {
      waitingAt = Date.now();
      // Keep the fake in the web request's Workers I/O context.
      while (!resume) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return run(model, input, options);
  });
  const reply = chat(id, message);
  try {
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(waitingAt ?? Infinity));
    await changeRecord();
  } finally {
    resume = true;
    await reply;
  }
  return reply;
}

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

  it("dates a web hold when its message was logged even after waiting for the judge", async () => {
    const ai = fakeWorkersAI([setSeverity("SEV2"), { text: REPLY }], {}, () => said("SEV2", { confidence: 70 }));
    const run = ai.run.getMockImplementation()!;
    ai.run.mockImplementation(async (model, input, options) => {
      if (model === JUDGE_MODEL) await new Promise((resolve) => setTimeout(resolve, 25));
      return run(model, input, options);
    });
    const { id, stub } = await setupSlack();
    const messageId = "web-hold-message";

    expect((await chat(id, MESSAGE, { messageId })).status).toBe(200);

    const [message] = await runInDurableObject(stub, (instance) => instance.sql<{ at: string }>`SELECT at FROM activity WHERE message_id = ${messageId}`);
    const state = await record(id);
    expect(state.pendingChanges).toMatchObject([{ at: message!.at, source: "web" }]);
    expect(message!.at >= state.startedAt).toBe(true);
  });

  it("does not offer a web status hold whose stated time precedes the last status change", async () => {
    const { id, stub } = await setupSlack();
    const at = new Date(Date.now() - 3 * 60_000).toISOString();
    await runInDurableObject(stub, (instance) => {
      instance.setState({
        ...instance.state,
        startedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        opening: { ...instance.state.opening, status: "done" },
      });
    });
    await stub.receiveInbound([{ ...jira, id: "status:identified", field: "status", value: "identified", at: new Date().toISOString() }]);
    const ai = fakeWorkersAI([
      { calls: [{ name: "set_status", args: { status: "monitoring", at } }] }, { text: REPLY },
    ], {}, () => said("monitoring", { confidence: 70 }));

    const reply = await chat(id, `Looks better since ${at.slice(11, 16)}.`, { author: "Sam" });

    expect(ai.judged).toHaveLength(1);
    expect(reply.body).toContain("Ask whether they still want this change now.");
    expect(await record(id)).toMatchObject({ status: "identified", pendingChanges: [] });
  });

  it("refuses a direct web severity write when Jira changed it after the message", async () => {
    const ai = fakeWorkersAI([setSeverity("SEV2"), { text: REPLY }]);
    const { id, stub } = await setupWebChat();
    const reply = await duringWebTurn(ai, id, "This incident is SEV2.", async () => {
      await stub.receiveInbound([{ ...jira, id: "severity:SEV1", field: "severity", value: "SEV1", at: new Date().toISOString() }]);
    });

    expect(ai.judged).toEqual([]);
    expect(reply.body).toContain("The severity changed or was reported again after their message.");
    expect(await record(id)).toMatchObject({
      severity: "SEV1", pendingChanges: [], timeline: [{ source: "jira" }],
    });
  });

  it("refuses a direct web status write stated to take effect before the last status change", async () => {
    const { id, stub } = await setupWebChat();
    const at = new Date(Date.now() - 3 * 60_000).toISOString();
    await stub.receiveInbound([{ ...jira, id: "status:identified", field: "status", value: "identified", at: new Date().toISOString() }]);
    const ai = fakeWorkersAI([{ calls: [{ name: "set_status", args: { status: "monitoring", at } }] }, { text: REPLY }]);

    const reply = await chat(id, `Move to monitoring. The rollback took effect at ${at.slice(11, 16)}.`);

    expect(ai.judged).toEqual([]);
    expect(reply.body).toContain("The status changed or was reported again after the time they gave.");
    expect(await record(id)).toMatchObject({ status: "identified", pendingChanges: [], timeline: [{ source: "jira" }] });
  });

  it("refuses a web suspect decision after a newer button decision", async () => {
    const { id, stub } = await setupWebChat();
    const [pr48] = await runInDurableObject(stub, (instance) => {
      const changes = sampleSuspects(instance.state.startedAt);
      instance.setState({ ...instance.state, suspectedChanges: changes });
      return changes;
    });
    const ai = fakeWorkersAI([{
      calls: [{ name: "mark_suspect", args: { change: "PR #48", status: "confirmed" } }],
    }, { text: REPLY }]);
    const reply = await duringWebTurn(ai, id, "PR #48 was the cause.", async () => {
      expect((await settleSuspect(id, pr48!.url, "rule_out", "Priya")).status).toBe(200);
    });

    expect(ai.judged).toEqual([]);
    expect(reply.body).toContain("A newer decision stands: PR #48 was ruled out by Priya after this message.");
    expect((await record(id)).suspectedChanges[0]).toMatchObject({ status: "ruled_out", decidedBy: "Priya" });
  });

  it("rebases a live status hold over a web status write that takes effect earlier", async () => {
    const { id } = await setupWebChat();
    const at = new Date(Date.now() - 3 * 60_000).toISOString();
    const ai = fakeWorkersAI([
      { calls: [{ name: "set_status", args: { status: "monitoring", at: null } }] }, { text: REPLY },
      { calls: [{ name: "set_status", args: { status: "identified", at } }] }, { text: REPLY },
    ], {}, () => said("monitoring", { confidence: 70 }));
    await chat(id, "Looks much better now.");
    const [hold] = (await record(id)).pendingChanges;
    expect(hold).toMatchObject({ basis: "investigating", input: { status: "monitoring" } });

    await chat(id, `Move to identified. The cause was found at ${at.slice(11, 16)}.`);

    expect(ai.judged).toHaveLength(1);
    expect(await record(id)).toMatchObject({
      status: "identified", pendingChanges: [{ ...hold, basis: "identified" }],
      timeline: [{ at, text: "Status changed from investigating to identified." }],
    });
  });

  it.each(["Slack", "Jira"] as const)("keeps a newer web hold after a late %s severity change", async (channel) => {
    const ai = fakeWorkersAI([
      setSeverity("SEV1"), { text: REPLY },
      ...(channel === "Slack" ? [slackExtraction({ type: "severity", severity: "SEV3" })] : []),
    ], {}, () => said("SEV1", { confidence: 70 }));
    const { id, stub } = await setupSlack("SEV2");
    const at = new Date(Date.now() - 5_000).toISOString();
    if (channel === "Slack") await stub.receiveInbound([{ ...slack(1, "Downgrading to SEV3"), at, author: "Priya" }]);

    expect((await chat(id, MESSAGE, { author: "Sam" })).status).toBe(200);
    const [held] = (await record(id)).pendingChanges;
    expect(held).toMatchObject({ basis: "SEV2", input: { severity: "SEV1" } });
    if (channel === "Slack") await finishSlackBatch(stub);
    else await stub.receiveInbound([{ ...jira, id: "severity:SEV3", field: "severity", value: "SEV3", at }]);

    expect(await record(id)).toMatchObject({ severity: "SEV3", pendingChanges: [{ ...held, basis: "SEV3" }] });
    const confirmed = await postPending(id, { id: held!.id, decision: "confirm", author: "Sam" });
    expect(confirmed.status).toBe(200);
    expect(await record(id)).toMatchObject({ severity: "SEV1", pendingChanges: [] });
    expect(ai.judged).toHaveLength(1);
  });

  it("keeps a newer Slack hold when an earlier web turn finishes judging", async () => {
    const ai = fakeWorkersAI([
      setSeverity("SEV3"), slackExtraction({ type: "severity", severity: "SEV1" }), { text: REPLY },
    ], {}, ({ message }) => message === MESSAGE ? said("SEV1", { confidence: 70 }) : said("SEV3"));
    let webJudging = false;
    let resumeWebJudge = false;
    const run = ai.run.getMockImplementation()!;
    ai.run.mockImplementation(async (model, input, options) => {
      if (model === JUDGE_MODEL && !webJudging) {
        webJudging = true;
        // Poll inside the request so the fake stays in the web turn's Workers I/O context.
        while (!resumeWebJudge) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return run(model, input, options);
    });
    const { id, stub } = await setupSlack("SEV2");
    await runInDurableObject(stub, (instance) => {
      instance.setState({ ...instance.state, opening: { ...instance.state.opening, status: "done" } });
    });
    const messageId = "earlier-web-severity";
    const reply = chat(id, "The outage seems less severe.", { messageId });
    let holdId: string | undefined;
    try {
      await vi.waitFor(() => expect(webJudging).toBe(true));
      const [message] = await runInDurableObject(stub, (instance) => instance.sql<{ at: string }>`SELECT at FROM activity WHERE message_id = ${messageId}`);
      const at = new Date(Date.parse(message!.at) + 1).toISOString();
      await stub.receiveInbound([{ ...slack(1, MESSAGE), at }]);
      await finishSlackBatch(stub);
      const [held] = (await record(id)).pendingChanges;
      expect(held).toMatchObject({ source: "slack", basis: "SEV2", input: { severity: "SEV1" } });
      holdId = held!.id;
    } finally {
      resumeWebJudge = true;
      await reply;
    }

    expect(await record(id)).toMatchObject({ severity: "SEV3", pendingChanges: [{ id: holdId, basis: "SEV3" }] });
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
  it("confirms the change at the time of the held message and names the confirmer", async () => {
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

function delayNextSlackReply() {
  const add = Outbox.prototype.add;
  return vi.spyOn(Outbox.prototype, "add").mockImplementationOnce(function (this: Outbox, channel, event, at) {
    return add.call(this, channel, event, at + 60_000);
  });
}

function slackExtraction(...operations: SlackOperation[]): ModelReply {
  return slackExtractionFrom(0, ...operations);
}

function slackExtractionFrom(first: number, ...operations: SlackOperation[]): ModelReply {
  return { text: JSON.stringify({
    changes: operations.map((operation, index) => ({ message: first + index, operation })),
    replies: [],
  }) };
}

function slackEvent(ts: string, text: string, threadTs: string, mentioned = false) {
  return slackEvents({ event: {
    type: mentioned ? "app_mention" : "message",
    channel: "CINCIDENT", ts, thread_ts: threadTs, user: "USAM",
    text: mentioned ? `<@UGUIDE> ${text}` : text,
  } }, "UGUIDE")[0]!;
}

async function extractSeverityOnSlack(confidence: number, later?: { operation: SlackOperation; answer: JudgeAnswer; message?: number }) {
  const turns = [slackExtraction({ type: "severity", severity: "SEV2" })];
  if (later) turns.push(slackExtractionFrom(later.message ?? 0, later.operation));
  const ai = fakeWorkersAI(turns, {}, ({ message }) => message === MESSAGE || !later ? said("SEV2", { confidence }) : later.answer);
  const { id, stub } = await setupSlack();
  const replies = watchSlackReplies();
  const message = slack(1, MESSAGE);
  await stub.receiveInbound([message]);
  await finishSlackBatch(stub);
  await finishSlackDelivery(stub);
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
    expect(replies().at(-1)).toEqual({ type: "channel_reply", threadTs, text: `Confirmed: ${SUMMARY}.` });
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

  it("replies to Slack when it confirms a held action item", async () => {
    const text = "Add a checkout alert";
    fakeWorkersAI([slackExtraction({ type: "action_item", text, owner: null })], {}, () => said("follow_up", { confidence: 70 }));
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    const proposal = slack(1, "Maybe an alert for this sometime.");
    const threadTs = proposal.slack!.threadTs;
    await stub.receiveInbound([proposal]);
    await finishSlackBatch(stub);
    expect(await record(id)).toMatchObject({ actionItems: [], pendingChanges: [{ tool: "add_action_item" }] });

    await finishSlackDelivery(stub);
    await stub.receiveInbound([slack(2, "confirm", true, threadTs)]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({ actionItems: [{ text }], pendingChanges: [] });
    expect(replies().at(-1)).toEqual({ type: "channel_reply", threadTs, text: `Confirmed: Add the action item "${text}".` });
  });

  it.each(["confirm", "dismiss"] as const)("runs %s on the earlier hold and leaves a later hold in the same batch waiting", async (decision) => {
    const { id, stub, ai, threadTs } = await extractSeverityOnSlack(70, {
      operation: { type: "status", status: "monitoring", at: null },
      answer: said("monitoring", { confidence: 70 }),
      message: 1,
    });
    const state = await storedRecord(id);
    expect(state.pendingChanges).toHaveLength(1);
    const at = Number(state.heldAnnouncements[0]!.postedTs!) * 1_000;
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

  it("confirms SEV2 before processing a later SEV1 hold in the same batch", async () => {
    const { id, stub, replies, threadTs } = await extractSeverityOnSlack(70, {
      operation: { type: "severity", severity: "SEV1" }, answer: said("SEV1", { confidence: 70 }), message: 1,
    });
    const at = Number((await storedRecord(id)).heldAnnouncements[0]!.postedTs!) * 1_000;
    await stub.receiveInbound([
      { ...slack(2, "confirm", true, threadTs), at: new Date(at + 1).toISOString() },
      { ...slack(3, "Things look worse.", false, threadTs), at: new Date(at + 2).toISOString() },
    ]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({
      severity: "SEV2", pendingChanges: [{ tool: "set_severity", input: { severity: "SEV1" }, threadTs, basis: "SEV2" }],
    });
    expect(replies().at(-2)?.text).toBe(`Confirmed: ${SUMMARY}.`);
    expect(replies().at(-1)?.text).toContain("set the severity to SEV1");
  });

  it("runs an earlier confirm before a replacement received first in the same Slack millisecond", async () => {
    const { id, stub, threadTs } = await extractSeverityOnSlack(70, {
      operation: { type: "severity", severity: "SEV1" }, answer: said("SEV1", { confidence: 70 }), message: 1,
    });
    const seconds = Math.floor(Date.now() / 1_000) + 1;
    const earlier = slackEvent(`${seconds}.000100`, "confirm", threadTs, true);
    const later = slackEvent(`${seconds}.000200`, "Things look worse.", threadTs);
    expect(earlier.at).toBe(later.at);

    await stub.receiveInbound([later, earlier]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({
      severity: "SEV2", pendingChanges: [{ tool: "set_severity", input: { severity: "SEV1" }, threadTs, basis: "SEV2" }],
    });
  });

  it("holds and announces Bob's proposal against Carol's earlier rule-out", async () => {
    const ai = fakeWorkersAI([slackExtractionFrom(1, { type: "suspect", change: "PR #48", status: "confirmed" })], {}, () => said("cause", { confidence: 70 }));
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    await runInDurableObject(stub, (instance) => {
      instance.setState({ ...instance.state, suspectedChanges: sampleSuspects(instance.state.startedAt) });
    });
    const at = Date.now() - 5_000;
    const command = { ...slack(1, "rule out PR #48", true), at: new Date(at).toISOString(), author: "Carol" };
    const proposal = { ...slack(2, "PR 48 lines up, could be it"), at: new Date(at + 2_000).toISOString(), author: "Bob" };
    const threadTs = proposal.slack!.threadTs;

    await stub.receiveInbound([command, proposal]);
    await finishSlackBatch(stub);

    const state = await storedRecord(id);
    expect(state.suspectedChanges[0]).toMatchObject({ status: "ruled_out", decidedBy: "Carol" });
    expect(state.pendingChanges).toMatchObject([{ tool: "mark_suspect", basis: "ruled_out", author: "Bob", threadTs }]);
    expect(state.heldAnnouncements).toMatchObject([{ holdIds: [state.pendingChanges[0]!.id], threadTs }]);
    expect(replies()).toEqual([{ type: "channel_reply", threadTs, text: expect.stringContaining("confirm PR #48") }]);
    expect(ai.judged.map(({ writer }) => writer)).toEqual(["Bob"]);
    expect(ai.judged[0]!.record).toEqual(expect.arrayContaining([expect.stringMatching(/PR #48 .*status ruled_out/)]));
  });

  it("cannot confirm a hold created earlier in the same batch before it is announced", async () => {
    fakeWorkersAI([slackExtraction({ type: "severity", severity: "SEV2" })], {}, () => said("SEV2", { confidence: 70 }));
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    const proposal = { ...slack(1, MESSAGE), at: new Date(Date.now() - 5_000).toISOString() };
    const threadTs = proposal.slack!.threadTs;
    const command = { ...slack(2, "confirm", true, threadTs), at: new Date(Date.now() - 2_000).toISOString() };

    await stub.receiveInbound([proposal, command]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({ severity: null, pendingChanges: [{ input: { severity: "SEV2" }, threadTs }] });
    expect(replies().map(({ text }) => text)).toEqual([
      "Nothing in this thread is waiting for confirmation.", expect.stringContaining("@Incident Guide confirm"),
    ]);
  });

  it("cannot confirm an announcement queued before the command but delivered after it", async () => {
    fakeWorkersAI([slackExtraction({ type: "severity", severity: "SEV2" })], {}, () => said("SEV2", { confidence: 70 }));
    const { id, stub } = await setupSlack();
    const delivery = delayNextSlackReply();
    const proposal = slack(1, MESSAGE);
    const threadTs = proposal.slack!.threadTs;
    await stub.receiveInbound([proposal]);
    await finishSlackBatch(stub);
    const { pendingChanges: [hold], heldAnnouncements: [queued] } = await storedRecord(id);
    const [row] = await runInDurableObject(stub, (instance) => instance.sql<{ id: number }>`SELECT id FROM outbox WHERE channel = 'slack'`);
    expect(queued).toEqual({ threadTs, holdIds: [hold!.id], rowId: row!.id });

    const command = slack(2, "confirm", true, threadTs);
    await stub.receiveInbound([command]);
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(Date.parse(command.at)));
    await runInDurableObject(stub, (instance) => instance.sql`UPDATE outbox SET next_at = 0 WHERE id = ${row!.id}`);
    await finishSlackDelivery(stub);
    const [posted] = (await storedRecord(id)).heldAnnouncements;
    expect(Number(posted!.postedTs!) * 1_000).toBeGreaterThan(Date.parse(command.at));
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({ severity: null, pendingChanges: [hold] });
    expect(delivery.mock.calls.at(-1)?.[1]).toMatchObject({ text: "Nothing in this thread is waiting for confirmation." });
  });

  it("leaves an announcement unposted if Slack is turned off before delivery", async () => {
    fakeWorkersAI([slackExtraction({ type: "severity", severity: "SEV2" })], {}, () => said("SEV2", { confidence: 70 }));
    const { id, stub } = await setupSlack();
    delayNextSlackReply();
    await stub.receiveInbound([slack(1, MESSAGE)]);
    await finishSlackBatch(stub);
    const [queued] = (await storedRecord(id)).heldAnnouncements;
    expect(queued).toBeDefined();

    await runInDurableObject(stub, async (instance) => {
      instance.sql`UPDATE outbox SET next_at = 0 WHERE id = ${queued!.rowId}`;
      const agent = instance as unknown as { channels: () => [] };
      const spy = vi.spyOn(agent, "channels").mockReturnValue([]);
      try {
        await vi.waitFor(async () => {
          await instance.deliverOutbox();
          expect(instance.sql`SELECT id FROM outbox WHERE id = ${queued!.rowId}`).toEqual([]);
        });
      } finally {
        spy.mockRestore();
      }
    });

    expect((await storedRecord(id)).heldAnnouncements).toEqual([queued]);
    expect(queued!.postedTs).toBeUndefined();
  });

  it.each([true, false])("uses real Slack delivery metadata before settling a command (posted: %s)", async (posted) => {
    fakeWorkersAI([slackExtraction({ type: "severity", severity: "SEV2" })], {}, () => said("SEV2", { confidence: 70 }));
    const { id, stub } = await setupSlack();
    const replies = delayNextSlackReply();
    const seconds = Math.floor(Date.now() / 1_000) - 1;
    const threadTs = `${seconds}.000000`;
    const postedTs = `${seconds}.000100`;
    await stub.receiveInbound([slackEvent(threadTs, MESSAGE, threadTs)]);
    await finishSlackBatch(stub);
    const [announcement] = (await storedRecord(id)).heldAnnouncements;
    expect(announcement).toBeDefined();

    await stub.receiveInbound([slackEvent(`${seconds}.000101`, "confirm", threadTs, true)]);
    await runInDurableObject(stub, async (instance) => {
      const deliver = vi.fn(async () => posted ? { postedTs } : undefined);
      const channels = vi.spyOn(instance as unknown as { channels(): ChannelAdapter[] }, "channels").mockReturnValue([
        { id: "slack", label: "Slack", simulated: false, subscribes: ["channel_reply"], deliver },
      ]);
      try {
        instance.sql`UPDATE outbox SET next_at = 0 WHERE id = ${announcement!.rowId}`;
        await instance.deliverOutbox();
        expect(deliver).toHaveBeenCalledTimes(1);
        expect(instance.state.heldAnnouncements[0]?.postedTs).toBe(posted ? postedTs : undefined);
      } finally {
        channels.mockRestore();
      }
    });
    await finishSlackBatch(stub);

    expect((await record(id)).severity).toBe(posted ? "SEV2" : null);
    expect(replies.mock.calls.at(-1)?.[1]).toMatchObject({
      text: posted ? `Confirmed: ${SUMMARY}.` : "Nothing in this thread is waiting for confirmation.",
    });
  });

  it("confirms only the announced hold when two Slack messages share an author and millisecond", async () => {
    const text = "Add a checkout alert";
    fakeWorkersAI([
      slackExtraction({ type: "action_item", text, owner: null }),
      slackExtraction({ type: "severity", severity: "SEV2" }),
    ], {}, ({ message }) => said(message === MESSAGE ? "SEV2" : "follow_up", { confidence: 70 }));
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    const first = slack(1, "Maybe an alert for this sometime.");
    const threadTs = first.slack!.threadTs;
    await stub.receiveInbound([first]);
    await finishSlackBatch(stub);
    await finishSlackDelivery(stub);

    await stub.receiveInbound([
      { ...slack(2, MESSAGE, false, threadTs), at: first.at },
      slack(3, "confirm", true, threadTs),
    ]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({
      severity: null, actionItems: [{ text }],
      pendingChanges: [{ tool: "set_severity", at: first.at, author: "Sam", threadTs }],
    });
    expect(replies().at(-2)?.text).toBe(`Confirmed: Add the action item "${text}".`);
  });

  it("a second Slack confirm leaves an older announced hold alone", async () => {
    const { id, stub, replies, threadTs } = await extractSeverityOnSlack(70, {
      operation: { type: "status", status: "monitoring", at: null }, answer: said("monitoring", { confidence: 70 }),
    });
    const [earlier] = (await record(id)).pendingChanges;
    const later = { ...slack(2, "Looks much better now.", false, threadTs), at: new Date(Date.parse(earlier!.at) + 1).toISOString() };
    await stub.receiveInbound([later]);
    await finishSlackBatch(stub);
    await finishSlackDelivery(stub);
    const announced = await storedRecord(id);
    expect(announced.heldAnnouncements).toMatchObject([
      { holdIds: [earlier!.id], postedTs: expect.any(String) },
      { holdIds: [announced.pendingChanges[1]!.id], postedTs: expect.any(String) },
    ]);

    await stub.receiveInbound([slack(3, "confirm", true, threadTs), slack(4, "confirm", true, threadTs)]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({ status: "monitoring", severity: null, pendingChanges: [earlier] });
    expect(replies().slice(-2).map(({ text }) => text)).toEqual([
      "Confirmed: Move the status to monitoring.", "Nothing in this thread is waiting for confirmation.",
    ]);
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

  it("resolves after recording the batch's facts and skips announcing the cleared holds", async () => {
    fakeWorkersAI([{
      text: JSON.stringify({
        changes: [
          { message: 1, operation: { type: "severity", severity: "SEV2" } },
          { message: 2, operation: { type: "timeline", kind: "finding", text: "The upstream timed out.", at: null } },
          { message: 2, operation: { type: "status", status: "identified", at: null } },
        ],
        replies: [],
      }),
    }], {}, () => said("SEV2", { confidence: 70 }));
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    const command = { ...slack(1, "resolve", true), at: new Date(Date.now() - 5_000).toISOString() };
    const proposal = slack(2, MESSAGE);
    await stub.receiveInbound([command, proposal, slack(3, "The upstream timed out. Move to identified.")]);
    await finishSlackBatch(stub);

    await settled(id);
    expect(await storedRecord(id)).toMatchObject({
      status: "resolved", pendingChanges: [], heldAnnouncements: [],
      timeline: expect.arrayContaining([
        expect.objectContaining({ kind: "finding", text: "The upstream timed out." }),
        expect.objectContaining({ kind: "status", text: "Status changed from investigating to identified." }),
      ]),
    });
    expect(replies()).toEqual([{ type: "channel_reply", threadTs: command.slack!.threadTs, text: expect.stringContaining("Resolved at") }]);
  });

  it.each([0, 2])("continues through resolve once when an extracted operation throws (prior attempts: %s)", async (attempts) => {
    const first = "Errors began during checkout.";
    const last = "The upstream also timed out.";
    const ai = fakeWorkersAI([{ text: JSON.stringify({
      changes: [
        { message: 0, operation: { type: "timeline", kind: "finding", text: first, at: null } },
        { message: 0, operation: { type: "severity", severity: "SEV2" } },
        { message: 0, operation: { type: "timeline", kind: "finding", text: last, at: null } },
      ],
      replies: [],
    }) }]);
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    await stub.receiveInbound([slack(1, "This is SEV2."), slack(2, "resolve", true)]);

    await runInDurableObject(stub, async (instance) => {
      const agent = instance as unknown as { schedule(when: Date, callback: string, payload?: unknown): Promise<unknown> };
      const schedule = agent.schedule.bind(agent);
      const spy = vi.spyOn(agent, "schedule").mockImplementation(async (when, callback, payload) => {
        if (callback === "statusUpdateDue") throw new Error("Could not schedule status reminder");
        return schedule(when, callback, payload);
      });
      try {
        instance.sql`UPDATE slack_inbox SET attempts = ${attempts}`;
        await instance.processSlackBatch();
        expect(spy.mock.calls.filter(([, callback]) => callback === "statusUpdateDue")).toHaveLength(1);
        expect(instance.sql`SELECT seq FROM slack_inbox`).toEqual([]);
        await instance.processSlackBatch();
      } finally {
        spy.mockRestore();
      }
    });

    const state = await settled(id);
    expect(state).toMatchObject({ status: "resolved", severity: "SEV2" });
    expect(state.timeline.filter(({ kind }) => kind === "finding").map(({ text }) => text)).toEqual([first, last]);
    expect(replies()).toEqual([expect.objectContaining({ text: expect.stringContaining("Resolved at") })]);
    expect(ai.chats).toHaveLength(1);
  });

  it("prunes unrelated announcements on append and drops an empty thread on dismissal", async () => {
    fakeWorkersAI([slackExtraction({ type: "severity", severity: "SEV2" })], {}, () => said("SEV2", { confidence: 70 }));
    const { id, stub } = await setupSlack();
    const at = new Date(Date.now() - 5_000).toISOString();
    const postedTs = simulatedSlackTs(Date.parse(at));
    const live = { threadTs: "quiet", holdIds: ["item"], rowId: 100, postedTs };
    const previous = Array.from({ length: 20 }, (_, index) => ({
      threadTs: `older-${index}`, holdIds: [`gone-${index}`], rowId: index + 101, postedTs,
    }));
    await runInDurableObject(stub, (instance) => instance.setState({
      ...instance.state,
      pendingChanges: [{
        id: "item", tool: "add_action_item", input: { text: "Add an alert", owner: null }, at,
        summary: 'Add the action item "Add an alert"', basis: null, source: "slack", threadTs: live.threadTs,
      }],
      heldAnnouncements: [live, ...previous],
    }));
    const proposal = slack(1, MESSAGE);

    await stub.receiveInbound([proposal]);
    await finishSlackBatch(stub);
    await finishSlackDelivery(stub);
    const state = await storedRecord(id);
    expect(state.heldAnnouncements).toEqual([
      live,
      { threadTs: proposal.slack!.threadTs, holdIds: [state.pendingChanges.at(-1)!.id], rowId: expect.any(Number), postedTs: expect.any(String) },
    ]);

    await stub.receiveInbound([slack(2, "dismiss", true, proposal.slack!.threadTs)]);
    await finishSlackBatch(stub);
    expect((await storedRecord(id)).heldAnnouncements).toEqual([live]);
  });

  it("keeps Slack announcement history out of the browser snapshot", async () => {
    const { id, stub } = await setupSlack();
    const announcement = { threadTs: "1764770000.000001", holdIds: ["item"], rowId: 1, postedTs: "1764770000.000002" };
    const pending = {
      id: "item", tool: "add_action_item", input: { text: "Add an alert", owner: null },
      at: new Date(Date.now() - 5_000).toISOString(), summary: 'Add the action item "Add an alert"',
      basis: null, source: "slack", threadTs: announcement.threadTs,
    } as const;
    await runInDurableObject(stub, (instance) => instance.setState({
      ...instance.state, pendingChanges: [pending], heldAnnouncements: [announcement],
    }));

    const state = await record(id);
    expect(state).not.toHaveProperty("heldAnnouncements");
    expect(state.pendingChanges).toEqual([pending]);
    expect(await runInDurableObject(stub, (instance) => instance.state.heldAnnouncements)).toEqual([announcement]);
  });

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

    await finishSlackDelivery(stub);
    await stub.receiveInbound([{ ...report, id: "again:severity", at: ago(5_000) }]);
    await stub.receiveInbound([slack(2, "confirm", true, message.slack!.threadTs)]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({ severity: "SEV1", pendingChanges: [] });
    expect(replies().at(-1)?.text).toContain("changed or was reported again after this change's effective time");
  });

  it("won't confirm a held status once Jira reported the field after the time it takes effect", async () => {
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    const now = Date.now();
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const report = { ...jira, field: "status", value: "identified" } as const;
    await stub.receiveInbound([{ ...report, id: "first:status", at: ago(100_000) }]);
    const threadTs = "1764770000.000001";
    await runInDurableObject(stub, (instance) => {
      instance.setState({
        ...instance.state,
        startedAt: ago(120_000),
        pendingChanges: [{
          id: "held", tool: "set_status", input: { status: "monitoring", at: ago(90_000) }, summary: "Move the status to monitoring",
          at: ago(10_000), source: "slack", author: "Sam", threadTs, basis: "identified",
        }],
        heldAnnouncements: [{ threadTs, holdIds: ["held"], rowId: 1, postedTs: simulatedSlackTs(now - 5_000) }],
      });
    });

    await stub.receiveInbound([{ ...report, id: "again:status", at: ago(30_000) }]);
    await stub.receiveInbound([slack(2, "confirm", true, threadTs)]);
    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({ status: "identified", pendingChanges: [] });
    expect(replies().at(-1)?.text).toContain("changed or was reported again after this change's effective time");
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

  it("waits to run a later confirm until the retry has applied the earlier report", async () => {
    fakeWorkersAI([
      slackExtraction({ type: "severity", severity: "SEV2" }),
      { text: "not json" },
      slackExtraction({ type: "severity", severity: "SEV3" }),
    ], {}, () => said("SEV2", { confidence: 70 }));
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    const proposal = slack(1, MESSAGE);
    const threadTs = proposal.slack!.threadTs;
    await stub.receiveInbound([proposal]);
    await finishSlackBatch(stub);
    await finishSlackDelivery(stub);
    const at = Number((await storedRecord(id)).heldAnnouncements[0]!.postedTs!) * 1_000;
    await stub.receiveInbound([
      { ...slack(2, "Downgrading to SEV3"), at: new Date(at + 1).toISOString() },
      { ...slack(3, "confirm", true, threadTs), at: new Date(at + 2).toISOString() },
    ]);

    await finishSlackBatch(stub);
    expect(await record(id)).toMatchObject({ severity: null, pendingChanges: [{ input: { severity: "SEV2" } }] });
    expect(replies()).toHaveLength(1);
    const rows = await runInDurableObject(stub, (instance) => {
      const rows = instance.sql`SELECT attempts FROM slack_inbox ORDER BY seq`;
      instance.sql`UPDATE slack_inbox SET retry_at = 0`;
      return rows;
    });
    expect(rows).toEqual([{ attempts: 1 }, { attempts: 0 }]);

    await finishSlackBatch(stub);
    expect(await record(id)).toMatchObject({ severity: "SEV3", pendingChanges: [] });
    expect(replies().at(-1)?.text).toBe("Nothing in this thread is waiting for confirmation.");
  });

  it("runs commands after skipped messages on the last extraction attempt", async () => {
    fakeWorkersAI([
      slackExtraction({ type: "severity", severity: "SEV2" }),
      { text: "not json" },
    ], {}, () => said("SEV2", { confidence: 70 }));
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    const proposal = slack(1, MESSAGE);
    const threadTs = proposal.slack!.threadTs;
    await stub.receiveInbound([proposal]);
    await finishSlackBatch(stub);
    await finishSlackDelivery(stub);
    const at = Number((await storedRecord(id)).heldAnnouncements[0]!.postedTs!) * 1_000;
    await stub.receiveInbound([
      { ...slack(2, "Downgrading to SEV3"), at: new Date(at + 1).toISOString() },
      { ...slack(3, "confirm", true, threadTs), at: new Date(at + 2).toISOString() },
    ]);
    await runInDurableObject(stub, (instance) => instance.sql`UPDATE slack_inbox SET attempts = 2`);

    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({ severity: "SEV2", pendingChanges: [] });
    expect(replies().at(-1)?.text).toBe(`Confirmed: ${SUMMARY}.`);
    expect(await feed(id)).toContain("warning: The Guide couldn't extract updates from the latest Slack messages. The messages are saved in the activity feed.");
  });

  it("defers resolve on a retry and deletes its row as soon as it runs", async () => {
    const ai = fakeWorkersAI([{ text: "not json" }, { text: "still not json" }]);
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    await stub.receiveInbound([
      { ...slack(1, "resolve", true), at: new Date(Date.now() - 5_000).toISOString() },
      slack(2, "The upstream timed out."),
    ]);

    await finishSlackBatch(stub);
    expect((await record(id)).status).toBe("investigating");
    expect(replies()).toHaveLength(0);

    await runInDurableObject(stub, async (instance) => {
      const agent = instance as unknown as { notice: (text: string, tone?: "info" | "warning") => void };
      const notice = agent.notice.bind(agent);
      let rowsAtGiveUp: { text: string }[] | undefined;
      const spy = vi.spyOn(agent, "notice").mockImplementation((text, tone) => {
        if (text.startsWith("The Guide couldn't extract")) {
          rowsAtGiveUp = instance.sql<{ text: string }>`SELECT json_extract(message, '$.text') AS text FROM slack_inbox ORDER BY seq`;
        }
        notice(text, tone);
      });
      try {
        instance.sql`UPDATE slack_inbox SET attempts = 2, retry_at = 0`;
        await instance.processSlackBatch();
        expect(rowsAtGiveUp).toEqual([{ text: "The upstream timed out." }]);
        expect(instance.sql`SELECT seq FROM slack_inbox`).toEqual([]);
        await instance.processSlackBatch();
      } finally {
        spy.mockRestore();
      }
    });

    expect(await settled(id)).toMatchObject({ status: "resolved", postmortem: { status: "done" } });
    expect(replies()).toEqual([{ type: "channel_reply", threadTs: slack(1, "resolve", true).slack!.threadTs, text: expect.stringContaining("Resolved at") }]);
    expect(ai.chats).toHaveLength(2);
  });

  it("extracts in sent order with commands as context and ignores their extracted output", async () => {
    const earlier = { ...slack(1, "rule out PR #48", true), at: new Date(Date.now() - 5_000).toISOString() };
    const later = slack(2, "PR #48 was the cause after all.", true);
    const ai = fakeWorkersAI([{ text: JSON.stringify({
      changes: [
        { message: 0, operation: { type: "timeline", kind: "finding", text: "Do not record this.", at: null } },
        { message: 1, operation: { type: "suspect", change: "PR #48", status: "confirmed" } },
      ],
      replies: [{ message: 0, text: "Do not reply to this." }, { message: 1, text: "The latest report confirms PR #48." }],
    }) }]);
    const { id, stub } = await setupSlack();
    const replies = watchSlackReplies();
    await runInDurableObject(stub, (instance) => {
      const [pr48] = sampleSuspects(instance.state.startedAt);
      instance.setState({ ...instance.state, suspectedChanges: [{ ...pr48!, status: "confirmed" }] });
    });
    await stub.receiveInbound([later, earlier]);
    await finishSlackBatch(stub);

    expect(ai.chats).toHaveLength(1);
    expect(systemPrompt(ai.chats[0]!)).toContain(
      "Return no changes or replies for a command message.",
    );
    const prompt = ai.chats[0]!.messages.find(({ role }) => role === "user")?.content;
    expect(JSON.parse(String(prompt))).toEqual([
      { message: 0, text: earlier.slack!.text, at: earlier.at, author: "Sam", mentioned: true, command: true },
      { message: 1, text: later.slack!.text, at: later.at, author: "Sam", mentioned: true },
    ]);
    expect(await record(id)).toMatchObject({
      suspectedChanges: [{ status: "confirmed", decidedAt: later.at }],
      timeline: [],
    });
    expect(replies()).toEqual([{ type: "channel_reply", threadTs: later.slack!.threadTs, text: "The latest report confirms PR #48." }]);
  });

  it("checks Slack status freshness at the parsed time when a stated time means now", async () => {
    const now = Date.now();
    const at = new Date(now - 10_000).toISOString();
    const stated = new Date(now - 40_000).toISOString();
    fakeWorkersAI([slackExtraction({ type: "status", status: "monitoring", at: stated })]);
    const { id, stub } = await setupSlack();
    await stub.receiveInbound([{
      ...jira, id: "status:identified", field: "status", value: "identified", at: new Date(now - 25_000).toISOString(),
    }]);
    await stub.receiveInbound([{ ...slack(1, `Move to monitoring. The rollback took effect at ${stated.slice(11, 16)}.`), at }]);

    await finishSlackBatch(stub);

    expect(await record(id)).toMatchObject({
      status: "monitoring",
      timeline: expect.arrayContaining([expect.objectContaining({ at, text: "Status changed from identified to monitoring." })]),
    });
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
