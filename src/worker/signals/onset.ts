/**
 * Onset, recovery and impact, found in code from a Worker's per-minute series (#19, plan 1.3).
 * Pure: no I/O and no clock. Every time is an ISO minute; buckets are dense (fillMinutes).
 *
 * - A quiet minute (fewer than MIN_REQUESTS requests) neither starts a run nor breaks one.
 * - The baseline at minute i pools Σfailed ÷ Σrequests over the active minutes in
 *   [i − BASELINE_MIN − BASELINE_GAP_MIN, i − BASELINE_GAP_MIN), and needs MIN_BASELINE_ACTIVE of
 *   them; otherwise it is unknown and the minute can't start a run.
 * - Elevated: requests ≥ MIN_REQUESTS, failed ≥ MIN_FAILED, and rate ≥ max(baseline × REL_RISE,
 *   baseline + ABS_RISE).
 * - Recovery: RECOVERY_MIN consecutive active minutes at rate ≤ max(baseline × RECOVERY_REL,
 *   baseline + RECOVERY_ABS) with requests ≥ TRAFFIC_FLOOR × the baseline's median; traffic at
 *   zero never counts.
 */
import type { Baseline, ImpactResult, MinuteBucket, OnsetResult, RecoveryResult } from "./types";

export const ONSET = {
  /** How far before the anchor the read window starts, with no onset known. */
  WINDOW_BEFORE_MIN: 120,
  BASELINE_MIN: 30,
  BASELINE_GAP_MIN: 5,
  MIN_BASELINE_ACTIVE: 10,
  /** Requests below which a minute is quiet. */
  MIN_REQUESTS: 10,
  MIN_FAILED: 3,
  ABS_RISE: 0.02,
  REL_RISE: 3,
  /** Consecutive elevated active minutes that make an onset (and a relapse). */
  RUN_MIN: 3,
  /** Consecutive active minutes back at baseline that make a recovery. */
  RECOVERY_MIN: 5,
  RECOVERY_ABS: 0.005,
  RECOVERY_REL: 1.5,
  /** A recovered minute needs at least this share of the baseline's median requests a minute. */
  TRAFFIC_FLOOR: 0.5,
  /** Freshness lag: the newest minutes, which may still be filling, are never read. */
  LAG_MIN: 2,
  MAX_WINDOW_MIN: 360,
} as const;

/** failed ÷ requests; 0 for a minute without requests. */
export function rate(_b: MinuteBucket): number {
  throw new Error("not built: #19 WP1");
}

/** Every minute in [from, to), missing minutes as zero. */
export function fillMinutes(_buckets: readonly MinuteBucket[], _from: string, _to: string): MinuteBucket[] {
  throw new Error("not built: #19 WP1");
}

/** The baseline at minute index `i`, or null when fewer than MIN_BASELINE_ACTIVE minutes are active. */
export function baselineAt(_buckets: readonly MinuteBucket[], _i: number): Baseline | null {
  throw new Error("not built: #19 WP1");
}

/** Whether a minute is elevated against the baseline rate `base`. */
export function isElevated(_b: MinuteBucket, _base: number): boolean {
  throw new Error("not built: #19 WP1");
}

/** The onset at or after `searchFrom` (window start + 35 min), reading minutes before `end`. */
export function findOnset(_buckets: readonly MinuteBucket[], _options: { searchFrom: string; end: string }): OnsetResult {
  throw new Error("not built: #19 WP1");
}

/**
 * The recovery after an onset, searched from onset + RUN_MIN (or `after`, when later). The stored
 * baseline is used, since the window may no longer reach back before the onset.
 */
export function findRecovery(
  _buckets: readonly MinuteBucket[],
  _options: { onset: string; baselineRate: number; baselineRequestsPerMin: number; after?: string; end: string },
): RecoveryResult {
  throw new Error("not built: #19 WP1");
}

/** A new run of RUN_MIN elevated minutes from recoveredAt + RECOVERY_MIN on: its first minute, or null. */
export function findRelapse(
  _buckets: readonly MinuteBucket[],
  _options: { recoveredAt: string; baselineRate: number; end: string },
): string | null {
  throw new Error("not built: #19 WP1");
}

/** Failed requests, requests, percent affected (1 decimal) and whole minutes over [from, to). */
export function computeImpact(_buckets: readonly MinuteBucket[], _window: { from: string; to: string }): ImpactResult {
  throw new Error("not built: #19 WP1");
}
