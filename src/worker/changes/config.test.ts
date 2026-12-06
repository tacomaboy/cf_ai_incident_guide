import { afterEach, describe, expect, it, vi } from "vitest";
import { changePlan, parseRepositories, scanInputs, windowHours, type ScanPlan } from "./config";
import { simulatedGitHub } from "./fixture";
import { MIN_SCORE, PRE_LIMIT, PRE_MIN, rankChanges, TOP } from "./score";

const WORKSPACE = "test-workspace";
const TOKEN = "github_pat_11TESTTOKEN";
const T = Date.parse("2026-12-05T10:00:00.000Z");
const HOUR = 3_600_000;

const env = (settings: Record<string, string>) => settings as unknown as Env;
const real = { GITHUB_TOKEN: TOKEN, CHANNELS_WORKSPACE: WORKSPACE, GITHUB_REPOSITORIES: "checkout=acme/checkout" };

afterEach(() => vi.restoreAllMocks());

describe("changePlan", () => {
  const checkout = { service: "checkout", workspace: WORKSPACE };

  it("waits for the affected service", () => {
    expect(changePlan(env({ ...real, SIMULATED_CHANNELS: "github" }), { workspace: WORKSPACE })).toEqual({
      skip: "Waiting for the affected service",
    });
  });

  it("reads real GitHub only for CHANNELS_WORKSPACE's incidents with a mapped service", () => {
    expect(changePlan(env({ ...real, SIMULATED_CHANNELS: "github" }), checkout)).toEqual({
      source: "github",
      token: TOKEN,
      service: "checkout",
      scopes: [{ repo: "acme/checkout", shared: false }],
      windowHours: 24,
      simulated: false,
    });
    expect(changePlan(env(real), { ...checkout, service: "payments" })).toEqual({ skip: "No repository is mapped to payments" });
  });

  it("refuses a classic token without printing it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const classic = "ghp_CLASSICTOKEN123";
    expect(changePlan(env({ ...real, GITHUB_TOKEN: classic, SIMULATED_CHANNELS: "github" }), checkout)).toEqual({
      skip: "GITHUB_TOKEN must be a fine-grained, read-only token",
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain(classic);
  });

  it("gives other workspaces the simulated history, which covers checkout", () => {
    const simulated = env({ ...real, SIMULATED_CHANNELS: "slack,jira,github" });
    const plan: ScanPlan = {
      source: "simulated",
      service: "checkout",
      scopes: [{ repo: "acme/checkout", shared: false }],
      windowHours: 24,
      simulated: true,
    };
    expect(changePlan(simulated, { ...checkout, workspace: "public-demo" })).toEqual(plan);
    expect(changePlan(env({ SIMULATED_CHANNELS: "github", CHANNELS_WORKSPACE: WORKSPACE }), checkout)).toEqual(plan);
    expect(changePlan(simulated, { service: "payments", workspace: "public-demo" })).toEqual({
      skip: "No repository is mapped to payments (simulated GitHub covers checkout)",
    });
  });

  it("says GitHub isn't connected when it is neither real nor simulated", () => {
    expect(changePlan(env({ SIMULATED_CHANNELS: "slack,jira" }), checkout)).toEqual({ skip: "GitHub isn't connected" });
    expect(changePlan(env({ ...real, SIMULATED_CHANNELS: "slack" }), { ...checkout, workspace: "public-demo" })).toEqual({
      skip: "GitHub isn't connected",
    });
  });
});

describe("parseRepositories", () => {
  it("maps normalized service names to repositories and paths", () => {
    const map = parseRepositories("Checkout API=acme/checkout-api;\npayments = acme/payments, acme/platform:services/payments/");
    expect(Object.fromEntries(map)).toEqual({
      "checkout-api": [{ repo: "acme/checkout-api", shared: false }],
      payments: [
        { repo: "acme/payments", shared: false },
        { repo: "acme/platform", path: "services/payments", shared: false },
      ],
    });
  });

  it("drops bad entries, repositories and paths with a warning that names them", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const map = parseRepositories(
      "acme/checkout; =acme/x; !!!=acme/x; checkout=acme, acme/a/b, a b/c, acme/ok:/abs, acme/ok:../up, acme/ok:a/../b, acme/ok:, acme/checkout",
    );
    expect(Object.fromEntries(map)).toEqual({ checkout: [{ repo: "acme/checkout", shared: false }] });
    const warnings = warn.mock.calls.map(([message]) => String(message));
    expect(warnings).toHaveLength(10);
    expect(warnings.some((message) => message.includes('"acme/ok:../up"'))).toBe(true);
  });

  it("keeps at most two repositories per service and skips a repeat", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const map = parseRepositories("checkout=acme/a,ACME/A,acme/b,acme/c; checkout=acme/d");
    expect(map.get("checkout")?.map(({ repo }) => repo)).toEqual(["acme/a", "acme/b"]);
  });

  it("marks a repository mapped to more than one service as shared", () => {
    const map = parseRepositories("checkout=acme/platform:services/checkout,acme/checkout; payments=Acme/Platform:services/payments");
    expect(map.get("checkout")).toEqual([
      { repo: "acme/platform", path: "services/checkout", shared: true },
      { repo: "acme/checkout", shared: false },
    ]);
    expect(map.get("payments")).toEqual([{ repo: "Acme/Platform", path: "services/payments", shared: true }]);
  });

  it("never prints a token pasted into the map", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    parseRepositories("checkout=github_pat_11SECRET");
    expect(String(warn.mock.calls[0][0])).not.toContain("github_pat_11SECRET");
  });

  it("is empty when unset", () => {
    expect(parseRepositories(undefined).size).toBe(0);
  });
});

