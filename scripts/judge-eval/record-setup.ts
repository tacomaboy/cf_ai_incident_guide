import { appendFileSync } from "node:fs";
import process from "node:process";
import { expect, vi } from "vitest";

vi.mock("../../src/worker/llm/stated.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/worker/llm/stated")>();
  const output = process.env.JUDGE_EVAL_CALLS_FILE;
  if (!output) throw new Error("Run npm run judge:cases to capture the stated tests.");

  return Object.fromEntries(Object.entries(original).map(([fn, value]) => {
    if (typeof value !== "function") return [fn, value];
    return [fn, (...args: unknown[]) => {
      const result = (value as (...args: unknown[]) => unknown)(...args);
      appendFileSync(output, JSON.stringify({ test: expect.getState().currentTestName, fn, args, result }) + "\n");
      return result;
    }];
  }));
});
