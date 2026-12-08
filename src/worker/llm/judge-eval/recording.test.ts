import { describe, expect, it } from "vitest";
import { judgePrompt, type JudgeAnswer } from "../judge";
import { currentCase, type EvalCase } from "./case-mapping";
import { fingerprintFor, promptHash, readCases, recordedOutcome, recordingSchema, stalePromptIds } from "./recording";

const row: EvalCase = {
  id: "rule-out", tool: "mark_suspect", input: { change: "PR #48", url: "https://example.com/pull/48", status: "ruled_out" },
  change: "Rule out PR #48", message: "Don't rule out PR #48", previousReply: "", context: [], expected: false, origin: "hand",
};
const entry = { prompt: promptHash(judgePrompt(row)), ms: 25 };
const answer: JudgeAnswer = {
  reason: "They asked to keep it on the list.", confidence: 98,
  statements: [{ about: "PR #48", value: "suspect_again", form: "implies", limit: "unsure", negated: false }],
};
const header = { model: "gemma", modelId: "model-id", fingerprint: fingerprintFor("gemma"), recordedAt: "2026-12-07T00:00:00.000Z" };

describe("judge recordings", () => {
  it("accepts structured answers and call failures and scores raw answers at replay", () => {
    const cases = { [row.id]: { ...entry, answer }, failed: { ...entry, error: "Timed out" } };
    expect(recordingSchema.parse({ ...header, cases }).cases).toEqual(cases);
    expect(recordedOutcome(cases[row.id]!, row)).toBe("ask");
    expect(recordedOutcome(cases.failed, row)).toBe("failed");
  });

  it.each([
    { score: 98, reason: "Old verdict", confidence: 98, stated: true, ms: 25 },
    { ...entry, answer, prompt: "not a hash" },
    { ...entry, answer: { ...answer, confidence: 101 } },
    { ...entry, answer, error: "Timed out" },
  ])("rejects an invalid recorded entry %#", (saved) => {
    expect(recordingSchema.safeParse({ ...header, cases: { [row.id]: saved } }).success).toBe(false);
  });

  it("finds stale prompts for answers and failures without counting missing entries", () => {
    const rows = [row, { ...row, id: "stale", previousReply: "Should I rule it out?" }, { ...row, id: "missing" }];
    const cases = { [row.id]: { ...entry, answer }, stale: { ...entry, error: "Timed out" } };
    expect(stalePromptIds(rows, cases)).toEqual(["stale"]);
  });

  it("detects a changed rule-case context using the current context builder", () => {
    const old = { ...row, origin: "rule test", context: ["Old record context"] };
    const saved = { [row.id]: { ...entry, prompt: promptHash(judgePrompt(old)), answer } };
    const current = currentCase(old);

    expect(current.context).toEqual(["Changes worth a look: none"]);
    expect(stalePromptIds([current], saved)).toEqual([row.id]);
  });

  it("loads the new hand cases in the sample", () => {
    const cases = readCases().filter(({ sample, origin, change }) => sample && origin === "hand" && change === row.change);
    expect(cases).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: "Don't rule out PR #48", expected: false }),
      expect.objectContaining({ message: "PR 48 isn't confirmed", expected: false }),
    ]));
  });
});
