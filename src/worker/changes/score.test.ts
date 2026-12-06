import { describe, expect, it } from "vitest";
import {
  AFTER_FACTOR,
  contentFactor,
  groupCandidates,
  MIN_SCORE,
  proximity,
  rankChanges,
  scanAnchor,
  scopeFactor,
  scoreChange,
  TOP,
} from "./score";
import type { ChangeCandidate, RawChanges, RepoScope } from "./types";

const REPO = "acme/checkout";
const T = Date.parse("2026-12-05T10:00:00.000Z");
const WHOLE: RepoScope = { repo: REPO, shared: false };
const SHA48 = "9c4e7b2a1d3f5e6c7b8a9d0e1f2a3b4c5d6e7f80";

/** An ISO time `minutes` before T (negative: after it). */
const before = (minutes: number) => new Date(T - minutes * 60_000).toISOString();

function candidate(kind: ChangeCandidate["kind"], minutes: number, fields: Partial<ChangeCandidate> = {}): ChangeCandidate {
  return {
    repo: REPO,
    kind,
    ref: `${kind} ${minutes}`,
    title: `A ${kind}`,
    description: "",
    url: `https://github.com/${REPO}/${kind}/${minutes}`,
    at: before(minutes),
    files: null,
    ...fields,
  };
}

const raw = (changes: Partial<RawChanges>): RawChanges => ({ pulls: [], commits: [], releases: [], deployments: [], ...changes });
const score = (change: ChangeCandidate, scope: RepoScope = WHOLE) => scoreChange(change, { anchorMs: T, scope });

describe("groupCandidates", () => {
  const shipped = raw({
    pulls: [{ number: 48, title: "checkout: lower payment provider timeout to 2s", description: "", mergedAt: before(6), mergeCommitSha: SHA48 }],
    commits: [{ sha: SHA48, title: "checkout: lower payment provider timeout to 2s (#48)", description: "", at: before(6), parents: 1 }],
    deployments: [
      { sha: SHA48, environment: "production", succeededAt: before(1) },
      { sha: SHA48, environment: "production", succeededAt: before(2) },
    ],
  });

  it("collapses a PR, its merge commit and its deployment into one deploy with the PR's link", () => {
    const [change, ...rest] = groupCandidates(shipped, REPO);
    expect(rest).toEqual([]);
    expect(change).toMatchObject({
      kind: "deploy",
      ref: "PR #48",
      url: `https://github.com/${REPO}/pull/48`,
      at: before(6),
      deployedAt: before(2),
      environment: "production",
      prNumber: 48,
      sha: SHA48,
    });
  });

  it("scores the seeded change: deployed 2 min before the start", () => {
    const [change] = groupCandidates(shipped, REPO);
    expect(score({ ...change, files: ["src/checkout/payment-client.ts", "wrangler.jsonc"] })).toBe(0.98);
  });

  it("drops merge commits and squash commits of listed PRs, and keeps the rest", () => {
    const changes = groupCandidates(
      raw({
        pulls: [{ number: 47, title: "Update README", description: "", mergedAt: before(25) }],
        commits: [
          { sha: "1111111aaaa", title: "Merge branch 'main'", description: "", at: before(30), parents: 2 },
          { sha: "2222222bbbb", title: "Update README (#47)", description: "", at: before(25), parents: 1 },
          { sha: "3333333cccc", title: "Bump deps (#12)", description: "", at: before(40), parents: 1 },
          { sha: "3f9a2c1dddd", title: "Add cart item count to /health", description: "Counts items.", at: before(50), parents: 1 },
        ],
        releases: [{ tag: "v1.8.0", name: "", description: "", publishedAt: before(180) }],
      }),
      REPO,
    );
    expect(changes.map((change) => [change.kind, change.ref, change.url])).toEqual([
      ["pr", "PR #47", `https://github.com/${REPO}/pull/47`],
      ["commit", "commit 3333333", `https://github.com/${REPO}/commit/3333333cccc`],
      ["commit", "commit 3f9a2c1", `https://github.com/${REPO}/commit/3f9a2c1dddd`],
      ["release", "v1.8.0", `https://github.com/${REPO}/releases/tag/v1.8.0`],
    ]);
    expect(changes[3].title).toBe("v1.8.0");
  });

  it("gives a deployment of an unlisted commit its own change with a unique link", () => {
    const changes = groupCandidates(
      raw({
        deployments: [
          { sha: "ABC1234DEF", environment: "production", succeededAt: before(3) },
          { sha: "abc1234def", environment: "production", succeededAt: before(4) },
          { sha: "fed4321cba", environment: "prod", succeededAt: before(9) },
        ],
      }),
      REPO,
    );
    expect(changes.map((change) => [change.ref, change.title, change.url, change.deployedAt])).toEqual([
      ["deploy abc1234", "Deploy of abc1234 to production", `https://github.com/${REPO}/commit/abc1234def`, before(4)],
      ["deploy fed4321", "Deploy of fed4321 to prod", `https://github.com/${REPO}/commit/fed4321cba`, before(9)],
    ]);
  });

  it("keeps a link the raw change carries", () => {
    const [change] = groupCandidates(
      raw({ pulls: [{ number: 48, title: "t", description: "", mergedAt: before(6), url: "https://example.test/fixture#pr-48" }] }),
      REPO,
    );
    expect(change.url).toBe("https://example.test/fixture#pr-48");
  });
});

