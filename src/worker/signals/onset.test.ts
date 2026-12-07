import { describe, expect, it } from "vitest";
import { baselineAt, computeImpact, fillMinutes, findOnset, findRecovery, findRelapse, isElevated, rate } from "./onset";
import type { MinuteBucket } from "./types";

const epoch = Date.parse("2026-12-06T22:00:00.000Z");
const at = (minute: number) => new Date(epoch + minute * 60_000).toISOString();
const spike = 40;
const defaultEnd = 70;

function bucket(minute: number, failed = 1, requests = 1000): MinuteBucket {
  return { minute: at(minute), requests, failed };
}

function series(overrides: MinuteBucket[] = []): MinuteBucket[] {
  const custom = new Map(overrides.map((row) => [row.minute, row]));
  return Array.from({ length: defaultEnd }, (_, i) => custom.get(at(i)) ?? bucket(i));
}

const onset = (buckets: MinuteBucket[], end = defaultEnd, from = 35) =>
  findOnset(buckets, { searchFrom: at(from), end: at(end) });

const recovery = (buckets: MinuteBucket[], end = defaultEnd, after?: number) =>
  findRecovery(buckets, {
    onset: at(spike), baselineRate: 0.001, baselineRequestsPerMin: 1000, end: at(end),
    after: after === undefined ? undefined : at(after),
  });

describe("onset", () => {
  it("densifies sparse minutes and excludes the end", () => {
    expect(fillMinutes([bucket(3), bucket(2), bucket(0)], at(0), at(3))).toEqual([
      bucket(0), bucket(1, 0, 0), bucket(2),
    ]);
    expect(rate(bucket(1, 0, 0))).toBe(0);
  });

  it("pools active requests and uses median traffic over the exclusive baseline range", () => {
    const buckets = Array.from({ length: 36 }, (_, i) => bucket(i, 0, 0));
    for (let i = 0; i < 9; i++) buckets[i] = bucket(i, 1, 20);
    buckets[29] = bucket(29, 30, 120);
    buckets[30] = bucket(30, 100, 100);
    expect(baselineAt(buckets, 35)).toEqual({ rate: 39 / 300, requestsPerMin: 20 });
    expect(baselineAt(buckets, 36)).toEqual({ rate: 138 / 380, requestsPerMin: 20 });
    expect(baselineAt(buckets.slice(0, 9), 35)).toBeNull();
  });

  it("reports the baseline and highest active minute on a flat series", () => {
    expect(onset(series([bucket(8, 4, 4)]))).toEqual({
      kind: "no_spike", baselineRate: 0.001, peakAt: at(0), peakRate: 0.001,
    });
  });

  it("finds the first minute of the first qualifying run, including a partial minute", () => {
    expect(onset(series([bucket(40, 60), bucket(41, 182), bucket(42, 181)]))).toEqual({
      kind: "onset", at: at(40), rate: 0.06, baselineRate: 0.001,
      baselineRequestsPerMin: 1000, peakAt: at(41), peakRate: 0.182,
    });
  });

  it("holds the baseline through quiet gaps in a run", () => {
    const quiet = Array.from({ length: 10 }, (_, i) => bucket(i + 41, 0, 0));
    expect(onset(series([bucket(40, 900), ...quiet, bucket(51, 22), bucket(52, 22)]))).toMatchObject({
      kind: "onset", at: at(40), baselineRate: 0.001,
    });
  });

  it("ignores a blip and excludes the freshest minute", () => {
    const buckets = series([bucket(40, 180), bucket(41, 180), bucket(43, 180), bucket(44, 180), bucket(45, 180)]);
    expect(onset(buckets, 45)).toMatchObject({ kind: "rising", at: at(43), count: 2 });
    expect(onset(buckets, 46)).toMatchObject({ kind: "onset", at: at(43) });
    expect(onset(buckets, 46, 44)).toMatchObject({ kind: "rising", at: at(44), count: 2 });
  });

  it("calls errors rising, not a missing spike, while the run reaching the end of the read is too short", () => {
    // An incident opened within minutes of the first errors: two elevated minutes read so far.
    const buckets = series([bucket(43, 180), bucket(44, 180)]);
    expect(onset(buckets, 45)).toEqual({ kind: "rising", at: at(43), rate: 0.18, baselineRate: 0.001, count: 2 });
    // A run that ended before the end of the read was a blip.
    expect(onset(series([bucket(42, 180), bucket(43, 180)]), 45).kind).toBe("no_spike");
  });

  it("requires sufficient baseline traffic to start a run", () => {
    const quiet = Array.from({ length: 39 }, (_, i) => bucket(i, 0, 0));
    expect(onset(series([...quiet, bucket(39, 180), bucket(40, 180), bucket(41, 180)]), 42)).toMatchObject({
      kind: "no_spike", baselineRate: null,
    });
  });

  it("reports already elevated at the earliest minute read, using the pooled threshold", () => {
    const buckets = Array.from({ length: 60 }, (_, i) => i < 3 ? bucket(i, 0, 0) : bucket(i, 20));
    expect(onset(buckets)).toEqual({ kind: "already_elevated", at: at(0), rate: 0.02 });
    expect(onset(buckets, 12).kind).toBe("no_spike");
  });

  it("reports no data when even the busiest minute is quiet", () => {
    expect(onset([bucket(40, 9, 9)])).toEqual({ kind: "no_data" });
  });

  it("requires both the rate and failure count to rise", () => {
    expect(isElevated(bucket(40, 2, 10), 0)).toBe(false);
    expect(isElevated(bucket(40, 59), 0.02)).toBe(false);
    expect(isElevated(bucket(40, 60), 0.02)).toBe(true);
  });
});

