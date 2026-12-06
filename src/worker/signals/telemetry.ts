import { redactLogText } from "./findings";
import { safePath } from "./paths";
import {
  TELEMETRY_KEYS,
  TELEMETRY_QUERY_IDS,
  type Breakdown,
  type CloudflareClient,
  type ExceptionSample,
  type MetricSeries,
  type MinuteBucket,
  type MissingPart,
  type PathStat,
  type ReadWindow,
  type TelemetryAggregate,
  type TelemetryCalculation,
  type TelemetryEvent,
  type TelemetryFilter,
  type TelemetryQueryBody,
  type TelemetryQueryResponse,
} from "./types";

const MINUTE_MS = 60_000;
const COUNT_ALIAS = "requests";

function timeframe({ from, to }: ReadWindow): TelemetryQueryBody["timeframe"] {
  return { from: Date.parse(from), to: Date.parse(to) };
}

function serviceFilter(worker: string): TelemetryFilter {
  return { key: TELEMETRY_KEYS.service, operation: "eq", type: "string", value: worker };
}

/**
 * Only invocation logs: a count over every row would add each console.log line as a request, and
 * those rows carry the path but no response status.
 */
const INVOCATIONS: TelemetryFilter = { key: TELEMETRY_KEYS.type, operation: "eq", type: "string", value: "cf-worker-event" };

/** Granularity is the number of buckets, so one bucket per minute uses the window length. */
export function seriesBody(window: ReadWindow): TelemetryQueryBody {
  const range = timeframe(window);
  return {
    queryId: TELEMETRY_QUERY_IDS.series,
    dry: true,
    timeframe: range,
    view: "calculations",
    chartType: "timeseries",
    granularity: Math.max(1, Math.ceil((range.to - range.from) / MINUTE_MS)),
    limit: 2000,
    parameters: {
      filters: [serviceFilter(window.worker), INVOCATIONS],
      calculations: [{ operator: "count", alias: COUNT_ALIAS }],
      groupBys: [
        { type: "string", value: TELEMETRY_KEYS.outcome },
        { type: "number", value: TELEMETRY_KEYS.status },
      ],
    },
  };
}

export function pathsBody(window: ReadWindow): TelemetryQueryBody {
  return {
    queryId: TELEMETRY_QUERY_IDS.paths,
    dry: true,
    timeframe: timeframe(window),
    view: "calculations",
    chartType: "aggregate",
    limit: 2000,
    parameters: {
      filters: [serviceFilter(window.worker), INVOCATIONS],
      calculations: [{ operator: "count", alias: COUNT_ALIAS }],
      // The outcome too: a request that threw, or ran out of CPU or memory, has no response status,
      // so only the outcome says it failed (failedRow, as in the series).
      groupBys: [
        { type: "string", value: TELEMETRY_KEYS.path },
        { type: "number", value: TELEMETRY_KEYS.status },
        { type: "string", value: TELEMETRY_KEYS.outcome },
      ],
      orderBy: { value: COUNT_ALIAS, order: "desc" },
    },
  };
}

export function exceptionsBody(window: ReadWindow): TelemetryQueryBody {
  return {
    queryId: TELEMETRY_QUERY_IDS.exceptions,
    dry: true,
    timeframe: timeframe(window),
    view: "events",
    limit: 20,
    parameters: {
      filters: [serviceFilter(window.worker), { key: TELEMETRY_KEYS.error, operation: "exists", type: "string" }],
    },
  };
}

function calculation(response: TelemetryQueryResponse): TelemetryCalculation | undefined {
  const values = response?.result?.calculations;
  if (!Array.isArray(values)) return undefined;
  return values.find((value) => value?.alias === COUNT_ALIAS) ??
    values.find((value) => typeof value?.calculation === "string" && value.calculation.toLowerCase() === "count") ??
    (values.length === 1 ? values[0] : undefined);
}

function group(row: TelemetryAggregate, key: string): unknown {
  return Array.isArray(row?.groups) ? row.groups.find((entry) => entry?.key === key)?.value : undefined;
}