describe("windowHours", () => {
  it.each([
    [undefined, 24],
    ["", 24],
    ["soon", 24],
    ["12", 12],
    ["6.4", 6],
    ["0", 1],
    ["-3", 1],
    ["500", 168],
  ])("reads %s as %i hours", (value, hours) => {
    expect(windowHours(env(value === undefined ? {} : { CHANGE_WINDOW_HOURS: value }))).toBe(hours);
  });
});

describe("scanInputs", () => {
  const plan = changePlan(env({ SIMULATED_CHANNELS: "github" }), { service: "checkout" }) as ScanPlan;

  it("changes with the start's minute, not its seconds", () => {
    const a = scanInputs(plan, { startedAt: "2026-12-05T10:00:05.000Z" });
    expect(a).toBe(scanInputs(plan, { startedAt: "2026-12-05T10:00:55.000Z" }));
    expect(a).not.toBe(scanInputs(plan, { startedAt: "2026-12-05T09:40:00.000Z" }));
    expect(JSON.parse(a)).toEqual(["simulated", "checkout", "2026-12-05T10:00", 24, ["acme/checkout"]]);
  });

  it("includes each repository's path", () => {
    const scoped: ScanPlan = { ...plan, scopes: [{ repo: "acme/platform", path: "services/checkout", shared: true }] };
    expect(JSON.parse(scanInputs(scoped, { startedAt: "2026-12-05T10:00:00.000Z" }))[4]).toEqual(["acme/platform:services/checkout"]);
  });
});

describe("simulatedGitHub", () => {
  const source = simulatedGitHub(T);

  it("anchors the recorded history to the start and leaves out what hasn't happened yet", async () => {
    const { candidates, partial } = await source.list("acme/checkout", T - 24 * HOUR, T + 10 * 60_000);
    expect(partial).toBe(false);
    expect(candidates.map(({ ref, kind }) => [ref, kind])).toEqual([
      ["PR #48", "deploy"],
      ["PR #47", "pr"],
      ["PR #45", "pr"],
      ["commit 3f9a2c1", "commit"],
      ["v1.8.0", "release"],
    ]);
    expect(candidates.every((change) => change.simulated === true && change.files === null)).toBe(true);
    expect(candidates[0]).toMatchObject({
      at: new Date(T - 6 * 60_000).toISOString(),
      deployedAt: new Date(T - 2 * 60_000).toISOString(),
      url: "https://github.com/tacomaboy/cf_ai_incident_guide/blob/main/src/worker/changes/fixture.ts#pr-48",
    });
    expect(new Set(candidates.map((change) => change.url)).size).toBe(candidates.length);

    const later = await source.list("acme/checkout", T - 2 * HOUR, T + 30 * 60_000);
    expect(later.candidates.map(({ ref }) => ref)).toEqual(["PR #48", "PR #47", "commit 3f9a2c1", "commit 7d1e0f4"]);
  });

  it("knows only acme/checkout", async () => {
    expect((await source.list("acme/payments", T - 24 * HOUR, T)).candidates).toEqual([]);
  });

  it("gives files from the record, and none for a release", async () => {
    const { candidates } = await source.list("acme/checkout", T - 24 * HOUR, T);
    const byRef = new Map(candidates.map((change) => [change.ref, change]));
    expect(await source.files("acme/checkout", byRef.get("PR #47")!)).toEqual({ names: ["README.md"], complete: true });
    expect(await source.files("acme/checkout", byRef.get("PR #48")!)).toEqual({
      names: ["src/checkout/payment-client.ts", "wrangler.jsonc"],
      complete: true,
    });
    expect(await source.files("acme/checkout", byRef.get("v1.8.0")!)).toBeNull();
  });

  it("ranks the seeded deploy first and the health commit second", async () => {
    const ctx = { anchorMs: T, scopes: [{ repo: "acme/checkout", shared: false }] };
    const { candidates } = await source.list("acme/checkout", T - 24 * HOUR, T + 10 * 60_000);
    const first = rankChanges(candidates, ctx, { min: PRE_MIN, limit: PRE_LIMIT });
    const enriched = await Promise.all(
      first.map(async ({ change }) => ({ ...change, files: (await source.files(change.repo, change))?.names ?? null })),
    );
    const kept = rankChanges(enriched, ctx, { min: MIN_SCORE, limit: TOP });
    expect(kept.map(({ change, score }) => [change.ref, score])).toEqual([
      ["PR #48", 0.98],
      ["commit 3f9a2c1", 0.48],
    ]);
  });
});
