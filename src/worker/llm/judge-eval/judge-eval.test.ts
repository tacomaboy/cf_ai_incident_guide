import { Console } from "node:console";
import { stdout } from "node:process";
import { expect, test } from "vitest";
import { JUDGE_MODEL_NAME, verdictOf } from "../judge";
import { fingerprintFor, outcomeTable, readCases, readRecording, recordedOutcome, stalePromptIds } from "./recording";

const MAX_WRONG_APPLY = 0.03;
const MAX_MISSED = 0.1;
const MAX_FAILED = 0.03;

test(`replays the sampled judge eval for ${JUDGE_MODEL_NAME}`, () => {
  const command = `run npm run record:judge -- --model ${JUDGE_MODEL_NAME}`;
  const recording = readRecording(JUDGE_MODEL_NAME);
  if (!recording) throw new Error(`Missing verdicts.${JUDGE_MODEL_NAME}.json. To record answers, ${command}.`);
  if (recording.fingerprint !== fingerprintFor(JUDGE_MODEL_NAME)) {
    throw new Error(`Judge recording fingerprint is stale. To refresh the answers, ${command}.`);
  }

  const sampled = readCases().filter((row) => row.sample);
  const { cases } = recording;
  const stale = stalePromptIds(sampled, cases);
  if (stale.length) {
    throw new Error(`${stale.length} sampled cases have stale prompts (first IDs: ${stale.slice(0, 5).join(", ")}). To refresh the answers, ${command}.`);
  }
  const missing = sampled.filter(({ id }) => !cases[id]);
  if (missing.length) {
    const examples = missing.slice(0, 5).map(({ id }) => id).join(", ");
    throw new Error(`${missing.length} sampled cases have no answer (first IDs: ${examples}). To complete the recording, ${command}.`);
  }

  // Keep the report visible with Vitest reporters that hide logs from passing tests.
  const report = new Console(stdout);
  report.table(outcomeTable(sampled, cases));
  report.log("Hand-labelled cases from issue #57");
  report.table(sampled.filter((row) => row.issueComment).map((row) => {
    const entry = cases[row.id]!;
    return {
      id: row.id, change: row.change, message: row.message, previousReply: row.previousReply,
      expected: row.expected, outcome: recordedOutcome(entry, row),
      ...("error" in entry ? { error: entry.error } : { score: verdictOf(entry.answer, row).score }),
    };
  }));

  const positive = sampled.filter((row) => row.expected);
  const negative = sampled.filter((row) => !row.expected);
  expect(positive.length, "sampled expected-true cases").toBeGreaterThan(0);
  expect(negative.length, "sampled expected-false cases").toBeGreaterThan(0);
  const count = (rows: typeof sampled, outcome: ReturnType<typeof recordedOutcome>) =>
    rows.filter((row) => recordedOutcome(cases[row.id]!, row) === outcome).length;
  expect.soft(count(negative, "apply") / negative.length, "share of expected-false cases applied").toBeLessThanOrEqual(MAX_WRONG_APPLY);
  expect.soft(count(positive, "ask") / positive.length, "share of expected-true cases that ask").toBeLessThanOrEqual(MAX_MISSED);
  expect.soft(count(sampled, "failed") / sampled.length, "share of failed calls").toBeLessThanOrEqual(MAX_FAILED);
});
