import { describe, expect, it, vi } from "vitest";
import { blankIncident } from "../../shared/incident";
import type { ScanPlan } from "./config";
import { simulatedGitHub } from "./fixture";
import { defaultSource, findChanges, type ScanDeps } from "./scan";
import { GitHubError, type ChangeCandidate, type ChangeSource } from "./types";

const T = Date.parse("2026-12-05T10:00:00.000Z");
const NOW = T + 30 * 60_000;
const env = {} as Env;
const incident = { ...blankIncident("incident-7", new Date(T)), service: "checkout" };
const SIMULATED: ScanPlan = {
  source: "simulated",
  service: "checkout",
  scopes: [{ repo: "acme/checkout", shared: false }],
  windowHours: 24,
  simulated: true,
};
const REAL: ScanPlan = {
  source: "github",
  token: "github_pat_TEST",
  service: "checkout",
  scopes: [
    { repo: "acme/checkout", shared: false },
    { repo: "acme/platform", shared: false },
  ],
  windowHours: 24,
  simulated: false,
};

/** Reasons "reason for <ref>", recording each call's refs. */
function stubReasons() {
  const calls: string[][] = [];
  const writeReasons: ScanDeps["writeReasons"] = async (_env, _incident, changes) => {
    calls.push(changes.map((change) => change.ref));
    return changes.map((change) => `reason for ${change.ref}`);
  };
  return { calls, writeReasons };
}

/** The recorded history with its files hidden, as if they couldn't be read. */
function withoutFiles(): ChangeSource {
  const fixture = simulatedGitHub(T);
  return { ...fixture, files: async () => null };
}

function stubSource(list: ChangeSource["list"]): ChangeSource {
  return { kind: "github", label: "GitHub", list, files: async () => null };
}

const change = (fields: Partial<ChangeCandidate>): ChangeCandidate => ({
  repo: "acme/checkout",
  kind: "commit",
  ref: "commit 1234567",
  title: "A change",
  description: "",
  url: "https://github.com/acme/checkout/commit/1234567",
  at: new Date(T - 10 * 60_000).toISOString(),
  sha: "1234567",
  files: null,
  ...fields,
});

