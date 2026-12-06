/**
 * What a metrics read changes in the record (#19): the pure reducer the IncidentAgent applies,
 * the read window, and when to look again. Code never changes the status: a recovery only
 * suggests Monitoring (while investigating or identified) or Resolved (while monitoring).
 *
 * - The onset moves startedAt earlier only, when it is 60 s or more before it; reportedStart keeps
 *   the stated start the first time. detectedAt never changes.
 * - Signals are capped at MAX_SIGNALS, dropping the oldest that aren't onset or recovery.
 * - A resolved incident is returned unchanged.
 */
import type { Incident, Signal } from "../../shared/incident";
import type { CloudflareTarget, DashboardLinks, RawSignalsRead } from "./types";

/** How long a recovery holds while monitoring before the "steady" finding suggests Resolved, in minutes. */
export const STEADY_MIN = { live: 30, demo: 5 } as const;
export const MAX_SIGNALS = 20;

/** The watch's cadence (plan 1.6), in seconds, and its caps. */
export const WATCH = {
  /** Elevated, or recovered without the steady suggestion yet. */
  ACTIVE_S: 60,
  ACTIVE_DEMO_S: 30,
  /** no_spike or already_elevated, until QUIET_FOR_MIN after the open. */
  QUIET_S: 300,
  QUIET_FOR_MIN: 60,
  /** Checks after which the watch stops ("Stopped watching; ask the Guide to check again"). */
  MAX_CHECKS: 240,
  MAX_CHECKS_SIMULATED: 120,
} as const;

/**
 * The record after a read, and the signals it added (each posted once to the feed and channels).
 * `inputs` is metricsInputs(target, incident); no_spike and already_elevated are posted once per inputs.
 */
export function applySignalsRead(
  _incident: Incident,
  _read: RawSignalsRead,
  _context: { now: Date; demo: boolean; inputs: string; target: CloudflareTarget; links: DashboardLinks },
): { incident: Incident; added: Signal[] } {
  throw new Error("not built: #19 WP1");
}

/** Seconds until the next poll, for this.schedule, or null to stop watching. */
export function nextWatchDelay(_incident: Incident, _options: { now: Date; demo: boolean }): number | null {
  throw new Error("not built: #19 WP1");
}

/**
 * The minutes to read: `to` = now − LAG_MIN; `from` = max(to − 360, anchor − 120) with no onset
 * known (anchor = min(startedAt, metrics.reportedStart ?? startedAt)), or max(to − 360, onset − 35)
 * with one. `searchFrom` = from + 35 min.
 */
export function metricsWindow(_incident: Incident, _now: Date): { from: string; to: string; searchFrom: string } {
  throw new Error("not built: #19 WP1");
}
