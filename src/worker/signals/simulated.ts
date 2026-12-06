/**
 * Simulated Cloudflare (#19, plan 1.9): a fake CloudflareClient that answers each request (by
 * GraphQL operation name, telemetry queryId or REST path) with raw API-shaped JSON, time-shifted
 * and stitched from the recorded segments in fixtures/checkout-5xx.json (CloudflareFixture in
 * types.ts), so the real parsers run
 * on simulated data. Consistent with #17's story: PR #48 is the bad change.
 * - The fault starts at faultAt = floor_minute(startedAt at the first simulated read) − 4 min, so
 *   the onset is 4 minutes before the reported start. It is anchored once (metrics.simulatedFaultAt).
 * - The rollback falls at mitigatedAt when it is set and later than the fault; the fault ends at
 *   rollback + 1 min.
 * - Baseline: 30 requests a minute, 0.1% failing. Fault: /checkout fails 5 or 6 of 12 (45%), so
 *   18.3% overall, on version 42.
 */
import type { Incident } from "../../shared/incident";
import type { CloudflareClient } from "./types";

/** The Worker the stand-in covers: the checkout service's. */
export const SIMULATED_WORKER = "acme-checkout";

/** metrics.simulatedFaultAt when set, otherwise floor_minute(startedAt) − 4 min (ISO). */
export function simulatedFaultAt(_incident: Pick<Incident, "startedAt" | "metrics">): string {
  throw new Error("not built: #19 WP4");
}

/**
 * The fake client. Times are ISO, `now` is epoch milliseconds: nothing after it is answered. The
 * rollback deployment to version 41 is generated at `rollbackAt`.
 */
export function simulatedCloudflare(_options: { faultAt: string; rollbackAt?: string; now: number }): CloudflareClient {
  throw new Error("not built: #19 WP4");
}
