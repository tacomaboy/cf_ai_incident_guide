import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { blankIncident } from "../src/shared/incident";
import { extractSlack } from "../src/worker/llm/slack-extraction";
import { fakeWorkersAI, systemPrompt } from "./fake-ai";

afterEach(() => vi.restoreAllMocks());

it("does not tell Slack extraction to assume a command succeeded", async () => {
  const ai = fakeWorkersAI([{ text: JSON.stringify({ changes: [], replies: [] }) }]);
  const threadTs = "1780000000.000000";
  await extractSlack(env, blankIncident("slack-extraction"), [
    { text: "confirm", at: "2026-05-28T20:26:40.000Z", mentioned: true, command: true, threadTs },
    { text: "What severity is this?", at: "2026-05-28T20:26:41.000Z", mentioned: true, threadTs },
  ]);

  expect(ai.chats).toHaveLength(1);
  const instructions = systemPrompt(ai.chats[0]!);
  expect(instructions).toContain("the Guide runs itself in order with the other messages.");
  expect(instructions).toContain("Commands may not succeed.");
  expect(instructions).toContain("Return no changes or replies for a command message.");
  expect(instructions).toContain("Do not skip a later message's change as already recorded if an earlier command may have changed that fact.");
  expect(instructions).toContain("Do not say in a reply what a command did.");
});
