import {
  CloudflareError,
  GRAPHQL_OPERATIONS,
  type Breakdown,
  type CloudflareClient,
  type GraphQLFeatures,
  type GraphQLOperation,
  type InvocationRow,
  type LatencyStat,
  type MetricSeries,
  type MinuteBucket,
  type MissingPart,
  type ReadWindow,
  type ScopeData,
  type SeriesData,
} from "./types";

type Feature = keyof GraphQLFeatures;

const MINUTE_MS = 60_000;
/** The most rows one node returns (its `limit`); a series that reaches it was cut short. */
export const ROW_LIMIT = 5000;
const FILTER = "filter: { scriptName: $script, datetime_geq: $start, datetime_lt: $end }";
/** The feature each optional field name (as GraphQL errors name it) belongs to. */
const OPTIONAL_FIELDS = new Map<string, Feature>([
  ["datetimeMinute", "datetimeMinute"],
  ["datetimeMinute_ASC", "datetimeMinute"],
  ["scriptVersion", "scriptVersion"],
  ["coloCode", "coloCode"],
  ["wallTimeP50", "wallTime"],
  ["wallTimeP99", "wallTime"],
  ["avg", "sampleInterval"],
  ["sampleInterval", "sampleInterval"],
]);
/** What the schema accepted so far in this isolate; a field it refused by name stays off. */
let features: GraphQLFeatures = { datetimeMinute: true, scriptVersion: true, coloCode: true, wallTime: true, sampleInterval: true };

function analyticsQuery(operation: GraphQLOperation, nodes: string[]): string {
  return `query ${operation}($accountTag: string!, $script: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      ${nodes.join("\n      ")}
    }
  }
}`;
}

/** The series query's text is shared with the script drift test. */
export function seriesQuery({ datetimeMinute, sampleInterval }: GraphQLFeatures): string {
  const time = datetimeMinute ? "datetimeMinute" : "datetime";
  return analyticsQuery(GRAPHQL_OPERATIONS.series, [
    `workersInvocationsAdaptive(limit: 5000, ${FILTER}, orderBy: [${time}_ASC]) {
        sum { requests errors }${sampleInterval ? "\n        avg { sampleInterval }" : ""}
        dimensions { ${time} }
      }`,
  ]);
}

/** Window-wide quantiles must come from an ungrouped node. */
export function scopeQuery({ scriptVersion, coloCode, wallTime }: GraphQLFeatures): string {
  const grouped = (alias: string, dimension: string) =>
    `${alias}: workersInvocationsAdaptive(limit: 5000, ${FILTER}) {
        sum { requests errors }
        dimensions { ${dimension} }
      }`;
  const nodes = [];
  if (scriptVersion) nodes.push(grouped("byVersion", "scriptVersion"));
  if (coloCode) nodes.push(grouped("byColo", "coloCode"));
  nodes.push(grouped("byStatus", "status"));
  nodes.push(`overall: workersInvocationsAdaptive(limit: 1, ${FILTER}) {
        quantiles { cpuTimeP50 cpuTimeP99${wallTime ? " wallTimeP50 wallTimeP99" : ""} }
      }`);
  return analyticsQuery(GRAPHQL_OPERATIONS.scope, nodes);
}

/**
 * The optional features to leave out of the retry after `error`, or undefined to rethrow it. A
 * GraphQL error naming optional fields leaves out just those. One naming no field leaves out every
 * optional field still on except `keep` (so the retry may be the same query). One naming only
 * other fields, or any other error, is rethrown.
 */
function refusedFeatures(
  selected: GraphQLFeatures,
  error: unknown,
  keep: readonly Feature[],
): { off: Feature[]; named: boolean } | undefined {
  // `fields` is set only when Cloudflare's GraphQL answered with errors.
  if (!(error instanceof CloudflareError) || error.kind !== "query" || !error.fields) return undefined;
  const on = (Object.keys(selected) as Feature[]).filter((feature) => selected[feature]);
  if (!error.fields.length) return { off: on.filter((feature) => !keep.includes(feature)), named: false };
  const named = new Set(error.fields.flatMap((field) => OPTIONAL_FIELDS.get(field) ?? []));
  const off = on.filter((feature) => named.has(feature));
  return off.length ? { off, named: true } : undefined;
}

function without(selected: GraphQLFeatures, off: readonly Feature[]): GraphQLFeatures {
  return { ...selected, ...Object.fromEntries(off.map((feature) => [feature, false])) };
}

/**
 * A query with the features the schema has accepted, and at most one retry when the schema
 * refuses optional fields. Fields the errors named stay off for this isolate. Errors that name no
 * field may have nothing to do with the schema (a passing fault, a limit sent as a GraphQL
 * error), so that retry drops the optional fields other than `keep` for this read only: a working
 * documented query wouldn't show the full one was refused.
 */
