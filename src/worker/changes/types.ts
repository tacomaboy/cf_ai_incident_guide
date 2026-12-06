/**
 * Recent changes (#17): where the Guide looks for what changed before an incident started. A
 * change source only reads; it delivers and provisions nothing, so it isn't a channel. GitHub has
 * a real, GET-only source (github.ts) and a recorded stand-in (fixture.ts).
 */

export type ChangeKind = "pr" | "commit" | "release" | "deploy";

/** One change in a repository, grouped so a PR, its merge commit and its deploy are one. */
export type ChangeCandidate = {
  /** "owner/repo". */
  repo: string;
  /** "deploy" when a production deployment shipped it. */
  kind: ChangeKind;
  /** How people name it: "PR #48", "commit 3f9a2c1", "v1.8.0" or "deploy 3f9a2c1". */
  ref: string;
  title: string;
  description: string;
  url: string;
  /** When it was merged, committed, published or deployed (ISO). */
  at: string;
  sha?: string;
  prNumber?: number;
  /** The earliest successful production deployment of it in the window (ISO). */
  deployedAt?: string;
  environment?: string;
  /** Changed files once fetched; null until then, or when unknown. */
  files: string[] | null;
  /** The files were cut short, so there may be more than are listed. Set only with `files`. */
  filesIncomplete?: true;
  /** From the recorded stand-in history, not a real repository. */
  simulated?: true;
};

/** A merged pull request into the default branch. */
export type RawPull = {
  number: number;
  title: string;
  description: string;
  mergedAt: string;
  mergeCommitSha?: string;
  /** Overrides the GitHub link built from the repo, as the recorded history does. */
  url?: string;
};

/** A commit on the default branch. */
export type RawCommit = {
  sha: string;
  /** The message's first line. */
  title: string;
  /** The rest of the message. */
  description: string;
  at: string;
  /** How many parents it has: 2 or more is a merge commit. */
  parents: number;
  url?: string;
};

/** A published release (not a draft). */
export type RawRelease = {
  tag: string;
  name: string;
  description: string;
  publishedAt: string;
  url?: string;
};

/** A successful production deployment. */
export type RawDeployment = {
  sha: string;
  environment: string;
  /** When it first reported success. */
  succeededAt: string;
  url?: string;
};

/** One repository's changes in the window, normalized the same way by the client and the fixture. */
export type RawChanges = {
  pulls: RawPull[];
  commits: RawCommit[];
  releases: RawRelease[];
  deployments: RawDeployment[];
};

/** A repository a service maps to; `path` narrows a monorepo to the service's folder. */
export type RepoScope = {
  repo: string;
  path?: string;
  /** Mapped to more than one service, so a change in it may not be this service's. */
  shared: boolean;
};

export type ChangeSource = {
  kind: "github" | "simulated";
  /** For details and notices, e.g. "GitHub" or "GitHub (simulated)". */
  label: string;
  /** The repo's changes between `since` and `until` (epoch milliseconds). */
  list(repo: string, since: number, until: number): Promise<{ candidates: ChangeCandidate[]; partial: boolean }>;
  /** A change's files, or null when they can't be read. */
  files(repo: string, change: ChangeCandidate): Promise<ChangeFiles | null>;
};

/** What a source read of a change's files; `complete` is false when more may follow the names. */
export type ChangeFiles = { names: string[]; complete: boolean };

export type GitHubErrorKind =
  | "rate_limited"
  | "unauthorized"
  | "not_found"
  | "moved"
  | "timeout"
  | "budget"
  | "http"
  | "bad_response";

/**
 * Why a GitHub read failed. Its message is written for people and never holds the token, the
 * request headers or the response body.
 */
export class GitHubError extends Error {
  readonly kind: GitHubErrorKind;
  readonly status?: number;
  /** When the rate limit resets (ISO), for rate_limited. */
  readonly resetAt?: string;

  constructor(kind: GitHubErrorKind, message: string, options: { status?: number; resetAt?: string } = {}) {
    super(message);
    this.name = "GitHubError";
    this.kind = kind;
    if (options.status !== undefined) this.status = options.status;
    if (options.resetAt !== undefined) this.resetAt = options.resetAt;
  }
}
