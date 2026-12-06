/**
 * Grouping a repository's raw changes into candidates, and ranking them by how likely they are to
 * be worth a look for an incident. Code computes every score: the model only writes the one-line
 * reason. The score is never shown; it would read as a probability (see "Recent changes" in
 * docs/DESIGN.md).
 *
 * score = proximity × kind × service scope × content, rounded to 2 places:
 * - proximity halves every HALF_LIFE_MIN minutes before the start. A change that landed up to
 *   AFTER_GRACE_MIN minutes after a reported start still counts a little, since reported starts
 *   are approximate; later ones, such as fixes, get nothing.
 * - kind: a production deploy weighs most, then a release, a PR and a lone commit.
 * - service scope: a change outside the service's folder in a shared repo weighs little.
 * - content: a change that only touches docs or tests weighs little.
 * A file list cut short (filesIncomplete) can show that a change touches the service's folder or
 * a non-docs file, but never that it doesn't: the files left unread could say otherwise.
 */
import type { Incident } from "../../shared/incident";
import type { ChangeCandidate, ChangeKind, RawChanges, RepoScope } from "./types";

export const HALF_LIFE_MIN = 90;
export const AFTER_GRACE_MIN = 15;
export const AFTER_FACTOR = 0.4;
export const KIND_WEIGHT: Record<ChangeKind, number> = { deploy: 1, release: 0.9, config: 0.9, pr: 0.8, commit: 0.7 };
/** A path-scoped repo's change whose files all fall outside the service's path. */
export const OUTSIDE_PATH_FACTOR = 0.25;
/** A shared or path-scoped repo's change whose files aren't known, or are cut short with none in the path. */
export const UNSURE_SCOPE_FACTOR = 0.6;
export const DOCS_FACTOR = 0.3;
/** The first pass, before files are fetched: the changes worth fetching files for. */
export const PRE_MIN = 0.1;
export const PRE_LIMIT = 5;
/** The second pass, with files: the changes kept. */
export const MIN_SCORE = 0.25;
export const TOP = 3;

const DOCS_OR_TESTS = /(^|\/)(docs?|tests?|__tests__)\/|\.(md|mdx|txt|rst)$|\.(test|spec)\.[jt]sx?$|^LICENSE/i;

/**
 * When the incident started, for scoring and the change window. Today that is the record's start;
 * this is the one place that switches to the metric onset once Cloudflare data arrives (#19).
 */
export function scanAnchor(incident: Pick<Incident, "startedAt">): number {
  return Date.parse(incident.startedAt);
}

/**
 * One repository's changes as candidates, a change counted once:
 * - A merge commit (2 or more parents), a PR's merge commit, and a squash commit ending "(#n)"
 *   for a listed PR are dropped: the PR stands for them.
 * - A production deployment of a PR's or commit's SHA makes that change a "deploy" at the
 *   earliest such deployment, keeping its link and ref.
 * - Any other deployment is a change of its own, "deploy abc1234", linked to its commit.
 * Links are built here from the repo, unless the raw change carries its own (the recorded history).
 */
export function groupCandidates(raw: RawChanges, repo: string): ChangeCandidate[] {
  const base = `https://github.com/${repo}`;
  const pulls: ChangeCandidate[] = raw.pulls.map((pull) => ({
    repo,
    kind: "pr",
    ref: `PR #${pull.number}`,
    title: pull.title,
    description: pull.description,
    url: pull.url ?? `${base}/pull/${pull.number}`,
    at: pull.mergedAt,
    ...(pull.mergeCommitSha ? { sha: pull.mergeCommitSha.toLowerCase() } : {}),
    prNumber: pull.number,
    files: null,
  }));
  const numbers = new Set(raw.pulls.map((pull) => pull.number));
  const commits: ChangeCandidate[] = raw.commits
    .filter((commit) => {
      if (commit.parents >= 2) return false;
      if (pulls.some((pull) => pull.sha !== undefined && sameSha(pull.sha, commit.sha))) return false;
      const squashed = /\(#(\d+)\)\s*$/.exec(commit.title)?.[1];
      return squashed === undefined || !numbers.has(Number(squashed));
    })
    .map((commit) => ({
      repo,
      kind: "commit",
      ref: `commit ${shortSha(commit.sha)}`,
      title: commit.title,
      description: commit.description,
      url: commit.url ?? `${base}/commit/${commit.sha}`,
      at: commit.at,
      sha: commit.sha.toLowerCase(),
      files: null,
    }));
  const releases: ChangeCandidate[] = raw.releases.map((release) => ({
    repo,
    kind: "release",
    ref: release.tag,
    title: release.name || release.tag,
    description: release.description,
    url: release.url ?? `${base}/releases/tag/${encodeURIComponent(release.tag)}`,
    at: release.publishedAt,
    files: null,
  }));

  const shipped = [...pulls, ...commits];
  const standalone = new Map<string, ChangeCandidate>();
  for (const deployment of raw.deployments) {
    if (!Number.isFinite(Date.parse(deployment.succeededAt))) continue;
    const target = shipped.find((change) => change.sha !== undefined && sameSha(change.sha, deployment.sha));
    if (target) {
      if (target.deployedAt === undefined || earlier(deployment.succeededAt, target.deployedAt)) {
        target.kind = "deploy";
        target.deployedAt = deployment.succeededAt;
        target.environment = deployment.environment;
      }
      continue;
    }
    const sha = deployment.sha.toLowerCase();
    const seen = standalone.get(sha);
    if (seen && !earlier(deployment.succeededAt, seen.at)) continue;
    standalone.set(sha, {
      repo,
      kind: "deploy",
      ref: `deploy ${shortSha(sha)}`,
      title: `Deploy of ${shortSha(sha)} to ${deployment.environment}`,
      description: "",
      url: deployment.url ?? `${base}/commit/${sha}`,
      at: deployment.succeededAt,
      sha,
      deployedAt: deployment.succeededAt,
      environment: deployment.environment,
      files: null,
    });
  }

  const byUrl = new Map<string, ChangeCandidate>();
  for (const change of [...shipped, ...releases, ...standalone.values()]) {
    if (!byUrl.has(change.url)) byUrl.set(change.url, change);
  }
  return [...byUrl.values()];
}

/** Two SHAs name the same commit: equal, or one a prefix (7 or more characters) of the other. */
function sameSha(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x));
}

