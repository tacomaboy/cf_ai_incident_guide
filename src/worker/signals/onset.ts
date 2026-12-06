import type { Baseline, ImpactResult, MinuteBucket, OnsetResult, RecoveryResult } from "./types";

export const ONSET = {
  WINDOW_BEFORE_MIN: 120,
  BASELINE_MIN: 30,
  BASELINE_GAP_MIN: 5,
  MIN_BASELINE_ACTIVE: 10,
  MIN_REQUESTS: 10,
  MIN_FAILED: 3,
  ABS_RISE: 0.02,
  REL_RISE: 3,
  RUN_MIN: 3,
  RECOVERY_MIN: 5,
  RECOVERY_ABS: 0.005,
  RECOVERY_REL: 1.5,
  TRAFFIC_FLOOR: 0.5,
  /** The newest minutes may still be filling. */
  LAG_MIN: 2,
  MAX_WINDOW_MIN: 360,
} as const;

const MINUTE_MS = 60_000;

/** Failed requests divided by requests, or zero without traffic. */
export function rate(bucket: MinuteBucket): number {
  return bucket.requests > 0 ? bucket.failed / bucket.requests : 0;
}

/** Every minute in [from, to), missing minutes as zero. */
export function fillMinutes(buckets: readonly MinuteBucket[], from: string, to: string): MinuteBucket[] {
  const byMinute = new Map(buckets.map((bucket) => [Date.parse(bucket.minute), bucket]));
  const dense: MinuteBucket[] = [];
  const end = Date.parse(to);
  for (let at = Date.parse(from); at < end; at += MINUTE_MS) {
    const minute = new Date(at).toISOString();
    const bucket = byMinute.get(at);
    dense.push({ minute, requests: bucket?.requests ?? 0, failed: bucket?.failed ?? 0 });
  }
  return dense;
}

function active(bucket: MinuteBucket): boolean {
  return bucket.requests >= ONSET.MIN_REQUESTS;
}

function totals(buckets: readonly MinuteBucket[]): Pick<MinuteBucket, "requests" | "failed"> {
  let requests = 0;
  let failed = 0;
  for (const bucket of buckets) {
    requests += bucket.requests;
    failed += bucket.failed;
  }
  return { requests, failed };
}

/** Pool the active minutes in [i - 35, i - 5). */
export function baselineAt(buckets: readonly MinuteBucket[], i: number): Baseline | null {
  const end = Math.max(0, i - ONSET.BASELINE_GAP_MIN);
  const minutes = buckets.slice(Math.max(0, end - ONSET.BASELINE_MIN), end).filter(active);
  if (minutes.length < ONSET.MIN_BASELINE_ACTIVE) return null;

  const { requests, failed } = totals(minutes);
  const traffic = minutes.map((bucket) => bucket.requests).sort((a, b) => a - b);
  const middle = Math.floor(traffic.length / 2);
  const requestsPerMin = (traffic[Math.floor((traffic.length - 1) / 2)] + traffic[middle]) / 2;
  return { rate: failed / requests, requestsPerMin };
}

export function isElevated(bucket: MinuteBucket, base: number): boolean {
  return active(bucket) && bucket.failed >= ONSET.MIN_FAILED &&
    rate(bucket) + Number.EPSILON >= Math.max(base * ONSET.REL_RISE, base + ONSET.ABS_RISE);
}

function peak(buckets: readonly MinuteBucket[]): MinuteBucket {
  return buckets.reduce((highest, bucket) => rate(bucket) > rate(highest) ? bucket : highest);
}

/** A run holds its first baseline through every elevated active minute. */
export function findOnset(buckets: readonly MinuteBucket[], { searchFrom, end }: { searchFrom: string; end: string }): OnsetResult {
  const minutes = buckets.filter((bucket) => bucket.minute < end);
  const activeMinutes = minutes.filter(active);
  if (activeMinutes.length === 0) return { kind: "no_data" };

  let run: { first: MinuteBucket; baseline: Baseline; count: number } | undefined;
  for (const [i, bucket] of minutes.entries()) {
    if (!active(bucket) || bucket.minute < searchFrom) continue;
    const baseline = run?.baseline ?? baselineAt(minutes, i);
    if (baseline && isElevated(bucket, baseline.rate)) {
      run ??= { first: bucket, baseline, count: 0 };
      if (++run.count === ONSET.RUN_MIN) {
        const first = run.first;
        const highest = peak(activeMinutes.filter((minute) => minute.minute >= first.minute));
        return {
          kind: "onset",
          at: first.minute,
          rate: rate(first),
          baselineRate: run.baseline.rate,
          baselineRequestsPerMin: run.baseline.requestsPerMin,
          peakAt: highest.minute,
          peakRate: rate(highest),
        };
      }
    } else {
      run = undefined;
    }
  }

  // A run still open at the end of the read: errors are rising, but too few minutes were read to
  // call it an onset yet (an incident opened within minutes of the first errors).
  if (run) return { kind: "rising", at: run.first.minute, rate: rate(run.first), baselineRate: run.baseline.rate, count: run.count };

  const initial = totals(activeMinutes.slice(0, ONSET.MIN_BASELINE_ACTIVE));
  const initialRate = initial.failed / initial.requests;
  if (activeMinutes.length >= ONSET.MIN_BASELINE_ACTIVE && initialRate >= ONSET.ABS_RISE) {
    return { kind: "already_elevated", at: minutes[0].minute, rate: initialRate };
  }

  const highest = peak(activeMinutes);
  const baseline = baselineAt(minutes, minutes.indexOf(highest)) ?? baselineAt(minutes, minutes.length);
  return { kind: "no_spike", baselineRate: baseline?.rate ?? null, peakAt: highest.minute, peakRate: rate(highest) };
}

