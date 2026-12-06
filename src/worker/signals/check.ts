/**
 * The I/O for one metrics check (#19), within the client's call budget (MAX_CALLS_PER_CHECK):
 * 1. the per-minute series from GraphQL Workers analytics (Workers Logs when GraphQL can't be read);
 * 2. the scope, over [onset hint ?? end − 30 min, end]: GraphQL's split by version, location and
 *    invocation status, and Workers Logs' paths, HTTP statuses and exceptions, in parallel;
 * 3. the 5xx-only fallback: when GraphQL counts no invocation errors in the window but the Logs
 *    statuses show HTTP 5xx (a Worker that returns a 500 without throwing), the series is read
 *    from Workers Logs instead;
 * 4. when the onset is known and recovery is in view (the status is monitoring, a mitigation was
 *    stated, the phase is recovered, or the latest minute is back near baseline), the
 *    deployments since the onset, the one before it and the versions, to name a rollback.
 * Only the series is required: anything else that can't be read is noted and the read is marked
 * partial. What it read goes to applySignalsRead (state.ts); this module decides nothing about
 * the record.
 */
import type { Incident } from "../../shared/incident";
import { isRollback } from "../changes/cloudflare";
import { readInvocationScope, readInvocationSeries } from "./graphql";
import { fillMinutes, findOnset, ONSET, rate } from "./onset";
import { metricsWindow } from "./state";
import { readLogScope, readLogSeries } from "./telemetry";
import {
  CloudflareError,
  type Breakdown,
  type CloudflareClient,
  type CloudflareTarget,
  type Deployment,
  type DeploymentsResponse,
  type MetricSeries,
  type RawSignalsRead,
  type ReadWindow,
  type VersionsResponse,
  type WorkerVersion,
} from "./types";

const MINUTE_MS = 60_000;
/** Without an onset, the scope covers the last half hour of the window. */
const SCOPE_FALLBACK_MIN = 30;
const WORKER_PAGE = 100;

export type ReadOptions = {
  now: Date;
  /** Minutes the newest data may still be filling; the window ends this long before now. */
  lagMinutes?: number;
};

