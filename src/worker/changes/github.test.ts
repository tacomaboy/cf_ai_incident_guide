import { afterEach, describe, expect, it, vi } from "vitest";
import { GITHUB_API_VERSION, githubSource, MAX_CALLS, USER_AGENT } from "./github";
import { GitHubError, type ChangeCandidate } from "./types";

const TOKEN = "github_pat_TEST0123456789abcdefghij";
const REPO = "acme/checkout";
const NOW = Date.parse("2026-12-05T10:00:00.000Z");
const SINCE = NOW - 24 * 3_600_000;
const SHA48 = "9c4e7b2a1d3f5e6c7b8a9d0e1f2a3b4c5d6e7f80";
const SHA_MERGE = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_HEALTH = "3f9a2c1d4e5f60718293a4b5c6d7e8f901234567";
const SHA_OLD = "4444444bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SHA_FAILED = "5555555ccccccccccccccccccccccccccccccccc";

/** An ISO time `minutes` before NOW. */
const before = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const main = { ref: "main", repo: { default_branch: "main" } };

/** GitHub-shaped answers for acme/checkout, by path under /repos/acme/checkout. */
const GITHUB: Record<string, unknown> = {
  commits: [
    // The squash commit of PR #48: the PR stands for it.
    { sha: SHA48, commit: { message: "checkout: lower payment provider timeout to 2s (#48)", committer: { date: before(6) } }, parents: [{ sha: "a" }] },
    { sha: SHA_MERGE, commit: { message: "Merge pull request #46 from acme/fix\n\nFix", committer: { date: before(30) } }, parents: [{ sha: "a" }, { sha: "b" }] },
    {
      sha: SHA_HEALTH,
      commit: { message: "Add cart item count to /health\u0007\n\nThe health check now reports\r\ncarts with items.", committer: { date: before(50) } },
      parents: [{ sha: "a" }],
    },
    // Listed because GitHub's `since` means "last updated", but committed before the window.
    { sha: SHA_OLD, commit: { message: "An old change", committer: { date: before(25 * 60) } }, parents: [{ sha: "a" }] },
  ],
  pulls: [
    {
      number: 48,
      title: "checkout: lower payment provider timeout to 2s",
      body: "Drops the client timeout from 10 s to 2 s.",
      merged_at: before(6),
      merge_commit_sha: SHA48,
      base: main,
      user: { login: "someone" },
    },
    { number: 49, title: "Closed without merging", body: null, merged_at: null, base: main },
    { number: 50, title: "Backport to the release branch", body: null, merged_at: before(10), base: { ref: "release-1.x", repo: { default_branch: "main" } } },
    { number: 44, title: "Merged before the window", body: null, merged_at: before(26 * 60), base: main },
  ],
  releases: [
    { tag_name: "v1.8.0", name: "Cart and pricing updates", body: "Cart pricing refactor.", draft: false, prerelease: false, published_at: before(180) },
    { tag_name: "v1.9.0", name: "Next", body: "", draft: true, prerelease: false, published_at: null },
  ],
  deployments: [
    { id: 11, sha: SHA48, environment: "production", production_environment: true, created_at: before(3) },
    { id: 12, sha: SHA_HEALTH, environment: "preview", production_environment: false, created_at: before(49) },
    { id: 13, sha: SHA_FAILED, environment: "prod", created_at: before(40) },
  ],
  "deployments/11/statuses": [
    { state: "success", created_at: before(2) },
    { state: "in_progress", created_at: before(3) },
  ],
  "deployments/13/statuses": [{ state: "failure", created_at: before(39) }],
  "pulls/48/files": [{ filename: "src/checkout/payment-client.ts" }, { filename: "wrangler.jsonc" }],
  [`commits/${SHA_HEALTH}`]: { sha: SHA_HEALTH, files: [{ filename: "src/health.ts" }] },
};

type Call = { url: URL; init: RequestInit };

/** Stubs fetch with GitHub; `answer` may replace a path's response. */
function fakeGitHub(answer: (path: string) => Response | Promise<Response> | undefined = () => undefined) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL, init: RequestInit) => {
      const url = new URL(input);
      calls.push({ url, init });
      const path = url.pathname.replace(`/repos/${REPO}/`, "");
      const custom = await answer(path);
      if (custom) return custom;
      return path in GITHUB ? Response.json(GITHUB[path]) : Response.json({ message: "Not Found" }, { status: 404 });
    }),
  );
  return calls;
}