async function readAnalytics<T>(
  client: CloudflareClient,
  { worker, from, to }: ReadWindow,
  operation: GraphQLOperation,
  query: (fields: GraphQLFeatures) => string,
  keep: readonly Feature[] = [],
): Promise<T> {
  const variables = { accountTag: client.accountId, script: worker, start: from, end: to };
  const selected = features;
  try {
    return await client.graphql<T>(operation, query(selected), variables);
  } catch (error) {
    const refused = refusedFeatures(selected, error, keep);
    if (!refused) throw error;
    const { off, named } = refused;
    // Another read may have turned other fields off meanwhile; they stay off.
    const retry = without(features, off);
    if (named) features = retry;
    return client.graphql<T>(operation, query(retry), variables);
  }
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function counts(row: InvocationRow): { requests: number; failed: number } | undefined {
  const { requests, errors } = row?.sum ?? {};
  if (nonnegative(requests) && nonnegative(errors)) return { requests, failed: errors };
}

/**
 * The per-minute series. An error naming no field keeps `datetimeMinute` on the retry: nothing
 * says the schema refused it, and `datetime` rows are per second, so the row limit would cut the
 * window short. A series that reaches the row limit (oldest first, so its newest minutes are
 * missing) is thrown, never returned as complete: check.ts then reads Workers Logs.
 */
export async function readInvocationSeries(client: CloudflareClient, window: ReadWindow): Promise<MetricSeries> {
  const data = await readAnalytics<SeriesData>(client, window, GRAPHQL_OPERATIONS.series, seriesQuery, ["datetimeMinute"]);
  const rows = data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
  if (Array.isArray(rows) && rows.length >= ROW_LIMIT) {
    throw new CloudflareError("bad_response", "Cloudflare returned its 5,000-row limit, so the newest minutes were cut off.");
  }
  const from = Date.parse(window.from);
  const to = Date.parse(window.to);
  const minutes = new Map<number, MinuteBucket>();
  let sampled = false;
  for (const row of Array.isArray(rows) ? rows : []) {
    const dimensions = row?.dimensions;
    const time = dimensions?.datetimeMinute ?? dimensions?.datetime;
    const at = typeof time === "string" ? Date.parse(time) : Number.NaN;
    const total = counts(row);
    if (!total || !(at >= from && at < to)) continue;
    if (nonnegative(row.avg?.sampleInterval) && row.avg.sampleInterval > 1) sampled = true;
    const start = Math.floor(at / MINUTE_MS) * MINUTE_MS;
    const bucket = minutes.get(start) ?? { minute: new Date(start).toISOString(), requests: 0, failed: 0 };
    bucket.requests += total.requests;
    bucket.failed += total.failed;
    minutes.set(start, bucket);
  }
  const buckets = [...minutes.values()].sort((a, b) => a.minute.localeCompare(b.minute));
  return { ...window, source: "metrics", buckets, sampled };
}

type ScopeAccount = ScopeData["viewer"]["accounts"][number];

function groupCounts(rows: InvocationRow[] | undefined, dimension: "scriptVersion" | "coloCode" | "status") {
  const countsByGroup = new Map<string, { requests: number; failed: number }>();
  for (const row of Array.isArray(rows) ? rows : []) {
    const group = row?.dimensions?.[dimension];
    const total = counts(row);
    if (typeof group !== "string" || !group || !total) continue;
    const previous = countsByGroup.get(group) ?? { requests: 0, failed: 0 };
    previous.requests += total.requests;
    previous.failed += total.failed;
    countsByGroup.set(group, previous);
  }
  return [...countsByGroup.entries()];
}

function latencyFrom(quantiles: InvocationRow["quantiles"]): LatencyStat | undefined {
  if (!quantiles) return undefined;
  const latency: LatencyStat = {};
  // These quantiles are treated as microseconds pending the live check.
  if (nonnegative(quantiles.cpuTimeP50)) latency.cpuP50Ms = quantiles.cpuTimeP50 / 1000;
  if (nonnegative(quantiles.cpuTimeP99)) latency.cpuP99Ms = quantiles.cpuTimeP99 / 1000;
  if (nonnegative(quantiles.wallTimeP50)) latency.wallP50Ms = quantiles.wallTimeP50 / 1000;
  if (nonnegative(quantiles.wallTimeP99)) latency.wallP99Ms = quantiles.wallTimeP99 / 1000;
  return Object.keys(latency).length ? latency : undefined;
}

export async function readInvocationScope(
  client: CloudflareClient,
  window: ReadWindow,
): Promise<Pick<Breakdown, "versions" | "locations" | "statuses" | "latency" | "missing">> {
  const data = await readAnalytics<ScopeData>(client, window, GRAPHQL_OPERATIONS.scope, scopeQuery);
  const account: ScopeAccount | undefined = data?.viewer?.accounts?.[0];
  const versions = groupCounts(account?.byVersion, "scriptVersion").map(([id, total]) => ({ id, ...total }));
  const locations = groupCounts(account?.byColo, "coloCode").map(([colo, total]) => ({ colo, ...total }));
  const statuses = groupCounts(account?.byStatus, "status").map(([status, { requests }]) => ({
    status,
    requests,
    source: "metrics" as const,
  }));
  const statusRows = account?.byStatus;
  const singleStatus = Array.isArray(statusRows) && statusRows.length === 1 ? statusRows[0]?.quantiles : undefined;
  const latency = latencyFrom(account?.overall?.[0]?.quantiles) ?? latencyFrom(singleStatus);
  // A node that came back as an empty list was read: the window had no traffic. Only a node that
  // is absent (refused or not asked for) or whose rows couldn't be used is missing.
  const unread = (rows: unknown, used: number) => !Array.isArray(rows) || (rows.length > 0 && used === 0);
  const missing: MissingPart[] = [];
  if (unread(account?.byVersion, versions.length)) missing.push("versions");
  if (unread(account?.byColo, locations.length)) missing.push("locations");
  if (unread(account?.byStatus, statuses.length)) missing.push("statuses");
  const cpu = latency?.cpuP50Ms !== undefined && latency.cpuP99Ms !== undefined;
  if (!cpu && (latency || unread(account?.overall, 0))) missing.push("latency");
  if (latency && (latency.wallP50Ms === undefined || latency.wallP99Ms === undefined)) missing.push("wall time");
  return { versions, locations, statuses, ...(latency ? { latency } : {}), missing };
}
