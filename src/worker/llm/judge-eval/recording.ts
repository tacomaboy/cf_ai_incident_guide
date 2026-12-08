import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { z } from "zod";
import type { SuspectedChange } from "../../../shared/incident";
import { answerSchema, judgeFingerprint, judgePrompt, JUDGED_TOOLS, outcomeFor, verdictOf, type JudgeModelName } from "../judge";
import { currentCase, type EvalCase } from "./case-mapping";

// Recordings can contain answers about any subject. Only role answers have a role field.
const roleAnswer = answerSchema("role");
const roleStatement = roleAnswer.shape.statements.element;
const rawAnswer = roleAnswer.extend({
  statements: z.array(roleStatement.extend({ role: roleStatement.shape.role!.optional() })),
});
const metadata = { prompt: z.string().regex(/^[a-f0-9]{64}$/), ms: z.number().nonnegative() };
const recordedAnswer = z.union([
  z.strictObject({ ...metadata, error: z.string() }),
  z.strictObject({ ...metadata, answer: rawAnswer }),
]);
export const recordingSchema = z.object({
  model: z.string(),
  modelId: z.string(),
  fingerprint: z.string(),
  recordedAt: z.string(),
  cases: z.record(z.string(), recordedAnswer),
});
export type RecordedAnswer = z.infer<typeof recordedAnswer>;
export type Recording = z.infer<typeof recordingSchema>;

export function readCases(): EvalCase[] {
  const rows: EvalCase[] = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"));
  const lists: Record<string, SuspectedChange[]> = JSON.parse(readFileSync(new URL("./suspect-lists.json", import.meta.url), "utf8"));
  return rows.map((row) => {
    const listed = row.suspectList ? lists[row.suspectList] : undefined;
    if (row.suspectList && !listed) throw new Error(`Missing suspect list ${row.suspectList}. Run npm run judge:cases.`);
    return currentCase(row, listed);
  });
}

export function recordingPath(model: JudgeModelName): URL {
  return new URL(`./verdicts.${model}.json`, import.meta.url);
}

export function readRecording(model: JudgeModelName, { allowStale = false } = {}): Recording | undefined {
  try {
    const parsed = recordingSchema.safeParse(JSON.parse(readFileSync(recordingPath(model), "utf8")));
    if (parsed.success) return parsed.data;
    if (allowStale) return undefined;
    throw new Error(`Judge recording has a stale or invalid format. Run npm run record:judge -- --model ${model}.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function fingerprintFor(model: JudgeModelName): string {
  return promptHash(judgeFingerprint(model));
}

export function promptHash(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex");
}

export function stalePromptIds(cases: EvalCase[], answers: Recording["cases"]): string[] {
  return cases.filter((row) => answers[row.id] && answers[row.id].prompt !== promptHash(judgePrompt(row))).map(({ id }) => id);
}

export function recordedOutcome(recording: RecordedAnswer, row: EvalCase) {
  return "error" in recording ? "failed" : outcomeFor(verdictOf(recording.answer, row).score);
}

export function outcomeTable(cases: EvalCase[], answers: Recording["cases"]) {
  return JUDGED_TOOLS.flatMap((tool) => [true, false].map((expected) => {
    const row = { tool, expected, apply: 0, confirm: 0, ask: 0, failed: 0 };
    for (const entry of cases) {
      if (entry.tool !== tool || entry.expected !== expected) continue;
      row[recordedOutcome(answers[entry.id]!, entry)]++;
    }
    return row;
  }));
}
