import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["scripts/judge-eval/judge.record.ts"],
    environment: "node",
    silent: false,
    testTimeout: 24 * 60 * 60 * 1000,
  },
});