describe("recovery and relapse", () => {
  const elevated = [bucket(40, 180), bucket(41, 170), bucket(42, 180)];

  it("returns the beginning of five complete recovery minutes and pools their rate", () => {
    const buckets = series([...elevated, bucket(43, 2, 500), bucket(44, 2, 500)]);
    expect(recovery(buckets, 47)).toEqual({ kind: "not_recovered", reason: "pending" });
    expect(recovery(buckets, 48)).toEqual({ kind: "recovered", at: at(43), rate: 7 / 4000 });
    expect(recovery(buckets, 70, 50)).toMatchObject({ kind: "recovered", at: at(50) });
  });

  it("rejects zero traffic and the minute below the traffic floor", () => {
    const buckets = series([...elevated, bucket(44, 0, 0), bucket(49, 0, 499)]);
    expect(recovery(buckets, 45)).toEqual({ kind: "not_recovered", reason: "low_traffic" });
    expect(recovery(buckets, 54).kind).toBe("not_recovered");
    expect(recovery(buckets, 55)).toMatchObject({ kind: "recovered", at: at(50) });
  });

  it("finds a confirmed relapse from the end of the recovery run", () => {
    const buckets = series([...elevated, bucket(48, 180), bucket(49, 0, 0), bucket(50, 180), bucket(51, 180)]);
    expect(findRelapse(buckets, { recoveredAt: at(43), baselineRate: 0.001, end: at(51) })).toBeNull();
    expect(findRelapse(buckets, { recoveredAt: at(43), baselineRate: 0.001, end: at(52) })).toBe(at(48));
  });
});

describe("computeImpact", () => {
  it("sums quiet and active minutes, rounds once and excludes the end", () => {
    expect(computeImpact([bucket(0), bucket(1, 18, 100), bucket(2, 1, 7), bucket(4, 500)], { from: at(1), to: at(4) })).toEqual({
      failedRequests: 19, requests: 107, percentAffected: 17.8, minutes: 3, from: at(1), to: at(4),
    });
    expect(computeImpact([], { from: at(1), to: at(2) })).toMatchObject({ percentAffected: 0, minutes: 1 });
  });
});