export async function readSignals(
  client: CloudflareClient,
  target: CloudflareTarget,
  incident: Incident,
  { now, lagMinutes = ONSET.LAG_MIN }: ReadOptions,
): Promise<RawSignalsRead> {
  const { worker } = target;
  // Another Worker's onset (the service changed since) says nothing about this one.
  const own = !incident.metrics?.worker || incident.metrics.worker === worker;
  const record: Incident = own || !incident.metrics ? incident : { ...incident, metrics: { ...incident.metrics, onset: undefined } };
  const stored = own ? incident.metrics : undefined;
  const lagged = new Date(now.getTime() - (lagMinutes - ONSET.LAG_MIN) * MINUTE_MS);
  const { from, to, searchFrom } = metricsWindow(record, lagged);
  const window: ReadWindow = { worker, from, to };
  const notes: string[] = [];
  let partial = false;

  // 1. The series. GraphQL first; Workers Logs only when GraphQL can't be read at all.
  let series: MetricSeries;
  try {
    series = await readInvocationSeries(client, window);
  } catch (error) {
    try {
      series = await readLogSeries(client, window);
    } catch {
      throw error;
    }
    partial = true;
    notes.push(`${failure("Workers metrics", error)} The series is from Workers Logs.`);
  }

  // 2. The scope, over the incident's part of the window.
  const hint = onsetHint(series, { from, to, searchFrom }, stored?.onset);
  const graphqlFailed = series.source === "metrics" ? series.buckets.reduce((sum, bucket) => sum + bucket.failed, 0) : -1;
  const scopeFrom = scopeStart(hint ?? (graphqlFailed === 0 ? from : undefined), to);
  const scopeWindow: ReadWindow = { worker, from: scopeFrom, to };
  const [graph, logs] = await Promise.allSettled([readInvocationScope(client, scopeWindow), readLogScope(client, scopeWindow)]);
  const breakdown: Breakdown = { from: scopeFrom, to, paths: [], versions: [], locations: [], statuses: [], exceptions: [], missing: [] };
  if (graph.status === "fulfilled") {
    const { versions, locations, statuses, latency, missing } = graph.value;
    breakdown.versions = versions;
    breakdown.locations = locations;
    breakdown.statuses.push(...statuses);
    if (latency) breakdown.latency = latency;
    breakdown.missing.push(...missing);
  } else {
    partial = true;
    breakdown.missing.push("versions", "locations", "latency");
    notes.push(failure("The Workers metrics breakdown", graph.reason));
  }
  if (logs.status === "fulfilled") {
    const { paths, statuses, exceptions, missing } = logs.value;
    breakdown.paths = paths;
    breakdown.statuses.push(...statuses);
    breakdown.exceptions = exceptions;
    breakdown.missing.push(...missing);
  } else {
    partial = true;
    breakdown.missing.push("paths", "exceptions");
    notes.push(failure("Workers Logs", logs.reason));
  }
  breakdown.missing = [...new Set(breakdown.missing)];

  // 3. The 5xx-only fallback. The Logs series counts any non-ok outcome as failed too, so the
  // HTTP statuses are the evidence that responses failed without an invocation error.
  const http5xx = breakdown.statuses.some((status) => status.source === "logs" && Number(status.status) >= 500 && status.requests > 0);
  if (graphqlFailed === 0 && http5xx) {
    try {
      const fromLogs = await readLogSeries(client, window);
      if (fromLogs.buckets.some((bucket) => bucket.failed > 0)) {
        series = { ...fromLogs, sampled: fromLogs.sampled || series.sampled };
        notes.push("Workers metrics counted no invocation errors, but Workers Logs show HTTP 5xx responses, so the series is from Workers Logs.");
      }
    } catch (error) {
      partial = true;
      notes.push(failure("The Workers Logs series", error));
    }
  }

  // 4. The rollback, once the onset is known and recovery is in view.
  let rollback: RawSignalsRead["rollback"];
  const onset = onsetHint(series, { from, to, searchFrom }, stored?.onset);
  if (onset && recoveryInView(series, { from, to, searchFrom }, incident, stored)) {
    try {
      const found = await readRollback(client, worker, onset, now.toISOString());
      rollback = found.rollback;
      if (found.versions.length > 0) {
        const numbers = new Map(found.versions.map((version) => [version.id, version.number]));
        breakdown.versions = breakdown.versions.map((version) =>
          version.number === undefined && Number.isFinite(numbers.get(version.id)) ? { ...version, number: numbers.get(version.id)! } : version,
        );
      }
    } catch (error) {
      partial = true;
      notes.push(failure("Deployments", error));
    }
  }

  return {
    series: { ...series, from, to },
    breakdown,
    ...(rollback ? { rollback } : {}),
    readAt: now.toISOString(),
    partial,
    notes,
  };
}

/** The onset this series shows, or the one already known for this Worker, whichever is earlier. */
function onsetHint(series: MetricSeries, window: { from: string; to: string; searchFrom: string }, known: string | undefined): string | undefined {
  const found = findOnset(fillMinutes(series.buckets, window.from, window.to), { searchFrom: window.searchFrom, end: window.to });
  const fresh = found.kind === "onset" ? found.at : undefined;
  if (fresh && known) return fresh < known ? fresh : known;
  return fresh ?? known;
}

/** [start ?? end − 30 min, end), never longer than the longest window read, and never empty. */
function scopeStart(start: string | undefined, to: string): string {
  const end = Date.parse(to);
  const earliest = end - ONSET.MAX_WINDOW_MIN * MINUTE_MS;
  const at = start ? Date.parse(start) : end - SCOPE_FALLBACK_MIN * MINUTE_MS;
  const from = Math.min(end - MINUTE_MS, Math.max(earliest, Number.isFinite(at) ? at : end - SCOPE_FALLBACK_MIN * MINUTE_MS));
  return new Date(Math.floor(from / MINUTE_MS) * MINUTE_MS).toISOString();
}

