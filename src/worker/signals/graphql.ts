/**
 * Workers analytics over GraphQL (#19): `workersInvocationsAdaptive` at account scope, filtered on
 * `scriptName`. It needs only Account Analytics Read, and works for a workers.dev Worker (no zone).
 * - Series (IncidentGuideSeries): `sum { requests errors }` by `datetimeMinute`, ordered
 *   `datetimeMinute_ASC`, `limit: 5000`, `datetime_geq` / `datetime_lt` filters.
 * - Scope (IncidentGuideScope): one request with aliased `byVersion`, `byColo` and `byStatus`
 *   nodes over the window, with `cpuTimeP50/P99` (and wall time when the schema has it).
 * Unverified fields degrade instead of failing: when the errors name an unknown field, the query
 * is retried once with the documented set, and the reduced set is kept for the isolate's life.
 * What is missing goes into Breakdown.missing.
 */
import type { Breakdown, CloudflareClient, GraphQLFeatures, MetricSeries, ReadWindow } from "./types";

export async function readInvocationSeries(_client: CloudflareClient, _window: ReadWindow): Promise<MetricSeries> {
  throw new Error("not built: #19 WP2");
}

export async function readInvocationScope(
  _client: CloudflareClient,
  _window: ReadWindow,
): Promise<Pick<Breakdown, "versions" | "locations" | "statuses" | "latency" | "missing">> {
  throw new Error("not built: #19 WP2");
}

/** The series query's text; exported for the drift test against scripts/check-cloudflare.mjs. */
export function seriesQuery(_features: GraphQLFeatures): string {
  throw new Error("not built: #19 WP2");
}

/** The scope query's text; exported for the drift test. */
export function scopeQuery(_features: GraphQLFeatures): string {
  throw new Error("not built: #19 WP2");
}
