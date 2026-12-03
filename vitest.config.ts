import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_CHANNEL_SECRETS } from "./test/secrets";

// `npm test` runs two projects:
// - unit: pure code in Node (src/**/*.test.ts). Kept apart from vite.config.ts so these tests
//   don't start the Cloudflare plugin's workerd.
// - workers: the agents, their routes and the Workflows inside the Workers runtime
//   (test/**/*.test.ts). Workers AI is replaced by a scripted fake (test/fake-ai.ts), so these
//   are fast, free and need no Cloudflare account.
export default defineConfig({
  test: {
    projects: [
      {
        test: { name: "unit", include: ["src/**/*.test.ts"], environment: "node" },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            remoteBindings: false,
            // Test-only stand-ins for the channel secrets (see .dev.vars.example), so the webhook
            // routes are live and test/channels.test.ts can sign its requests.
            miniflare: { bindings: TEST_CHANNEL_SECRETS },
          }),
        ],
        test: {
          name: "workers",
          include: ["test/**/*.test.ts"],
          // The AI SDK's gateway imports @vercel/oidc, whose CommonJS requires ("./get-context")
          // the Workers runtime can't resolve on its own; bundled first, it loads.
          deps: { optimizer: { ssr: { enabled: true, include: ["@vercel/oidc"] } } },
        },
      },
    ],
  },
});
