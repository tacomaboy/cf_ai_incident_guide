import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";
import { TEST_CHANNEL_SECRETS } from "./test/secrets";

/** The Workers tests that run with the simulated Cloudflare metrics on (#19). */
const CLOUDFLARE_TESTS = ["test/signals.test.ts"];

/** A Workers project: the agents in the Workers runtime, with these test bindings over wrangler.jsonc's vars. */
function workersProject(name: string, files: { include: string[]; exclude?: string[] }, bindings: Record<string, string>) {
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        remoteBindings: false,
        // Test-only stand-ins for the channel secrets (see .dev.vars.example), so the webhook
        // routes are live and test/channels.test.ts can sign its requests. These bindings shadow
        // the vars of the same name in wrangler.jsonc.
        miniflare: { bindings: { ...TEST_CHANNEL_SECRETS, ...bindings } },
      }),
    ],
    test: {
      name,
      include: files.include,
      ...(files.exclude ? { exclude: files.exclude } : {}),
      // The AI SDK's gateway imports @vercel/oidc, whose CommonJS requires ("./get-context")
      // the Workers runtime can't resolve on its own; bundled first, it loads.
      deps: { optimizer: { ssr: { enabled: true, include: ["@vercel/oidc"] } } },
    },
  };
}

// `npm test` runs three Vitest projects, then `npm run test:scripts` (node:test, for the scripts
// in scripts/ such as check:cloudflare):
// - unit: pure code in Node (src/**/*.test.ts). Kept apart from vite.config.ts so these tests
//   don't start the Cloudflare plugin's workerd.
// - workers: the agents, their routes and the Workflows inside the Workers runtime
//   (test/**/*.test.ts). Workers AI is replaced by a scripted fake (test/fake-ai.ts), so these
//   are fast, free and need no Cloudflare account. Simulated Cloudflare is off here: the metric
//   onset becomes the change scan's anchor and moves the start, and #17's tests move the start
//   and expect the window to follow it.
// - workers-cloudflare: the same runtime with simulated Cloudflare on, as wrangler.jsonc has it
//   (test/signals.test.ts: the metrics watch, end to end).
export default defineConfig({
  test: {
    projects: [
      {
        test: { name: "unit", include: ["src/**/*.test.ts"], environment: "node" },
      },
      workersProject(
        "workers",
        { include: ["test/**/*.test.ts"], exclude: [...configDefaults.exclude, ...CLOUDFLARE_TESTS] },
        { SIMULATED_CHANNELS: "slack,jira,github" },
      ),
      workersProject("workers-cloudflare", { include: CLOUDFLARE_TESTS }, { SIMULATED_CHANNELS: "slack,jira,github,cloudflare" }),
    ],
  },
});