function shortSha(sha: string): string {
  return sha.slice(0, 7).toLowerCase();
}

function earlier(a: string, b: string): boolean {
  return Date.parse(a) < Date.parse(b);
}

/** Minutes from when the change landed (its deploy, when it had one) to the anchor; negative after it. */
export function minutesBefore(change: ChangeCandidate, anchorMs: number): number {
  return (anchorMs - Date.parse(change.deployedAt ?? change.at)) / 60_000;
}

export function proximity(minutes: number): number {
  if (!Number.isFinite(minutes)) return 0;
  if (minutes >= 0) return 0.5 ** (minutes / HALF_LIFE_MIN);
  return -minutes <= AFTER_GRACE_MIN ? AFTER_FACTOR : 0;
}

/**
 * How surely the change is the service's: by the repo's mapping and the files it touched. For a
 * path-scoped repo, any listed file under the path gives 1; no file there gives OUTSIDE_PATH_FACTOR
 * only when the list is complete, and UNSURE_SCOPE_FACTOR when it was cut short. A shared repo
 * without a path is unsure whatever the files say.
 */
export function scopeFactor(change: ChangeCandidate, scope: RepoScope | undefined): number {
  const path = scope?.path?.replace(/^\.\//, "").replace(/\/+$/, "");
  const files = change.files && change.files.length > 0 ? change.files : null;
  if (path) {
    if (!files) return UNSURE_SCOPE_FACTOR;
    if (files.some((file) => file === path || file.startsWith(`${path}/`))) return 1;
    return change.filesIncomplete ? UNSURE_SCOPE_FACTOR : OUTSIDE_PATH_FACTOR;
  }
  return scope?.shared ? UNSURE_SCOPE_FACTOR : 1;
}

/**
 * Low for a change whose every file is docs or tests; 1 when the files aren't known or were cut
 * short, since unread files may not be docs.
 */
export function contentFactor(files: string[] | null, incomplete = false): number {
  return !incomplete && files && files.length > 0 && files.every((file) => DOCS_OR_TESTS.test(file)) ? DOCS_FACTOR : 1;
}

export function scoreChange(change: ChangeCandidate, { anchorMs, scope }: { anchorMs: number; scope?: RepoScope }): number {
  const score =
    proximity(minutesBefore(change, anchorMs)) * KIND_WEIGHT[change.kind] * scopeFactor(change, scope) * contentFactor(change.files, change.filesIncomplete === true);
  return Math.round(score * 100) / 100;
}

export type RankedChange = { change: ChangeCandidate; score: number };

/**
 * The candidates scoring `min` or more, best first, at most `limit`. Ties go to the change that
 * landed nearer the start, then by url, so the same input always gives the same list.
 */
export function rankChanges(
  candidates: readonly ChangeCandidate[],
  { anchorMs, scopes }: { anchorMs: number; scopes: readonly RepoScope[] },
  { min, limit }: { min: number; limit: number },
): RankedChange[] {
  const scopeOf = (repo: string) => scopes.find((scope) => scope.repo.toLowerCase() === repo.toLowerCase());
  const nearness = (change: ChangeCandidate) => {
    const minutes = Math.abs(minutesBefore(change, anchorMs));
    return Number.isFinite(minutes) ? minutes : Infinity;
  };
  return candidates
    .map((change) => ({ change, score: scoreChange(change, { anchorMs, scope: scopeOf(change.repo) }) }))
    .filter(({ score }) => score >= min)
    .sort(
      (a, b) =>
        b.score - a.score ||
        nearness(a.change) - nearness(b.change) ||
        (a.change.url < b.change.url ? -1 : a.change.url > b.change.url ? 1 : 0),
    )
    .slice(0, limit);
}