/** Recovery needs a full run of minutes with both low errors and returning traffic. */
export function findRecovery(
  buckets: readonly MinuteBucket[],
  { onset, baselineRate, baselineRequestsPerMin, after, end }: {
    onset: string; baselineRate: number; baselineRequestsPerMin: number; after?: string; end: string;
  },
): RecoveryResult {
  const from = Math.max(Date.parse(onset) + ONSET.RUN_MIN * MINUTE_MS, after ? Date.parse(after) : -Infinity);
  const limit = Math.max(baselineRate * ONSET.RECOVERY_REL, baselineRate + ONSET.RECOVERY_ABS);
  const floor = Math.max(ONSET.MIN_REQUESTS, baselineRequestsPerMin * ONSET.TRAFFIC_FLOOR);
  let run: MinuteBucket[] = [];
  let reason: Extract<RecoveryResult, { kind: "not_recovered" }>["reason"] = "pending";

  for (const bucket of buckets) {
    if (Date.parse(bucket.minute) < from) continue;
    if (bucket.minute >= end) break;
    if (bucket.requests < floor) {
      reason = "low_traffic";
    } else if (rate(bucket) > limit + Number.EPSILON) {
      reason = "elevated";
    } else {
      run.push(bucket);
      if (run.length === ONSET.RECOVERY_MIN) {
        const { requests, failed } = totals(run);
        return { kind: "recovered", at: run[0].minute, rate: failed / requests };
      }
      reason = "pending";
      continue;
    }
    run = [];
  }
  return { kind: "not_recovered", reason };
}

/**
 * Where the recovery has held since, for the steady finding: the start of the run of minutes, up
 * to `end`, with traffic at the recovery's floor and errors within its limit (findRecovery's). It
 * is `recoveredAt` while every minute read after the recovery run held; a quiet minute or one
 * over the limit restarts it at the next minute that holds, so traffic going away never counts as
 * holding. Null when the last minute read didn't hold.
 */
export function heldSince(
  buckets: readonly MinuteBucket[],
  { recoveredAt, baselineRate, baselineRequestsPerMin, end }: {
    recoveredAt: string; baselineRate: number; baselineRequestsPerMin: number; end: string;
  },
): string | null {
  const from = Date.parse(recoveredAt) + ONSET.RECOVERY_MIN * MINUTE_MS;
  const limit = Math.max(baselineRate * ONSET.RECOVERY_REL, baselineRate + ONSET.RECOVERY_ABS);
  const floor = Math.max(ONSET.MIN_REQUESTS, baselineRequestsPerMin * ONSET.TRAFFIC_FLOOR);
  let since: string | null = recoveredAt;
  for (const bucket of buckets) {
    if (Date.parse(bucket.minute) < from) continue;
    if (bucket.minute >= end) break;
    if (bucket.requests >= floor && rate(bucket) <= limit + Number.EPSILON) since ??= bucket.minute;
    else since = null;
  }
  return since;
}

/** Relapse detection uses the original baseline after the recovery run. */
export function findRelapse(
  buckets: readonly MinuteBucket[],
  { recoveredAt, baselineRate, end }: { recoveredAt: string; baselineRate: number; end: string },
): string | null {
  const from = Date.parse(recoveredAt) + ONSET.RECOVERY_MIN * MINUTE_MS;
  let first: string | undefined;
  let count = 0;
  for (const bucket of buckets) {
    if (Date.parse(bucket.minute) < from || !active(bucket)) continue;
    if (bucket.minute >= end) break;
    if (isElevated(bucket, baselineRate)) {
      first ??= bucket.minute;
      if (++count === ONSET.RUN_MIN) return first;
    } else {
      first = undefined;
      count = 0;
    }
  }
  return null;
}

/** Count all requests, including quiet minutes, in [from, to). */
export function computeImpact(buckets: readonly MinuteBucket[], { from, to }: { from: string; to: string }): ImpactResult {
  const { requests, failed } = totals(buckets.filter((bucket) => bucket.minute >= from && bucket.minute < to));
  return {
    failedRequests: failed,
    requests,
    percentAffected: requests > 0 ? Math.round(failed / requests * 1_000) / 10 : 0,
    minutes: Math.max(0, Math.floor((Date.parse(to) - Date.parse(from)) / MINUTE_MS)),
    from,
    to,
  };
}
