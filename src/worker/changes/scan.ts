/**
 * One look for recent changes worth a look (#17): list each mapped repository's changes in the
 * window before the start, rank them in code, read the files of the best few to rank again, and
 * ask the model for a one-line reason for changes the record doesn't have yet. The IncidentAgent
 * runs it and merges what it finds into the record (mergeSuspects in src/shared/suspects.ts).
 */
import type { Incident, SuspectedChange } from "../../shared/incident";
import { writeChangeReasons } from "../llm/change-reasons";
import type { ScanPlan } from "./config";
import { simulatedGitHub } from "./fixture";
import { cutShort, githubSource, MAX_CALLS, SCAN_DEADLINE_MS } from "./github";
import { AFTER_GRACE_MIN, MIN_SCORE, PRE_LIMIT, PRE_MIN, rankChanges, scanAnchor, TOP } from "./score";
import type { ChangeCandidate, ChangeSource } from "./types";

export type ScanResult = {
  /** The changes worth a look, best first, as the record stores them. */
  found: SuspectedChange[];
  /**
   * False when the scan ran out of GitHub calls or time, or a list filled its page, so a missing
   * change may just be unread.
   */
  complete: boolean;
  /** How many changes were looked at. */
  checked: number;
  /** One line for the record's status line, e.g. "2 changes worth a look in acme/checkout; top PR #48". */
  detail: string;
};

export type ScanDeps = {
  /** Epoch milliseconds; the end of the window. */
  now: number;
  /** Urls the record already lists: they keep their stored reason, so the model isn't asked again. */
  known: ReadonlySet<string>;
  sourceFor: (plan: ScanPlan, anchorMs: number, now: number) => ChangeSource;
  writeReasons: (env: Env, incident: Incident, changes: readonly ChangeCandidate[]) => Promise<string[]>;
};

/** Real GitHub within the scan's budget, or the recorded history anchored at the start. */
export function defaultSource(plan: ScanPlan, anchorMs: number, now: number): ChangeSource {
  if (plan.source === "github" && plan.token) {
    return githubSource(plan.token, { maxCalls: MAX_CALLS, deadline: now + SCAN_DEADLINE_MS });
  }
  return simulatedGitHub(anchorMs);
}

/**
 * The changes worth a look for `incident` under `plan`. Running out of GitHub calls or time gives
 * a partial result; any other GitHub failure (rate limit, an unreadable or moved repository)
 * throws a GitHubError for the caller to report.
 */
export async function findChanges(
  env: Env,
  incident: Incident,
  plan: ScanPlan,
  deps: Partial<ScanDeps> = {},
): Promise<ScanResult> {
  const { now = Date.now(), known = new Set<string>(), sourceFor = defaultSource, writeReasons = writeChangeReasons } = deps;
  const anchor = scanAnchor(incident);
  const repos = plan.scopes.map((scope) => scope.repo);
  const where = `${joinAnd(repos)}${plan.simulated ? " (simulated)" : ""}`;
  if (!Number.isFinite(anchor)) {
    return { found: [], complete: false, checked: 0, detail: "The incident's start time isn't readable, so no changes were checked" };
  }
  const source = sourceFor(plan, anchor, now);
  const since = anchor - plan.windowHours * 3_600_000;
  // A change that landed later than the grace after the start scores nothing, so the window ends
  // there: a rollback or a fix deployed since can't take the place of the deploy before the start.
  const until = Math.min(now, anchor + AFTER_GRACE_MIN * 60_000);

  const listed = await Promise.allSettled(repos.map((repo) => source.list(repo, since, until)));
  const failed = listed.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
  const other = failed.find((error) => !cutShort(error));
  if (other !== undefined) throw other;
  if (failed.length > 0 && failed.length === listed.length) throw failed[0];
  const candidates = listed.flatMap((result) => (result.status === "fulfilled" ? result.value.candidates : []));
  const partial = failed.length > 0 || listed.some((result) => result.status === "fulfilled" && result.value.partial);

  // First pass without files; then the best few with their files, which can lower a change to
  // docs or outside the service's folder, or raise one in a shared repository.
  const context = { anchorMs: anchor, scopes: plan.scopes };
  const first = rankChanges(candidates, context, { min: PRE_MIN, limit: PRE_LIMIT });
  const enriched = await Promise.all(
    first.map(async ({ change }): Promise<ChangeCandidate> => {
      const read = await source.files(change.repo, change).catch(() => null);
      return { ...change, files: read?.names ?? null, ...(read && !read.complete ? { filesIncomplete: true as const } : {}) };
    }),
  );
  const top = rankChanges(enriched, context, { min: MIN_SCORE, limit: TOP });

  const fresh = top.filter(({ change }) => !known.has(change.url)).map(({ change }) => change);
  const reasons = fresh.length > 0 ? await writeReasons(env, incident, fresh) : [];
  const reasonOf = new Map(fresh.map((change, index) => [change.url, reasons[index] ?? ""]));

  const found = top.map(
    ({ change, score }): SuspectedChange => ({
      source: "github",
      where: change.repo,
      kind: change.kind,
      ref: change.ref,
      title: change.title,
      url: change.url,
      at: change.deployedAt ?? change.at,
      score,
      // A known change gets "", and mergeSuspects keeps the reason the record already has.
      reason: reasonOf.get(change.url) ?? "",
      status: "suspected",
      ...(plan.simulated || change.simulated ? { simulated: true as const } : {}),
    }),
  );

  const summary =
    found.length === 0
      ? `Nothing worth a look in the ${plan.windowHours} h before the start (${candidates.length} checked)`
      : found.length === 1
        ? `1 change worth a look in ${where}: ${found[0]!.ref}`
        : `${found.length} changes worth a look in ${where}; top ${found[0]!.ref}`;
  return {
    found,
    complete: !partial,
    checked: candidates.length,
    detail: partial ? `${summary} (partial: GitHub limit reached)` : summary,
  };
}

/** "a", "a and b", "a, b and c". */
export function joinAnd(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
