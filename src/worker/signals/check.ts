/**
 * The I/O for one metrics check (#19), within MAX_CALLS_PER_CHECK calls:
 * - the series from GraphQL, falling back to Workers Logs when GraphQL shows 0 errors in the
 *   window but Logs show 5xx (a Worker that returns a 500 without throwing);
 * - the scope: GraphQL's scope plus Logs' paths and exceptions over [onset hint ?? end − 30, end];
 * - deployments and versions since the onset, for the rollback, when the onset is known and
 *   recovery is in view or the status is monitoring.
 * What it read goes to applySignalsRead (state.ts); this module decides nothing about the record.
 */
import type { Incident } from "../../shared/incident";
import type { CloudflareClient, CloudflareTarget, RawSignalsRead } from "./types";

export async function readSignals(
  _client: CloudflareClient,
  _target: CloudflareTarget,
  _incident: Incident,
  _options: { now: Date; lagMinutes: number },
): Promise<RawSignalsRead> {
  throw new Error("not built: #19 WP11");
}
