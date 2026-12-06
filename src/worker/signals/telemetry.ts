/**
 * Workers Logs (#19): POST …/workers/observability/telemetry/query, the only per-Worker source of
 * the request path and HTTP status on workers.dev.
 * - Series (fallback, plan 1.2): `view: "calculations"`, grouped by `$workers.outcome` (string)
 *   and `$workers.event.response.status` (number); failed means an outcome other than "ok" or a
 *   status of 500 or more. `granularity` is the minutes in the window.
 * - Paths: grouped by `$workers.event.request.path` and status, `chartType: "aggregate"`.
 * - Exceptions: `view: "events"`, `limit: 20`, filtered on `$metadata.error exists`; the top 3
 *   distinct messages, redacted with redactLogText.
 * `$metadata.service eq <worker>` is always the first filter, and `timeframe` is in milliseconds.
 * A `sampleInterval` above 1 marks the numbers sampled.
 */
import type { Breakdown, CloudflareClient, MetricSeries, ReadWindow, TelemetryQueryBody } from "./types";

export async function readLogSeries(_client: CloudflareClient, _window: ReadWindow): Promise<MetricSeries> {
  throw new Error("not built: #19 WP2");
}

export async function readLogScope(
  _client: CloudflareClient,
  _window: ReadWindow,
): Promise<Pick<Breakdown, "paths" | "statuses" | "exceptions" | "versions" | "missing">> {
  throw new Error("not built: #19 WP2");
}

/** The series query's body; exported for the drift test against scripts/check-cloudflare.mjs. */
export function seriesBody(_window: ReadWindow): TelemetryQueryBody {
  throw new Error("not built: #19 WP2");
}

export function pathsBody(_window: ReadWindow): TelemetryQueryBody {
  throw new Error("not built: #19 WP2");
}

export function exceptionsBody(_window: ReadWindow): TelemetryQueryBody {
  throw new Error("not built: #19 WP2");
}
