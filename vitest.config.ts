import { defineConfig } from "vitest/config";

// Unit tests for pure Worker code, run in Node. Kept apart from vite.config.ts so the tests
// don't start the Cloudflare plugin's workerd.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
