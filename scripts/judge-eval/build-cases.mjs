import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createVitest } from "vitest/node";

const dir = new URL("../../src/worker/llm/judge-eval/", import.meta.url);
const temp = mkdtempSync(fileURLToPath(new URL("../../node_modules/.judge-cases-", import.meta.url)));
const callsFile = join(temp, "calls.jsonl");

try {
  writeFileSync(callsFile, "");
  const vitest = await createVitest("test", {
    config: fileURLToPath(new URL("./vitest.rec.config.mjs", import.meta.url)),
    watch: false,
  }, { test: { env: { JUDGE_EVAL_CALLS_FILE: callsFile } } });
  try {
    await vitest.start();
    if (process.exitCode) throw new Error("The stated tests failed. Cases were left unchanged.");

    const rawCalls = readFileSync(callsFile, "utf8").trim();
    if (!rawCalls) throw new Error("The stated tests did not record any gate calls.");
    const calls = rawCalls.split("\n").map((line) => JSON.parse(line));
    const { mapGateCall, mapHandCase, selectSample } = await vitest.import(fileURLToPath(new URL("case-mapping.ts", dir)));
    const byId = new Map();
    const suspectLists = new Map();
    for (const row of calls.flatMap((call) => mapGateCall(call, suspectLists))) {
      const existing = byId.get(row.id);
      if (existing && existing.expected !== row.expected) {
        throw new Error(`Conflicting rule labels for ${row.id}: ${existing.origin} and ${row.origin}`);
      }
      if (!existing) byId.set(row.id, row);
    }
    const hand = JSON.parse(readFileSync(new URL("hand-cases.json", dir), "utf8"));
    for (const row of hand.map(mapHandCase)) byId.set(row.id, row);
    // Labels a careful reader would set otherwise than the wording rule did (#57): the rule is
    // deliberately cautious, and the judge is scored against what the message means.
    const fixes = JSON.parse(readFileSync(new URL("label-fixes.json", dir), "utf8"));
    for (const fix of fixes) {
      const row = byId.get(fix.id);
      if (!row) throw new Error(`label-fixes.json names ${fix.id}, which is no longer a case.`);
      byId.set(fix.id, { ...row, expected: fix.expected, labelFix: fix.why });
    }

    const cases = selectSample([...byId.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const writeJson = (file, value) => writeFileSync(new URL(file, dir), `${JSON.stringify(value, null, 2)}\n`.replace(/\n/g, "\r\n"));
    writeJson("cases.json", cases);
    writeJson("suspect-lists.json", Object.fromEntries([...suspectLists].sort(([a], [b]) => a.localeCompare(b))));
    console.log(`Wrote ${cases.length} judge cases from ${calls.length} captured calls and ${hand.length} hand labels (${cases.filter((row) => row.sample).length} sampled).`);
  } finally {
    await vitest.close();
  }
} finally {
  rmSync(callsFile, { force: true });
  rmdirSync(temp);
}