/**
 * Whether a rollback is worth looking for: a person says a fix is in (monitoring, or a stated
 * mitigation), the last check found recovery, or the latest active minute is back near baseline.
 */
function recoveryInView(
  series: MetricSeries,
  window: { from: string; to: string; searchFrom: string },
  incident: Incident,
  stored: Incident["metrics"],
): boolean {
  if (incident.status === "monitoring" || incident.mitigatedAt || stored?.phase === "recovered") return true;
  const buckets = fillMinutes(series.buckets, window.from, window.to);
  const found = findOnset(buckets, { searchFrom: window.searchFrom, end: window.to });
  const baseline = stored?.baselineRate ?? (found.kind === "onset" ? found.baselineRate : undefined);
  const latest = buckets.filter((bucket) => bucket.requests >= ONSET.MIN_REQUESTS).at(-1);
  if (baseline === undefined || !latest) return false;
  return rate(latest) <= Math.max(baseline * ONSET.RECOVERY_REL, baseline + ONSET.RECOVERY_ABS) + Number.EPSILON;
}

/**
 * The latest deployment since the onset that rolled back to an older version, compared with the
 * one before it, which may predate the onset (the bad deploy usually does). One call when nothing
 * was deployed since the onset, three otherwise.
 */
async function readRollback(
  client: CloudflareClient,
  worker: string,
  onset: string,
  until: string,
): Promise<{ rollback?: RawSignalsRead["rollback"]; versions: WorkerVersion[] }> {
  const script = `/workers/scripts/${worker}`;
  const after = await client.get<DeploymentsResponse>(`${script}/deployments`, { since: onset, until, per_page: WORKER_PAGE });
  const since = ordered(after.result?.deployments).filter((deployment) => Date.parse(deployment.created_on) >= Date.parse(onset));
  if (since.length === 0) return { versions: [] };
  const [prior, listed] = await Promise.all([
    client.get<DeploymentsResponse>(`${script}/deployments`, {
      until: new Date(Date.parse(onset) - 1).toISOString(),
      per_page: WORKER_PAGE,
    }),
    client.get<VersionsResponse>(`${script}/versions`, { per_page: WORKER_PAGE }),
  ]);
  const versions = (listed.result?.items ?? []).filter((version) => typeof version?.id === "string");
  const before = ordered(prior.result?.deployments).filter((deployment) => Date.parse(deployment.created_on) < Date.parse(onset)).at(-1);
  const chain = before ? [before, ...since] : since;
  let found: Deployment | undefined;
  for (let index = 1; index < chain.length; index++) {
    if (isRollback(chain[index - 1]!, chain[index]!, versions)) found = chain[index];
  }
  const versionId = found?.versions?.[0]?.version_id;
  if (!found || !versionId) return { versions };
  const number = versions.find((version) => version.id === versionId)?.number;
  return {
    rollback: { at: new Date(Date.parse(found.created_on)).toISOString(), versionId, ...(Number.isFinite(number) ? { versionNumber: number } : {}) },
    versions,
  };
}

function ordered(deployments: Deployment[] | undefined): Deployment[] {
  return (Array.isArray(deployments) ? deployments : [])
    .filter((deployment) => Number.isFinite(Date.parse(deployment?.created_on ?? "")))
    .sort((a, b) => Date.parse(a.created_on) - Date.parse(b.created_on));
}

/** A note for what couldn't be read. CloudflareError messages never hold the token or a response body. */
function failure(what: string, error: unknown): string {
  if (error instanceof CloudflareError) return `${what} couldn't be read: ${error.message.replace(/\.$/, "")}.`;
  return `${what} couldn't be read.`;
}