describe("scoreChange", () => {
  it.each([
    ["a commit 50 min before", candidate("commit", 50), 0.48],
    ["a docs-only PR 25 min before", candidate("pr", 25, { files: ["README.md"] }), 0.2],
    ["a release 3 h before", candidate("release", 180), 0.23],
    ["a PR 20 h before", candidate("pr", 20 * 60), 0],
    ["a commit 10 min after", candidate("commit", -10), 0.28],
    ["a commit 20 min after", candidate("commit", -20), 0],
  ])("scores %s", (_name, change, expected) => {
    expect(score(change)).toBe(expected);
  });

  it("decays steadily before the start, with a short grace after it", () => {
    for (let minutes = 0; minutes < 24 * 60; minutes += 5) {
      expect(proximity(minutes + 5)).toBeLessThan(proximity(minutes));
    }
    expect(proximity(0)).toBe(1);
    expect(proximity(90)).toBeCloseTo(0.5);
    expect(proximity(-15)).toBe(AFTER_FACTOR);
    expect(proximity(-15.5)).toBe(0);
    expect(proximity(Number.NaN)).toBe(0);
  });

  it("weighs a change by the service's path in a shared repo", () => {
    const scope: RepoScope = { repo: "acme/platform", path: "services/checkout/", shared: true };
    const inside = candidate("pr", 0, { files: ["services/checkout/src/client.ts"] });
    const outside = candidate("pr", 0, { files: ["services/payments/src/client.ts"] });
    expect(scopeFactor(inside, scope)).toBe(1);
    expect(scopeFactor(outside, scope)).toBe(0.25);
    expect(scopeFactor(candidate("pr", 0), scope)).toBe(0.6);
    expect(scopeFactor(candidate("pr", 0, { files: [] }), scope)).toBe(0.6);
    expect(scopeFactor(inside, { repo: "acme/platform", shared: true })).toBe(0.6);
    expect(scopeFactor(outside, WHOLE)).toBe(1);
    expect(scopeFactor(outside, undefined)).toBe(1);
  });

  it("treats a file list cut short as unsure, never as outside the path", () => {
    const scope: RepoScope = { repo: "acme/platform", path: "services/checkout", shared: true };
    const cut = (files: string[]) => candidate("pr", 0, { files, filesIncomplete: true });
    expect(scopeFactor(cut(["services/checkout/src/client.ts"]), scope)).toBe(1);
    expect(scopeFactor(cut(["services/payments/src/client.ts"]), scope)).toBe(0.6);
    expect(scopeFactor(candidate("pr", 0, { files: ["services/payments/src/client.ts"] }), scope)).toBe(0.25);
  });

  it("weighs down a change that only touches docs or tests", () => {
    expect(contentFactor(["docs/setup.md", "src/cart.test.ts", "tests/e2e/flow.ts", "LICENSE"])).toBe(0.3);
    expect(contentFactor(["README.md", "src/cart.ts"])).toBe(1);
    expect(contentFactor([])).toBe(1);
    expect(contentFactor(null)).toBe(1);
    expect(contentFactor(["README.md", "docs/setup.md"], false)).toBe(0.3);
    expect(contentFactor(["README.md", "docs/setup.md"], true)).toBe(1);
  });

  it("keeps a PR merged at the start whose first page of files is all docs but may have more", () => {
    const docs = Array.from({ length: 100 }, (_, i) => `docs/page-${i}.md`);
    const complete = candidate("pr", 0, { files: docs });
    const cut = candidate("pr", 0, { files: docs, filesIncomplete: true });
    expect(score(complete)).toBe(0.24);
    expect(score(cut)).toBe(0.8);
    expect(score(cut)).toBeGreaterThanOrEqual(MIN_SCORE);
    expect(rankChanges([complete, cut], { anchorMs: T, scopes: [WHOLE] }, { min: MIN_SCORE, limit: TOP }).map(({ score }) => score)).toEqual([0.8]);
  });

  it("scores a cut-short list with no path match as unsure, and a complete one as outside", () => {
    const scope: RepoScope = { repo: "acme/platform", path: "services/checkout", shared: true };
    const files = ["services/payments/a.ts"];
    expect(score(candidate("pr", 0, { files, filesIncomplete: true }), scope)).toBe(0.48);
    expect(score(candidate("pr", 0, { files }), scope)).toBe(0.2);
  });
});