const source = (budget: Partial<Parameters<typeof githubSource>[1]> = {}) =>
  githubSource(TOKEN, { maxCalls: MAX_CALLS, deadline: NOW + 45_000, now: () => NOW, ...budget });

/** The GitHubError a promise rejects with. */
async function failure(promise: Promise<unknown>): Promise<GitHubError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(GitHubError);
  const gitHubError = error as GitHubError;
  expect(gitHubError.message).not.toContain(TOKEN);
  expect(String(gitHubError.stack)).not.toContain(TOKEN);
  return gitHubError;
}

afterEach(() => vi.unstubAllGlobals());

describe("githubSource", () => {
  it("reads only with GETs to api.github.com, with GitHub's headers and the exact query", async () => {
    const calls = fakeGitHub();
    await source().list(REPO, SINCE, NOW);

    expect(calls.map(({ url }) => `${url.origin}${url.pathname}${url.search}`).sort()).toEqual(
      [
        `https://api.github.com/repos/${REPO}/commits?since=2026-12-04T10%3A00%3A00Z&until=2026-12-05T10%3A00%3A00Z&per_page=100`,
        `https://api.github.com/repos/${REPO}/pulls?state=closed&sort=updated&direction=desc&per_page=30`,
        `https://api.github.com/repos/${REPO}/releases?per_page=20`,
        `https://api.github.com/repos/${REPO}/deployments?per_page=100`,
        `https://api.github.com/repos/${REPO}/deployments/11/statuses?per_page=10`,
        `https://api.github.com/repos/${REPO}/deployments/13/statuses?per_page=10`,
      ].sort(),
    );
    for (const { init } of calls) {
      expect(init.method ?? "GET").toBe("GET");
      expect(init.body ?? null).toBeNull();
      expect(init.redirect).toBe("manual");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      const headers = new Headers(init.headers);
      expect(headers.get("accept")).toBe("application/vnd.github+json");
      expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(headers.get("x-github-api-version")).toBe(GITHUB_API_VERSION);
      expect(headers.get("user-agent")).toBe(USER_AGENT);
    }
  });

  it("keeps the window's merged PRs, single commits, releases and successful production deploys", async () => {
    fakeGitHub();
    const { candidates, partial } = await source().list(REPO, SINCE, NOW);
    expect(partial).toBe(false);
    expect(candidates.map(({ kind, ref, url }) => ({ kind, ref, url }))).toEqual([
      { kind: "deploy", ref: "PR #48", url: `https://github.com/${REPO}/pull/48` },
      { kind: "commit", ref: "commit 3f9a2c1", url: `https://github.com/${REPO}/commit/${SHA_HEALTH}` },
      { kind: "release", ref: "v1.8.0", url: `https://github.com/${REPO}/releases/tag/v1.8.0` },
    ]);
    expect(candidates[0]).toMatchObject({
      title: "checkout: lower payment provider timeout to 2s",
      description: "Drops the client timeout from 10 s to 2 s.",
      at: before(6),
      deployedAt: before(2),
      environment: "production",
      files: null,
    });
    expect(candidates[1]).toMatchObject({
      title: "Add cart item count to /health",
      description: "The health check now reports\ncarts with items.",
    });
  });

  it("reads the statuses of the newest production deployments up to the window's end, not later ones", async () => {
    const after = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
    const calls = fakeGitHub((path) =>
      path === "deployments"
        ? Response.json([
            // A rollback and a fix deployed after the window: they score nothing, so they mustn't use up the reads.
            { id: 21, sha: SHA_OLD, environment: "production", production_environment: true, created_at: after(10) },
            { id: 22, sha: SHA_FAILED, environment: "production", production_environment: true, created_at: after(5) },
            ...(GITHUB.deployments as unknown[]),
          ])
        : undefined,
    );
    const { candidates } = await source().list(REPO, SINCE, NOW);
    expect(calls.map(({ url }) => url.pathname).filter((path) => path.endsWith("/statuses"))).toEqual([
      `/repos/${REPO}/deployments/11/statuses`,
      `/repos/${REPO}/deployments/13/statuses`,
    ]);
    expect(candidates[0]).toMatchObject({ kind: "deploy", ref: "PR #48", deployedAt: before(2) });
  });

  it("calls a full page that reaches into the window partial, and one that reaches past it complete", async () => {
    const pulls = (updated: string) =>
      Array.from({ length: 30 }, (_, i) => ({ number: 100 + i, title: `PR ${i}`, body: null, merged_at: before(26 * 60), updated_at: updated, base: main }));
    fakeGitHub((path) => (path === "pulls" ? Response.json(pulls(before(60))) : undefined));
    expect((await source().list(REPO, SINCE, NOW)).partial).toBe(true);

    fakeGitHub((path) => (path === "pulls" ? Response.json(pulls(before(25 * 60))) : undefined));
    expect((await source().list(REPO, SINCE, NOW)).partial).toBe(false);

    // Preview deployments filling the page could hide a production one in the window.
    const previews = Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, sha: SHA_HEALTH, environment: "preview", created_at: before(i + 1) }));
    fakeGitHub((path) => (path === "deployments" ? Response.json(previews) : undefined));
    expect((await source().list(REPO, SINCE, NOW)).partial).toBe(true);
  });

  it("caps titles and descriptions", async () => {
    fakeGitHub((path) =>
      path === "pulls"
        ? Response.json([{ number: 48, title: `${"t".repeat(200)}\nsecond line`, body: "d".repeat(900), merged_at: before(6), base: main }])
        : path === "commits" || path === "releases" || path === "deployments"
          ? Response.json([])
          : undefined,
    );
    const [change] = (await source().list(REPO, SINCE, NOW)).candidates;
    expect(change!.title).toHaveLength(120);
    expect(change!.title).not.toContain("\n");
    expect(change!.description).toHaveLength(600);
  });

  it("reads a PR's or a commit's files, and none for a release or after an error", async () => {
    const calls = fakeGitHub((path) => (path === `commits/${SHA_OLD}` ? new Response("oops", { status: 500 }) : undefined));
    const gitHub = source();
    const change = (fields: Partial<ChangeCandidate>): ChangeCandidate => ({
      repo: REPO,
      kind: "commit",
      ref: "commit x",
      title: "",
      description: "",
      url: "",
      at: before(1),
      files: null,
      ...fields,
    });
    expect(await gitHub.files(REPO, change({ kind: "deploy", prNumber: 48, sha: SHA48 }))).toEqual({
      names: ["src/checkout/payment-client.ts", "wrangler.jsonc"],
      complete: true,
    });
    expect(await gitHub.files(REPO, change({ sha: SHA_HEALTH }))).toEqual({ names: ["src/health.ts"], complete: true });
    expect(await gitHub.files(REPO, change({ kind: "release", ref: "v1.8.0" }))).toBeNull();
    expect(await gitHub.files(REPO, change({ sha: SHA_OLD }))).toBeNull();
    expect(calls.map(({ url }) => `${url.pathname}${url.search}`)).toEqual([
      `/repos/${REPO}/pulls/48/files?per_page=100`,
      `/repos/${REPO}/commits/${SHA_HEALTH}?per_page=100`,
      `/repos/${REPO}/commits/${SHA_OLD}?per_page=100`,
    ]);
  });

  it("marks a full page of files incomplete and a shorter one complete, for PRs and commits", async () => {
    const page = (count: number) => Array.from({ length: count }, (_, i) => ({ filename: `src/file-${i}.ts` }));
    const calls = fakeGitHub((path) => {
      if (path === "pulls/48/files") return Response.json(page(100));
      if (path === `commits/${SHA_HEALTH}`) return Response.json({ sha: SHA_HEALTH, files: page(100) });
      if (path === `commits/${SHA_OLD}`) return Response.json({ sha: SHA_OLD, files: page(99) });
      return undefined;
    });
    const gitHub = source();
    const change = (fields: Partial<ChangeCandidate>): ChangeCandidate => ({
      repo: REPO,
      kind: "commit",
      ref: "commit x",
      title: "",
      description: "",
      url: "",
      at: before(1),
      files: null,
      ...fields,
    });
    const pr = await gitHub.files(REPO, change({ kind: "pr", prNumber: 48, sha: SHA48 }));
    expect(pr).toMatchObject({ complete: false });
    expect(pr!.names).toHaveLength(100);
    expect(await gitHub.files(REPO, change({ sha: SHA_HEALTH }))).toMatchObject({ complete: false });
    const short = await gitHub.files(REPO, change({ sha: SHA_OLD }));
    expect(short).toMatchObject({ complete: true });
    expect(short!.names).toHaveLength(99);
    expect(calls.map(({ url }) => url.searchParams.get("per_page"))).toEqual(["100", "100", "100"]);
  });

  it("reports the primary rate limit with its reset time", async () => {
    const reset = Math.floor(NOW / 1000) + 600;
    fakeGitHub(() =>
      Response.json(
        { message: "API rate limit exceeded" },
        { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } },
      ),
    );
    const error = await failure(source().list(REPO, SINCE, NOW));
    expect(error).toMatchObject({ kind: "rate_limited", status: 403, resetAt: new Date(reset * 1000).toISOString() });
  });

  it("reports a secondary rate limit with retry-after", async () => {
    fakeGitHub(() => Response.json({ message: "You have exceeded a secondary rate limit." }, { status: 429, headers: { "retry-after": "30" } }));
    const error = await failure(source().list(REPO, SINCE, NOW));
    expect(error).toMatchObject({ kind: "rate_limited", status: 429, resetAt: new Date(NOW + 30_000).toISOString() });
  });

  it("maps a missing repository, a refused token, a forbidden read and a redirect", async () => {
    fakeGitHub(() => Response.json({ message: "Not Found" }, { status: 404 }));
    expect(await failure(source().list(REPO, SINCE, NOW))).toMatchObject({ kind: "not_found", message: `${REPO} isn't readable with this token.` });

    fakeGitHub(() => Response.json({ message: "Bad credentials" }, { status: 401 }));
    expect(await failure(source().list(REPO, SINCE, NOW))).toMatchObject({ kind: "unauthorized", status: 401 });

    fakeGitHub(() => Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 }));
    expect(await failure(source().list(REPO, SINCE, NOW))).toMatchObject({ kind: "http", status: 403 });

    fakeGitHub(() => new Response(null, { status: 301, headers: { location: "https://api.github.com/repositories/1/commits" } }));
    expect(await failure(source().list(REPO, SINCE, NOW))).toMatchObject({ kind: "moved", status: 301 });

    fakeGitHub(() => new Response("<html>", { status: 200 }));
    expect(await failure(source().list(REPO, SINCE, NOW))).toMatchObject({ kind: "bad_response" });
  });

  it("times out a request, and starts none once the deadline has passed", async () => {
    const calls = fakeGitHub(() => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")));
    expect(await failure(source().list(REPO, SINCE, NOW))).toMatchObject({ kind: "timeout" });
    expect(calls).toHaveLength(4);

    const none = fakeGitHub();
    expect(await failure(source({ deadline: NOW }).list(REPO, SINCE, NOW))).toMatchObject({ kind: "timeout" });
    expect(none).toHaveLength(0);
  });

  it("keeps what it read when a list times out", async () => {
    fakeGitHub((path) => (path === "releases" ? Promise.reject(new DOMException("The operation timed out.", "TimeoutError")) : undefined));
    const { candidates, partial } = await source().list(REPO, SINCE, NOW);
    expect(partial).toBe(true);
    expect(candidates.map(({ ref }) => ref)).toEqual(["PR #48", "commit 3f9a2c1"]);
  });

  it("stops at its call budget and returns what it read as partial", async () => {
    const calls = fakeGitHub();
    const gitHub = source();
    for (let i = 0; i < MAX_CALLS - 4; i += 1) await gitHub.files(REPO, { repo: REPO, kind: "pr", ref: "PR #48", title: "", description: "", url: "", at: before(6), prNumber: 48, files: null });
    const { candidates, partial } = await gitHub.list(REPO, SINCE, NOW);
    expect(calls).toHaveLength(MAX_CALLS);
    expect(partial).toBe(true);
    // The deployments' statuses were the 21st and 22nd calls, so PR #48 isn't known to be deployed.
    expect(candidates.map(({ kind, ref }) => `${kind} ${ref}`)).toEqual(["pr PR #48", "commit commit 3f9a2c1", "release v1.8.0"]);
    const error = await failure(gitHub.list(REPO, SINCE, NOW));
    expect(error.kind).toBe("budget");
    expect(calls).toHaveLength(MAX_CALLS);
  });

  it("refuses a repository name GitHub wouldn't allow before any request", async () => {
    const calls = fakeGitHub();
    for (const repo of ["acme", "acme/checkout/../../user", "acme/..", "acme/check out", `${TOKEN}/x y`]) {
      expect(await failure(source().list(repo, SINCE, NOW))).toMatchObject({ kind: "not_found" });
    }
    expect(calls).toHaveLength(0);
  });
});
