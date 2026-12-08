import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: fileURLToPath(new URL("../../", import.meta.url)),
  test: {
    include: ["src/worker/llm/stated.test.ts"],
    environment: "node",
    setupFiles: ["scripts/judge-eval/record-setup.ts"],
  },
});
