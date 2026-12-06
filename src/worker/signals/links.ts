/**
 * Dashboard deep links for a Worker (#19, plan 1.7).
 * - Docs-confirmed: https://dash.cloudflare.com/?to=/:account/workers-and-pages, …/observability
 *   (the account's Logs) and …/audit-log.
 * - Best effort, after the 2025 dashboard redesign: https://dash.cloudflare.com/<accountId>/workers/services/view/<worker>/production/metrics
 *   and …/deployments. #20 confirms them through check:cloudflare's printout.
 * - Simulated targets point at the fixture file on GitHub, labelled "(simulated)" where shown.
 */
import type { CloudflareTarget, DashboardLinks } from "./types";

/** The recorded stand-in's fixture, which simulated links point at. */
export const SIMULATED_FIXTURE_URL =
  "https://github.com/tacomaboy/cf_ai_incident_guide/blob/main/src/worker/signals/fixtures/checkout-5xx.json";

export function dashboardLinks(_target: CloudflareTarget): DashboardLinks {
  throw new Error("not built: #19 WP5");
}
