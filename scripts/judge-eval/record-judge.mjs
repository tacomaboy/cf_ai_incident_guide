import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const usage = "npm run record:judge -- --model gemma|gpt-oss [--all] [--limit N]";

try {
  const { values } = parseArgs({
    options: {
      model: { type: "string" },
      all: { type: "boolean" },
      limit: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
  } else {
    const { model, all, limit } = values;
    if (model !== "gemma" && model !== "gpt-oss") throw new Error("Choose --model gemma or --model gpt-oss.");
    if (limit !== undefined && (!/^\d+$/.test(limit) || !Number.isSafeInteger(Number(limit)) || Number(limit) < 1)) {
      throw new Error("--limit must be a positive integer.");
    }

    const vitest = fileURLToPath(new URL("../../node_modules/vitest/vitest.mjs", import.meta.url));
    const config = fileURLToPath(new URL("./vitest.record.config.ts", import.meta.url));
    const result = spawnSync(process.execPath, [vitest, "run", "--config", config], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: { ...process.env, JUDGE_EVAL_OPTIONS: JSON.stringify({ model, all, limit: limit === undefined ? undefined : Number(limit) }) },
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
} catch (error) {
  console.error(error.message);
  console.error(usage);
  process.exitCode = 1;
}
