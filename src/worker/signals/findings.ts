/**
 * The texts of the metrics findings (#19), written by code with their numbers, since reviewers
 * can't open the dashboard. Times are absolute, in the incident's time zone. Every text names the
 * Worker and the window, because no dashboard time-range parameter is confirmed. Exception
 * messages from Workers Logs are untrusted: redacted, capped, escaped and labelled.
 *
 * Onset: "Errors on acme-checkout rose from 0.1% to 18.2% at 14:01 PST (Workers metrics).
 * Failing: /checkout, 45% of its requests (97% of failures); version 7f3a9c1 carries 100% of
 * failures. Start time moved from 14:05 to 14:01."
 *
 * The summary functions' inputs are WP1's to shape: only state.ts calls them.
 */
import type { Incident, Signal, Status } from "../../shared/incident";
import type { Breakdown, ImpactResult, OnsetFound, OnsetResult, RawSignalsRead } from "./types";

/** What every summary names. */
export type SummaryContext = {
  worker: string;
  /** The incident's IANA time zone; UTC when unset. */
  timeZone?: string;
  source: "metrics" | "logs";
  simulated: boolean;
};

/** A rate as a percentage with 1 decimal: 0.1823 gives "18.2%"; a tiny positive rate gives "<0.1%". */
export function percent(_rate: number): string {
  throw new Error("not built: #19 WP1");
}

/** A clock time in the time zone, e.g. "14:01 PST". */
export function clock(_iso: string, _timeZone?: string): string {
  throw new Error("not built: #19 WP1");
}

export function onsetSummary(
  _context: SummaryContext,
  _input: {
    onset: OnsetFound;
    breakdown: Breakdown;
    /** The start moved earlier to the onset. */
    startMoved?: { from: string; to: string };
    /** The onset is later than a stated start, which stays. */
    statedStart?: string;
  },
): string {
  throw new Error("not built: #19 WP1");
}

/** Ends with the status-dependent suggestion: Monitoring while investigating or identified, Resolved while monitoring. */
export function recoverySummary(
  _context: SummaryContext,
  _input: {
    recoveredAt: string;
    baselineRate: number;
    peakRate: number;
    peakAt: string;
    impact: ImpactResult;
    rollback?: RawSignalsRead["rollback"];
    status: Status;
  },
): string {
  throw new Error("not built: #19 WP1");
}

export function relapseSummary(
  _context: SummaryContext,
  _input: { at: string; rate: number; baselineRate: number; recoveredAt: string },
): string {
  throw new Error("not built: #19 WP1");
}

/** States the baseline and the highest minute. */
export function noSpikeSummary(
  _context: SummaryContext,
  _result: Extract<OnsetResult, { kind: "no_spike" }>,
  _window: { from: string; to: string },
): string {
  throw new Error("not built: #19 WP1");
}

/** "Already elevated at HH:MM, the earliest minute read"; the start isn't moved. */
export function alreadyElevatedSummary(_context: SummaryContext, _result: Extract<OnsetResult, { kind: "already_elevated" }>): string {
  throw new Error("not built: #19 WP1");
}

/** Suggests Resolved, with the numbers, once the recovery has held for STEADY_MIN while monitoring. */
export function steadySummary(
  _context: SummaryContext,
  _input: { recoveredAt: string; minutes: number; currentRate: number; baselineRate: number; impact?: ImpactResult },
): string {
  throw new Error("not built: #19 WP1");
}

/** The feed notice for a new signal: the escaped summary plus Markdown links ("[Metrics](…) · [Logs](…)"), https only. */
export function signalNotice(_signal: Signal): string {
  throw new Error("not built: #19 WP1");
}

/** What query_metrics answers from the record: the phase, the numbers and when they were read. */
export function metricsAnswer(_incident: Incident): string {
  throw new Error("not built: #19 WP1");
}

/** Untrusted log text made safe to show: emails, IPv4/IPv6 addresses, UUIDs and runs of 6+ digits redacted, capped at 120 characters. */
export function redactLogText(_text: string): string {
  throw new Error("not built: #19 WP1");
}
