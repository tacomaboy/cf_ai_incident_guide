import { afterEach, expect, it, vi } from "vitest";
import { finishSlackBatch, finishSlackDelivery, record, setupSlack, slack, storedRecord } from "./app";
import { fakeWorkersAI, said } from "./fake-ai";

afterEach(() => vi.restoreAllMocks());

it("only confirms the held changes whose summaries fit in the Slack reply", async () => {
  const tasks = ["First", "Second", "Third"].map((name) => `${name} task ${"<".repeat(150)}`);
  fakeWorkersAI([{ text: JSON.stringify({
    changes: tasks.map((text) => ({ message: 0, operation: { type: "action_item", text, owner: null } })),
    replies: [{ message: 0, text: "x".repeat(1200) }],
  }) }], {}, () => said("follow_up", { confidence: 70 }));
  const { id, stub } = await setupSlack();
  const proposal = slack(1, "Maybe we should look into this later.", true);
  const threadTs = proposal.slack!.threadTs;

  await stub.receiveInbound([proposal]);
  await finishSlackBatch(stub);
  await finishSlackDelivery(stub);

  const { pendingChanges, heldAnnouncements } = await storedRecord(id);
  expect(pendingChanges).toHaveLength(3);
  expect(heldAnnouncements).toMatchObject([{ threadTs, holdIds: pendingChanges.slice(0, 2).map(({ id }) => id) }]);

  await stub.receiveInbound([slack(2, "confirm", true, threadTs)]);
  await finishSlackBatch(stub);

  expect(await record(id)).toMatchObject({
    actionItems: [{ text: tasks[0] }, { text: tasks[1] }],
    pendingChanges: [pendingChanges[2]],
  });
});