function httpStatus(row: TelemetryAggregate): number | undefined {
  const raw = group(row, TELEMETRY_KEYS.status);
  const status = typeof raw === "string" && /^\d{3}$/.test(raw) ? Number(raw) : raw;
  if (typeof status === "number" && Number.isInteger(status) && status >= 100) return status;
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Cloudflare's count already estimates matched events. */
function matchingEvents(row: TelemetryAggregate): number | undefined {
  if (nonnegative(row?.count)) return row.count;
  if (nonnegative(row?.value)) return row.value;
}

/** Outcomes Cloudflare's metrics count as success: ok, and the client disconnecting. */
const NOT_FAILED = new Set(["ok", "canceled", "responseStreamDisconnected"]);

/**
 * One rule for a failed request, in the series and on a path: an outcome other than success (a
 * thrown request has no response status) or a response status of 500 or more. Undefined when the
 * row has neither, so it can't be counted.
 */
function failedRow(row: TelemetryAggregate): boolean | undefined {
  const outcome = group(row, TELEMETRY_KEYS.outcome);
  const status = httpStatus(row);
  const hasOutcome = typeof outcome === "string" && outcome.length > 0;
  if (!hasOutcome && status === undefined) return undefined;
  return (hasOutcome && !NOT_FAILED.has(outcome)) || (status !== undefined && status >= 500);
}

export async function readLogSeries(client: CloudflareClient, window: ReadWindow): Promise<MetricSeries> {
  const body = seriesBody(window);
  const response = await client.telemetry<TelemetryQueryResponse>("query", body);
  const series = calculation(response)?.series;
  const { from, to } = body.timeframe;
  const minutes = new Map<number, MinuteBucket>();
  let sampled = false;
  for (const slice of Array.isArray(series) ? series : []) {
    const time = slice?.time;
    const at = typeof time === "number" ? time : typeof time === "string" ? Date.parse(time) : Number.NaN;
    if (!(at >= from && at < to) || !Array.isArray(slice?.data)) continue;
    const start = Math.floor(at / MINUTE_MS) * MINUTE_MS;
    const bucket = minutes.get(start) ?? { minute: new Date(start).toISOString(), requests: 0, failed: 0 };
    for (const row of slice.data) {
      const requests = matchingEvents(row);
      const failed = failedRow(row);
      if (requests === undefined || failed === undefined) continue;
      bucket.requests += requests;
      if (failed) bucket.failed += requests;
      if (nonnegative(row.sampleInterval) && row.sampleInterval > 1) sampled = true;
      minutes.set(start, bucket);
    }
  }
  const buckets = [...minutes.values()].sort((a, b) => a.minute.localeCompare(b.minute));
  return { ...window, source: "logs", buckets, sampled };
}

function pathStats(aggregates: TelemetryAggregate[] | undefined) {
  const paths = new Map<string, PathStat>();
  const statuses = new Map<number, number>();
  for (const row of Array.isArray(aggregates) ? aggregates : []) {
    const requests = matchingEvents(row);
    if (requests === undefined) continue;
    const status = httpStatus(row);
    if (status !== undefined) statuses.set(status, (statuses.get(status) ?? 0) + requests);
    // Anyone can send a request path, and it can carry an email, an id or a token, so only plain
    // words are kept (safePath). Paths that differ only in the rest count as one.
    const path = safePath(group(row, TELEMETRY_KEYS.path));
    if (!path) continue;
    const stat = paths.get(path) ?? { path, requests: 0, failed: 0 };
    stat.requests += requests;
    if (failedRow(row)) stat.failed += requests;
    paths.set(path, stat);
  }
  return {
    paths: [...paths.values()],
    statuses: [...statuses].map(([status, requests]) => ({ status: String(status), requests, source: "logs" as const })),
  };
}

function exceptionSamples(events: TelemetryEvent[] | undefined): ExceptionSample[] {
  const messages = new Map<string, { count: number; versions: Set<string> }>();
  for (const event of Array.isArray(events) ? events.slice(0, 20) : []) {
    const { error, message } = event?.$metadata ?? {};
    const text = typeof error === "string" && error.trim() ? error : message;
    if (typeof text !== "string" || !text.trim()) continue;
    const redacted = redactLogText(text.trim());
    if (!redacted) continue;
    const sample = messages.get(redacted) ?? { count: 0, versions: new Set<string>() };
    sample.count += 1;
    const version = event?.$workers?.scriptVersion?.id;
    if (typeof version === "string" && version) sample.versions.add(version);
    messages.set(redacted, sample);
  }
  return [...messages].sort((a, b) => b[1].count - a[1].count).slice(0, 3).map(([message, { count, versions }]) => {
    const [versionId] = versions;
    return { message, count, ...(versions.size === 1 ? { versionId } : {}) };
  });
}

export async function readLogScope(
  client: CloudflareClient,
  window: ReadWindow,
): Promise<Pick<Breakdown, "paths" | "statuses" | "exceptions" | "versions" | "missing">> {
  const [pathRead, eventRead] = await Promise.allSettled([
    client.telemetry<TelemetryQueryResponse>("query", pathsBody(window)),
    client.telemetry<TelemetryQueryResponse>("query", exceptionsBody(window)),
  ]);
  if (pathRead.status === "rejected" && eventRead.status === "rejected") throw pathRead.reason;
  const aggregates = pathRead.status === "fulfilled" ? calculation(pathRead.value)?.aggregates : undefined;
  const events = eventRead.status === "fulfilled" ? eventRead.value?.result?.events?.events : undefined;
  const { paths, statuses } = pathStats(aggregates);
  const missing: MissingPart[] = [];
  if (!Array.isArray(aggregates) || (aggregates.length && !paths.length)) missing.push("paths");
  if (!Array.isArray(aggregates) || (aggregates.length && !statuses.length)) missing.push("statuses");
  if (!Array.isArray(events)) missing.push("exceptions");
  // Sampled exception events can name a version but cannot supply version traffic totals.
  return { paths, statuses, exceptions: exceptionSamples(events), versions: [], missing };
}
