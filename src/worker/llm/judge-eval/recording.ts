import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { z } from "zod";
import { judgeFingerprint, JUDGED_TOOLS, outcomeFor, type JudgeModelName } from "../judge";
import type { EvalCase } from "./case-mapping";

const milliseconds = z.number().nonnegative();
const recordedVerdict = z.union([
  z.object({ error: z.string(), ms: milliseconds }),
  z.object({ score: z.number().min(0).max(100), stated: z.boolean(), confidence: z.number().min(0).max(100), reason: z.string(), ms: milliseconds }),
]);
const recordingSchema = z.object({
  model: z.string(),
  modelId: z.string(),
  fingerprint: z.string(),
  recordedAt: z.string(),
  cases: z.record(z.string(), recordedVerdict),
});
export type RecordedVerdict = z.infer<typeof recordedVerdict>;
export type Recording = z.infer<typeof recordingSchema>;

export function readCases(): EvalCase[] {
  return JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"));
}

export function recordingPath(model: JudgeModelName): URL {
  return new URL(`./verdicts.${model}.json`, import.meta.url);
}

export function readRecording(model: JudgeModelName): Recording | undefined {
  try {
    return recordingSchema.parse(JSON.parse(readFileSync(recordingPath(model), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function fingerprintFor(model: JudgeModelName): string {
  return createHash("sha256").update(judgeFingerprint(model)).digest("hex");
}

export function recordedOutcome(verdict: RecordedVerdict) {
  return "error" in verdict ? "failed" : outcomeFor(verdict.score);
}

export function outcomeTable(cases: EvalCase[], verdicts: Recording["cases"]) {
  return JUDGED_TOOLS.flatMap((tool) => [true, false].map((expected) => {
    const row = { tool, expected, apply: 0, confirm: 0, ask: 0, failed: 0 };
    for (const entry of cases) {
      if (entry.tool !== tool || entry.expected !== expected) continue;
      row[recordedOutcome(verdicts[entry.id]!)]++;
    }
    return row;
  }));
}