describe("rankChanges", () => {
  const ctx = { anchorMs: T, scopes: [WHOLE] };

  it("keeps the top changes at the threshold, best first", () => {
    const changes = [
      candidate("commit", 50),
      candidate("pr", 25, { files: ["README.md"] }),
      candidate("release", 180),
      candidate("deploy", 2),
      candidate("commit", -20),
    ];
    const ranked = rankChanges(changes, ctx, { min: MIN_SCORE, limit: TOP });
    expect(ranked.map(({ change, score }) => [change.kind, score])).toEqual([
      ["deploy", 0.98],
      ["commit", 0.48],
    ]);
  });

  it("breaks exact ties by url, whatever the input order", () => {
    const a = candidate("pr", 10, { url: "https://github.com/acme/checkout/pull/2" });
    const b = candidate("pr", 10, { url: "https://github.com/acme/checkout/pull/1" });
    const c = candidate("pr", -10, { url: "https://github.com/acme/checkout/pull/3" });
    const d = candidate("commit", 10, { url: "https://github.com/acme/checkout/commit/x" });
    const expected = [b.url, a.url, d.url, c.url];
    for (const order of [[a, b, c, d], [d, c, b, a], [b, d, a, c], [c, a, d, b]]) {
      expect(rankChanges(order, ctx, { min: 0, limit: 10 }).map(({ change }) => change.url)).toEqual(expected);
    }
  });

  it("prefers the nearer change on an equal score", () => {
    // Commits 1 and 2 min before the start both round to 0.69.
    const near = candidate("commit", 1, { url: "https://github.com/acme/checkout/commit/z" });
    const far = candidate("commit", 2, { url: "https://github.com/acme/checkout/commit/a" });
    expect(score(near)).toBe(score(far));
    expect(rankChanges([far, near], ctx, { min: 0, limit: 2 }).map(({ change }) => change.url)).toEqual([near.url, far.url]);
  });
});

describe("scanAnchor", () => {
  it("is the incident's start", () => {
    expect(scanAnchor({ startedAt: "2026-12-05T10:00:00.000Z" })).toBe(T);
  });
});
