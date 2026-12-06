/**
 * Cloudflare changes (#19, plan 1.5): a Worker's deployments and the account's audit log, as
 * candidates for the same rankChanges as GitHub's. At most 6 calls a scan:
 * - GET …/workers/scripts/{w}/deployments?since&until&per_page=100, sorted by created_on here;
 * - GET …/versions?per_page=100, for version numbers, sources and times;
 * - up to 2 GET …/versions/{id}, for annotations when the list lacks them;
 * - GET /accounts/{a}/logs/audit?since&before&limit=500&direction=desc, following one cursor at most.
 *
 * A deployment is `kind: "deploy"`, `ref` "deploy <7 hex of the version id>", titled "Deployed
 * version 42 of acme-checkout[ to 10% of traffic][: <workers/message>]", or "Rolled back
 * acme-checkout to version 41" when its version number is lower than the previous deployment's.
 * An audit entry is `kind: "config"`: creates, updates and deletes that succeeded, not views,
 * script uploads, deployments or versions, nor entries naming another Worker. Author emails are
 * never copied. A 403 or 404 from the audit log skips it with a note. `files()` always returns null.
 */
import type { AuditEntry, CloudflareClient, DashboardLinks, Deployment, WorkerVersion } from "../signals/types";
import type { ChangeCandidate, ChangeSource } from "./types";

/** What the pure helpers need to build candidates. */
export type CloudflareChangeContext = {
  worker: string;
  links: DashboardLinks;
  simulated: boolean;
};

export function cloudflareChanges(
  _client: CloudflareClient,
  _target: { worker: string; service: string },
  _links: DashboardLinks,
): ChangeSource {
  throw new Error("not built: #19 WP3");
}

/** Deployments as candidates; a gradual deployment's new version is the one not in the previous deployment. */
export function deploymentCandidates(
  _deployments: readonly Deployment[],
  _versions: readonly WorkerVersion[],
  _context: CloudflareChangeContext,
): ChangeCandidate[] {
  throw new Error("not built: #19 WP3");
}

/** Audit entries as config candidates, at most 20: the Worker's own at scope 1, account or zone ones under "Cloudflare account". */
export function auditCandidates(_entries: readonly AuditEntry[], _context: CloudflareChangeContext): ChangeCandidate[] {
  throw new Error("not built: #19 WP3");
}

/** `next` put back a version numbered lower than `prev`'s. */
export function isRollback(_prev: Deployment, _next: Deployment, _versions: readonly WorkerVersion[]): boolean {
  throw new Error("not built: #19 WP3");
}