describe("findChanges", () => {
  it("finds the seeded deploy and then the health commit in the recorded history", async () => {
    const { calls, writeReasons } = stubReasons();
    const result = await findChanges(env, incident, SIMULATED, { now: NOW, writeReasons });

    expect(result.found).toEqual([
      {
        source: "github",
        where: "acme/checkout",
        kind: "deploy",
        ref: "PR #48",
        title: "checkout: lower payment provider timeout to 2s",
        url: "https://github.com/tacomaboy/cf_ai_incident_guide/blob/main/src/worker/changes/fixture.ts#pr-48",
        at: new Date(T - 2 * 60_000).toISOString(),
        score: 0.98,
        reason: "reason for PR #48",
        status: "suspected",
        simulated: true,
      },
      {
        source: "github",
        where: "acme/checkout",
        kind: "commit",
        ref: "commit 3f9a2c1",
        title: "Add cart item count to /health",
        url: "https://github.com/tacomaboy/cf_ai_incident_guide/blob/main/src/worker/changes/fixture.ts#commit-3f9a2c1",
        at: new Date(T - 50 * 60_000).toISOString(),
        score: 0.48,
        reason: "reason for commit 3f9a2c1",
        status: "suspected",
        simulated: true,
      },
    ]);
    expect(calls).toEqual([["PR #48", "commit 3f9a2c1"]]);
    // The commit 20 minutes after the start is past the window's end, so it isn't checked.
    expect(result).toMatchObject({
      complete: true,
      checked: 5,
      detail: "2 changes worth a look in acme/checkout (simulated); top PR #48",
    });
  });

  it("asks for reasons only for changes the record doesn't list yet", async () => {
    const first = await findChanges(env, incident, SIMULATED, { now: NOW, writeReasons: stubReasons().writeReasons });
    const [deploy, health] = first.found;

    const some = stubReasons();
    const again = await findChanges(env, incident, SIMULATED, { now: NOW, known: new Set([deploy!.url]), writeReasons: some.writeReasons });
    expect(some.calls).toEqual([["commit 3f9a2c1"]]);
    expect(again.found.map((found) => found.reason)).toEqual(["", "reason for commit 3f9a2c1"]);

    const none = stubReasons();
    const known = new Set([deploy!.url, health!.url]);
    const repeat = await findChanges(env, incident, SIMULATED, { now: NOW, known, writeReasons: none.writeReasons });
    expect(none.calls).toEqual([]);
    expect(repeat.found.map((found) => found.reason)).toEqual(["", ""]);
  });

  it("reads files to drop a docs-only PR that timing alone would keep", async () => {
    const withFiles = await findChanges(env, incident, SIMULATED, { now: NOW, writeReasons: stubReasons().writeReasons });
    expect(withFiles.found.map((found) => found.ref)).not.toContain("PR #47");

    const blind = await findChanges(env, incident, SIMULATED, {
      now: NOW,
      writeReasons: stubReasons().writeReasons,
      sourceFor: withoutFiles,
    });
    expect(blind.found.map((found) => `${found.ref} ${found.score}`)).toEqual(["PR #48 0.98", "PR #47 0.66", "commit 3f9a2c1 0.48"]);
  });

  it("keeps a change whose first page of docs files was full, and drops one whose docs list was complete", async () => {
    const pr = change({ kind: "pr", ref: "PR #7", url: "https://github.com/acme/checkout/pull/7", prNumber: 7, at: new Date(T).toISOString() });
    const run = (complete: boolean) =>
      findChanges(env, incident, REAL, {
        now: NOW,
        writeReasons: stubReasons().writeReasons,
        sourceFor: () => ({
          kind: "github",
          label: "GitHub",
          list: async (repo) => ({ candidates: repo === "acme/checkout" ? [pr] : [], partial: false }),
          files: async () => ({ names: ["docs/a.md", "docs/b.md"], complete }),
        }),
      });
    expect((await run(false)).found.map((found) => found.ref)).toEqual(["PR #7"]);
    expect((await run(true)).found).toEqual([]);
  });

  it("lists every mapped repository over the window before the start, up to the grace after it", async () => {
    const list = vi.fn<ChangeSource["list"]>(async (repo) => ({
      candidates: repo === "acme/platform" ? [change({ repo, url: "https://github.com/acme/platform/commit/1234567" })] : [],
      partial: false,
    }));
    const result = await findChanges(env, incident, REAL, { now: NOW, sourceFor: () => stubSource(list), writeReasons: stubReasons().writeReasons });
    // Later changes score nothing, so a rollback or a fix since can't crowd out the deploy before.
    expect(list.mock.calls).toEqual([
      ["acme/checkout", T - 24 * 3_600_000, T + 15 * 60_000],
      ["acme/platform", T - 24 * 3_600_000, T + 15 * 60_000],
    ]);
    // Within the grace, the window ends now.
    const early = vi.fn<ChangeSource["list"]>(async () => ({ candidates: [], partial: false }));
    await findChanges(env, incident, REAL, { now: T + 5 * 60_000, sourceFor: () => stubSource(early) });
    expect(early.mock.calls[0]).toEqual(["acme/checkout", T - 24 * 3_600_000, T + 5 * 60_000]);
    expect(result.found.map((found) => [found.where, found.simulated])).toEqual([["acme/platform", undefined]]);
    expect(result.detail).toBe("1 change worth a look in acme/checkout and acme/platform: commit 1234567");
  });

  it("says when nothing is worth a look", async () => {
    const list = async () => ({ candidates: [change({ at: new Date(T - 23 * 3_600_000).toISOString() })], partial: false });
    const result = await findChanges(env, incident, SIMULATED, { now: NOW, sourceFor: () => stubSource(list) });
    expect(result).toEqual({ found: [], complete: true, checked: 1, detail: "Nothing worth a look in the 24 h before the start (1 checked)" });
  });

  it("marks a scan cut short by GitHub's limits as partial", async () => {
    const partialList = async () => ({ candidates: [change({})], partial: true });
    const partial = await findChanges(env, incident, SIMULATED, {
      now: NOW,
      sourceFor: () => stubSource(partialList),
      writeReasons: stubReasons().writeReasons,
    });
    expect(partial.complete).toBe(false);
    expect(partial.detail).toBe("1 change worth a look in acme/checkout (simulated): commit 1234567 (partial: GitHub limit reached)");

    const oneRepoOutOfCalls = async (repo: string) => {
      if (repo === "acme/platform") throw new GitHubError("budget", "The scan reached its limit of 20 GitHub requests.");
      return { candidates: [], partial: false };
    };
    const cut = await findChanges(env, incident, REAL, { now: NOW, sourceFor: () => stubSource(oneRepoOutOfCalls) });
    expect(cut).toMatchObject({ found: [], complete: false, detail: "Nothing worth a look in the 24 h before the start (0 checked) (partial: GitHub limit reached)" });
  });

  it("leaves other GitHub failures to the caller", async () => {
    const unreadable = async (repo: string) => {
      if (repo === "acme/platform") throw new GitHubError("not_found", "acme/platform isn't readable with this token.");
      return { candidates: [change({})], partial: false };
    };
    await expect(findChanges(env, incident, REAL, { now: NOW, sourceFor: () => stubSource(unreadable) })).rejects.toMatchObject({
      kind: "not_found",
    });

    const timedOut = async () => {
      throw new GitHubError("timeout", "GitHub didn't answer in time.");
    };
    await expect(findChanges(env, incident, REAL, { now: NOW, sourceFor: () => stubSource(timedOut) })).rejects.toMatchObject({
      kind: "timeout",
    });
  });
});

describe("defaultSource", () => {
  it("reads real GitHub with a token, and the recorded history otherwise", () => {
    expect(defaultSource(REAL, T, NOW).kind).toBe("github");
    expect(defaultSource(SIMULATED, T, NOW).kind).toBe("simulated");
  });
});
