import { describe, expect, it } from "vitest";
import { blankIncident } from "../../shared/incident";
import type { Incident, MetricsCheck, Signal } from "../../shared/incident";
import { applySignalsRead, MAX_SIGNALS, metricsWindow, nextWatchDelay } from "./state";
import type { DashboardLinks, RawSignalsRead, SimulatedCloudflareTarget } from "./types";

const epoch = Date.parse("2026-12-06T21:00:00Z");
const at = (minutes: number) => new Date(epoch + minutes * 60_000).toISOString();
const target: SimulatedCloudflareTarget = { source: "simulated", worker: "acme-checkout", service: "checkout" };
const links: DashboardLinks = {
  metrics: "https://example.test/metrics", logs: "https://example.test/logs",
  deployments: "https://example.test/deployments", auditLog: "", workers: "",
};
const context = { target, links, inputs: "checkout-window", now: new Date(at(66)), demo: false };

function incident(patch: Partial<Incident> = {}): Incident {
  return {
    ...blankIncident("test", new Date(at(60))),
    startedAt: at(45), detectedAt: at(60), timeZone: "America/Los_Angeles", ...patch,
  };
}

function read(failed: (minute: number) => number, from = 0, to = 64): RawSignalsRead {
  return {
    series: {
      worker: target.worker, source: "metrics", from: at(from), to: at(to), sampled: false,
      buckets: Array.from({ length: to - from }, (_, i) => ({ minute: at(from + i), requests: 1000, failed: failed(from + i) })),
    },
    breakdown: {
      from: at(40), to: at(to), paths: [], versions: [], statuses: [], locations: [], exceptions: [], missing: [],
    },
    readAt: at(to + 2), partial: false, notes: [],
  };
}

const spike = (i: number) => i >= 40 ? 183 : 1;
const recovered = (i: number) => i >= 40 && i < 50 ? 183 : 1;
const relapse = (i: number) => i >= 55 ? 220 : recovered(i);

describe("applySignalsRead", () => {
  it("moves startedAt earlier, preserves detection and the fault anchor, and publishes once", () => {
    const raw = read(spike);
    raw.breakdown.paths = [4, 1, 3, 2].map((failed) => ({ path: `/path/${failed}`, requests: 20, failed }));
    raw.breakdown.versions = [4, 6, 2, 3, 1, 5].map((failed) => ({ id: `version-${failed}`, requests: 20, failed }));
    const original = incident({ metrics: { status: "running", at: at(64), detail: "", checks: 2, simulatedFaultAt: at(40) } });
    const first = applySignalsRead(original, raw, context);
    expect(first.incident).toMatchObject({
      startedAt: at(40), detectedAt: at(60), status: "investigating",
      metrics: {
        status: "done", at: at(66), phase: "elevated", checks: 3, worker: target.worker,
        inputs: context.inputs, simulated: true, simulatedFaultAt: at(40), reportedStart: at(45),
        onset: at(40), baselineRate: 0.001, baselineRequestsPerMin: 1000, currentRate: 0.183, peakRate: 0.183,
      },
      impactMetrics: { from: at(40), to: at(64), failedRequests: 4392, requests: 24000, percentAffected: 18.3, minutes: 24 },
      timeline: [{ kind: "finding", at: at(40), source: "cloudflare" }],
    });
    expect(original.startedAt).toBe(at(45));
    expect(original.timeline).toEqual([]);
    expect(first.incident.metrics?.topPaths?.map(({ failed }) => failed)).toEqual([4, 3, 2]);
    expect(first.incident.metrics?.versions?.map(({ failed }) => failed)).toEqual([6, 5, 4, 3, 2]);
    expect(first.added).toMatchObject([{ kind: "onset", at: at(40), worker: target.worker, simulated: true, dashboardUrl: links.metrics }]);
    expect(first.added[0].summary).toContain("Start time moved from 13:45 PST to 13:40 PST");
    const again = applySignalsRead(first.incident, raw, context);
    expect(again.added).toEqual([]);
    expect(again.incident.timeline).toEqual(first.incident.timeline);
    expect(again.incident.metrics?.checks).toBe(4);
  });

  it("keeps the first reported start across onset revisions and never moves a stated start later", () => {
    const first = applySignalsRead(incident(), read(spike), context).incident;
    const revised = applySignalsRead(first, read((i) => i >= 39 ? 183 : 1), context);
    expect(revised.added).toMatchObject([{ kind: "onset", at: at(39) }]);
    expect(revised.incident.startedAt).toBe(at(39));
    expect(revised.incident.metrics?.reportedStart).toBe(at(45));

    const restored = applySignalsRead(revised.incident, read(spike), context);
    expect(restored.incident.metrics?.onset).toBe(at(40));
    expect(restored.incident.startedAt).toBe(at(39));
    expect(restored.incident.metrics?.reportedStart).toBe(at(45));
    expect(restored.added).toEqual([]);

    const later = applySignalsRead(incident({ startedAt: at(38) }), read(spike), context);
    expect(later.incident.startedAt).toBe(at(38));
    expect(later.incident.metrics?.reportedStart).toBeUndefined();
    expect(later.added[0].summary).toContain("2 min earlier");
    const close = applySignalsRead(incident({ startedAt: at(40.75) }), read(spike), context);
    expect(close.incident.startedAt).toBe(at(40.75));
  });

  it.each(["investigating", "identified", "monitoring"] as const)("publishes recovery and impact while %s", (status) => {
    const elevated = applySignalsRead(incident({ status }), read(spike, 0, 50), context).incident;
    const raw = read(recovered);
    raw.series.sampled = true;
    raw.rollback = { at: at(49.5), versionId: "good", versionNumber: 41 };
    const result = applySignalsRead(elevated, raw, context);
    expect(result.added).toMatchObject([{ kind: "recovery", at: at(50), value: 0.001 }]);
    expect(result.added[0].summary).toContain("version 41");
    expect(result.added[0].summary).toContain(status === "monitoring" ? "Resolve once you're sure it holds" : "status moves to Monitoring");
    // The timeline (and so the postmortem) keeps the finding without the status suggestion.
    const finding = result.incident.timeline.find((entry) => entry.at === at(50));
    expect(result.added[0].summary.startsWith(finding!.text)).toBe(true);
    expect(finding!.text).not.toMatch(/Resolve|Monitoring/);
    expect(result.incident).toMatchObject({
      status,
      metrics: { phase: "recovered", recoveredAt: at(50), peakRate: 0.183 },
      impactMetrics: { failedRequests: 1830, requests: 10000, percentAffected: 18.3, minutes: 10, from: at(40), to: at(50), sampled: true },
      timeline: [{ kind: "finding", at: at(40) }, { kind: "finding", at: at(50), source: "cloudflare" }],
    });
    expect(applySignalsRead(result.incident, raw, context).added).toEqual([]);
  });

  it("continues using stored onset and baseline when the lookback leaves the window", () => {
    const elevated = applySignalsRead(incident(), read(spike, 0, 49), context).incident;
    const result = applySignalsRead(elevated, read(recovered, 45), context);
    expect(result.added).toMatchObject([{ kind: "recovery", at: at(50) }]);
    expect(result.incident.metrics).toMatchObject({ onset: at(40), baselineRate: 0.001, peakAt: at(40) });
    expect(result.incident.impactMetrics).toMatchObject({ from: at(40), to: at(50), failedRequests: 1830, requests: 10000 });
  });

  it("removes trailing minutes from the cached impact once recovery is confirmed", () => {
    const awaitingRecovery = applySignalsRead(incident(), read(recovered, 0, 53), context).incident;
    const result = applySignalsRead(awaitingRecovery, read(recovered, 48, 55), context);
    expect(result.incident.impactMetrics).toMatchObject({ from: at(40), to: at(50), failedRequests: 1830, requests: 10000 });
  });

  it("reports a recovery at the start of a new window even when the impact is unavailable", () => {
    const elevated = applySignalsRead(incident(), read(spike, 0, 47), context).incident;
    const result = applySignalsRead(elevated, read(recovered, 50), context);
    expect(result.added).toMatchObject([{ kind: "recovery", at: at(50) }]);
    expect(result.added[0].summary).toContain("Impact totals are unavailable.");
    expect(result.incident.impactMetrics).toBeUndefined();
  });

  it("detects relapse without replaying the first recovery, then recovers again", () => {
    const initial = applySignalsRead(incident(), read(recovered, 0, 55), context).incident;
    const relapsed = applySignalsRead(initial, read(relapse), context);
    expect(relapsed.added).toMatchObject([{ kind: "relapse", at: at(55), value: 0.22 }]);
    expect(relapsed.incident.metrics).toMatchObject({ phase: "elevated", recoveredAt: undefined, onset: at(40), relapses: 1 });
    expect(relapsed.incident.impactMetrics?.to).toBe(at(64));
    expect(applySignalsRead(relapsed.incident, read(relapse), context).added).toEqual([]);

    const again = applySignalsRead(relapsed.incident, read((i) => i < 60 ? relapse(i) : 1, 0, 65), context);
    expect(again.added).toMatchObject([{ kind: "recovery", at: at(60) }]);
    expect(again.incident.metrics).toMatchObject({ phase: "recovered", relapses: 1, recoveredAt: at(60) });
    expect(again.incident.impactMetrics?.to).toBe(at(60));
  });

  it("processes both recovery and relapse when first observed in one read", () => {
    const result = applySignalsRead(incident(), read(relapse), context);
    expect(result.added.map(({ kind }) => kind)).toEqual(["onset", "recovery", "relapse"]);
    expect(result.incident.metrics).toMatchObject({ phase: "elevated", recoveredAt: undefined, relapses: 1 });
  });

  it("leaves the onset's window open while elevated, and closes it at a recovery in the same read", () => {
    const raw = read(spike);
    raw.breakdown.paths = [{ path: "/checkout", requests: 100, failed: 40 }];
    const elevated = applySignalsRead(incident(), raw, context);
    expect(elevated.added[0].summary).toContain("Elevated since 13:40 PST (read through 14:04 PST)");
    expect(elevated.added[0].summary).not.toContain("Failures from");

    const both = read(recovered);
    both.breakdown.paths = raw.breakdown.paths;
    const result = applySignalsRead(incident(), both, context);
    expect(result.added.map(({ kind }) => kind)).toEqual(["onset", "recovery"]);
    // The breakdown was read through the end of the read, past the recovery: the text says so.
    expect(result.added[0].summary).toContain("Failures from 13:40 PST to 13:50 PST. The breakdown covers 13:40 PST to 14:04 PST. Failing path: /checkout");
    expect(result.incident.timeline.find((entry) => entry.at === at(40))?.text).toBe(result.added[0].summary);
  });

  it.each([[true, 5], [false, 30]] as const)("posts steady once the minutes read show the recovery held (demo %s)", (demo, minutes) => {
    const watching = { ...context, demo };
    const found = applySignalsRead(incident({ status: "monitoring" }), read(recovered, 0, 55), watching);
    expect(found.added.map(({ kind }) => kind)).toEqual(["onset", "recovery"]);
    // Finding the recovery took 5 minutes of data; it must hold `minutes` more. The clock doesn't count.
    const held = 5 + minutes;
    const before = applySignalsRead(found.incident, read(recovered, 0, 50 + held - 1), { ...watching, now: new Date(at(500)) });
    expect(before.added).toEqual([]);
    const steady = applySignalsRead(before.incident, read(recovered, 0, 50 + held), watching);
    expect(steady.added).toMatchObject([{ kind: "steady", at: at(50 + held) }]);
    expect(steady.added[0].summary).toContain(`held near baseline for ${held} min since 13:50 PST`);
    expect(steady.incident.status).toBe("monitoring");
    expect(steady.incident.metrics?.steadySuggestedAt).toBe(at(50 + held));
    expect(applySignalsRead(steady.incident, read(recovered, 0, 50 + held + 1), watching).added).toEqual([]);
  });

  it.each([[true, 60], [false, 85]] as const)("posts no steady while the traffic is gone after the recovery, and keeps watching (demo %s)", (demo, through) => {
    const watching = { ...context, demo, now: new Date(at(through + 2)) };
    const found = applySignalsRead(incident({ status: "monitoring" }), read(recovered, 0, 55), watching);
    expect(found.added.map(({ kind }) => kind)).toEqual(["onset", "recovery"]);
    // No requests at all from 55 on: a valid read, with nothing to show the recovery held.
    const quiet = read(recovered, 0, through);
    quiet.series.buckets = quiet.series.buckets.filter((bucket) => bucket.minute < at(55));
    const result = applySignalsRead(found.incident, quiet, watching);
    expect(result.added).toEqual([]);
    expect(result.incident.metrics).toMatchObject({ phase: "recovered", steadySuggestedAt: undefined });
    expect(nextWatchDelay(result.incident, { now: new Date(at(through + 2)), demo })).toBe(demo ? 30 : 60);
  });

  it("counts the steady minutes from where the traffic came back after a quiet gap", () => {
    const watching = { ...context, demo: true };
    const found = applySignalsRead(incident({ status: "monitoring" }), read(recovered, 0, 55), watching);
    const gap = (to: number) => {
      const raw = read(recovered, 0, to);
      raw.series.buckets = raw.series.buckets.filter((bucket) => bucket.minute < at(55) || bucket.minute >= at(60));
      return raw;
    };
    // Back at 60: 9 minutes held by 69 is short of the 10 steady needs in demo mode.
    expect(applySignalsRead(found.incident, gap(69), watching).added).toEqual([]);
    const steady = applySignalsRead(found.incident, gap(70), watching);
    expect(steady.added).toMatchObject([{ kind: "steady", at: at(70) }]);
    expect(steady.added[0].summary).toContain("held near baseline for 10 min since 14:00 PST");
  });

  it("withdraws steady at a relapse and watches again, so a recovery that holds again gets its own", () => {
    const watching = { ...context, demo: true };
    const found = applySignalsRead(incident({ status: "monitoring" }), read(recovered, 0, 55), watching);
    const steady = applySignalsRead(found.incident, read(recovered, 0, 60), watching);
    expect(steady.added).toMatchObject([{ kind: "steady", at: at(60) }]);
    expect(nextWatchDelay(steady.incident, { now: new Date(at(62)), demo: true })).toBeNull();

    // Errors come back at 62 and are back at baseline from 70.
    const back = (i: number) => i >= 62 && i < 70 ? 220 : recovered(i);
    const relapsed = applySignalsRead(steady.incident, read(back, 0, 68), { ...watching, now: new Date(at(70)) });
    expect(relapsed.added).toMatchObject([{ kind: "relapse", at: at(62) }]);
    expect(relapsed.incident.metrics).toMatchObject({ phase: "elevated", relapses: 1, steadySuggestedAt: undefined });
    expect(nextWatchDelay(relapsed.incident, { now: new Date(at(70)), demo: true })).toBe(30);

    const again = applySignalsRead(relapsed.incident, read(back, 0, 75), { ...watching, now: new Date(at(77)) });
    expect(again.added).toMatchObject([{ kind: "recovery", at: at(70) }]);
    const holds = applySignalsRead(again.incident, read(back, 0, 80), { ...watching, now: new Date(at(82)) });
    expect(holds.added).toMatchObject([{ kind: "steady", at: at(80) }]);
    expect(holds.incident.metrics?.steadySuggestedAt).toBe(at(80));
    expect(nextWatchDelay(holds.incident, { now: new Date(at(82)), demo: true })).toBeNull();
  });

  it("posts nothing while errors are rising or the reported minutes aren't read yet, and reads again soon", () => {
    // Opened at 14:04 as errors began at 14:02: the read through 14:03 holds two elevated minutes.
    const opened = incident({ startedAt: at(64), detectedAt: at(64) });
    const early = (i: number) => i >= 62 ? 183 : 1;
    const rising = applySignalsRead(opened, read(early), context);
    expect(rising.added).toEqual([]);
    expect(rising.incident.metrics).toMatchObject({ phase: "rising", risingSince: at(62) });
    expect(nextWatchDelay(rising.incident, { now: new Date(at(66)), demo: true })).toBe(30);

    // Nothing elevated yet, but the reported minutes aren't read: too soon to say there's no spike.
    const quiet = applySignalsRead(opened, read(() => 1), context);
    expect(quiet.added).toEqual([]);
    expect(quiet.incident.metrics?.phase).toBeUndefined();
    expect(nextWatchDelay(quiet.incident, { now: new Date(at(66)), demo: false })).toBe(60);

    // A minute more makes a run long enough to call.
    const onset = applySignalsRead(rising.incident, read(early, 0, 65), { ...context, now: new Date(at(67)) });
    expect(onset.added).toMatchObject([{ kind: "onset", at: at(62) }]);
    expect(onset.incident.metrics).toMatchObject({ phase: "elevated", risingSince: undefined });
  });

  it("never posts steady in the read that found the recovery, however much it read", () => {
    const watching = { ...context, demo: true, now: new Date(at(122)) };
    const late = applySignalsRead(incident({ status: "monitoring" }), read(recovered, 0, 120), watching);
    expect(late.added.map(({ kind }) => kind)).toEqual(["onset", "recovery"]);
    expect(late.incident.metrics?.steadySuggestedAt).toBeUndefined();
    // The next read says it holds.
    const next = applySignalsRead(late.incident, read(recovered, 0, 121), watching);
    expect(next.added).toMatchObject([{ kind: "steady", at: at(121) }]);
  });

  it("publishes each quiet finding once on consecutive reads of the same inputs", () => {
    const flat = applySignalsRead(incident(), read(() => 1), context);
    expect(flat.added).toMatchObject([{ kind: "no_spike", at: at(0) }]);
    expect(applySignalsRead(flat.incident, read(() => 1, 1), context).added).toEqual([]);
    const above = applySignalsRead(flat.incident, read(() => 30), context);
    expect(above.added).toMatchObject([{ kind: "already_elevated", at: at(0) }]);
    expect(above.incident.startedAt).toBe(at(45));
    expect(above.incident.metrics?.phase).toBe("already_elevated");
    expect(applySignalsRead(above.incident, read(() => 30, 1), context).added).toEqual([]);
    expect(applySignalsRead(above.incident, read(() => 30, 1), { ...context, inputs: "new-window" }).added)
      .toMatchObject([{ kind: "already_elevated", at: at(1) }]);
  });

  it("reports no active data without a signal", () => {
    const raw = read(() => 0);
    raw.series.buckets = [];
    const result = applySignalsRead(incident(), raw, context);
    expect(result.added).toEqual([]);
    expect(result.incident.metrics).toMatchObject({ status: "done", phase: "none", currentRate: undefined });
    expect(result.incident.metrics?.detail).toContain("No active minutes");
  });

  it("caps signals while keeping onset and recovery ahead of disposable findings", () => {
    const signal = (kind: Signal["kind"], index: number): Signal => ({
      kind, at: at(index), metric: "error rate", value: 0.001, baseline: 0.001, summary: "Test", dashboardUrl: links.metrics,
    });
    const protectedSignals = [signal("onset", 1), signal("recovery", 2)];
    const others = Array.from({ length: MAX_SIGNALS - 2 }, (_, i) => signal("no_spike", i + 3));
    const result = applySignalsRead(incident({ signals: [...protectedSignals, ...others] }), read(spike), context);
    expect(result.incident.signals).toEqual([...protectedSignals, ...others.slice(1), ...result.added]);
  });

  it("keeps the newest finding publishable when all 20 older findings are protected", () => {
    const signals = Array.from({ length: MAX_SIGNALS }, (_, i): Signal => ({
      kind: "onset", at: at(i), metric: "error rate", value: 0.1, baseline: 0.001, summary: "Test", dashboardUrl: links.metrics,
    }));
    const result = applySignalsRead(incident({ signals }), read(() => 1), context);
    expect(result.added).toMatchObject([{ kind: "no_spike", at: at(0) }]);
    expect(result.incident.signals).toEqual([...signals.slice(1), ...result.added]);
  });

  it("returns as added only the findings the cap kept in the record", () => {
    const initial = applySignalsRead(incident(), read(recovered, 0, 55), context).incident;
    const older = Array.from({ length: MAX_SIGNALS - initial.signals.length }, (_, i): Signal => ({
      kind: "onset", at: at(i - 100), metric: "error rate", value: 0.1, baseline: 0.001, summary: "Test", dashboardUrl: links.metrics,
    }));
    const full = { ...initial, signals: [...older, ...initial.signals] };
    const result = applySignalsRead(full, read((i) => i < 60 ? relapse(i) : 1, 0, 65), context);
    expect(result.incident.signals).toHaveLength(MAX_SIGNALS);
    expect(result.added.length).toBeGreaterThan(0);
    for (const signal of result.added) expect(result.incident.signals).toContain(signal);
  });

  it("judges no recovery, relapse or impact on another source than the onset was found on", () => {
    const onLogs = (raw: RawSignalsRead) => ({ ...raw, series: { ...raw.series, source: "logs" as const } });
    const elevated = applySignalsRead(incident(), onLogs(read(spike, 0, 50)), context).incident;
    expect(elevated.metrics).toMatchObject({ onset: at(40), source: "logs", phase: "elevated" });
    const impact = elevated.impactMetrics;

    // Workers metrics count none of these failures: their series looks recovered from 43.
    const other = applySignalsRead(elevated, read((i) => i >= 40 && i < 43 ? 183 : 1), context);
    expect(other.added).toEqual([]);
    expect(other.incident.metrics).toMatchObject({ onset: at(40), source: "logs", phase: "elevated", recoveredAt: undefined });
    expect(other.incident.metrics?.currentRate).toBe(elevated.metrics?.currentRate);
    expect(other.incident.impactMetrics).toEqual(impact);
    expect(other.incident.metrics?.detail).toContain("found on Workers Logs");

    // An earlier onset on the other source starts over on it.
    const earlier = applySignalsRead(elevated, read((i) => i >= 38 ? 183 : 1), context);
    expect(earlier.added).toMatchObject([{ kind: "onset", at: at(38) }]);
    expect(earlier.incident.metrics).toMatchObject({ onset: at(38), source: "metrics" });
  });

  it("leaves a resolved incident untouched", () => {
    const resolved = incident({ status: "resolved", resolvedAt: at(60) });
    const result = applySignalsRead(resolved, read(recovered), context);
    expect(result.incident).toBe(resolved);
    expect(result.added).toEqual([]);
  });
});

describe("metricsWindow", () => {
  it("uses the earlier reported start, lag and whole ISO minutes", () => {
    const record = incident({ startedAt: at(40.9), metrics: { status: "done", at: at(65), detail: "", checks: 1, reportedStart: at(35.5) } });
    expect(metricsWindow(record, new Date(at(65.7)))).toEqual({ from: at(-85), to: at(63), searchFrom: at(-50) });
  });

  it("looks back from onset and bounds a sliding window", () => {
    const record = applySignalsRead(incident(), read(spike), context).incident;
    expect(metricsWindow(record, new Date(at(66)))).toEqual({ from: at(5), to: at(64), searchFrom: at(40) });
    expect(metricsWindow(record, new Date(at(500)))).toEqual({ from: at(138), to: at(498), searchFrom: at(173) });
  });
});

describe("nextWatchDelay", () => {
  const options = { now: new Date(at(65)), demo: false };
  const watch = (phase: MetricsCheck["phase"], patch: Partial<MetricsCheck> = {}) =>
    incident({ metrics: { status: "done", at: at(65), detail: "", checks: 1, phase, ...patch } });

  it.each(["elevated", "recovered"] as const)("polls an active %s watch at the live or demo cadence", (phase) => {
    expect(nextWatchDelay(watch(phase), options)).toBe(60);
    expect(nextWatchDelay(watch(phase), { ...options, demo: true })).toBe(30);
  });

  it.each(["none", "already_elevated"] as const)("polls phase %s until 60 minutes after detection", (phase) => {
    expect(nextWatchDelay(watch(phase), { ...options, now: new Date(at(115)) })).toBe(300);
    expect(nextWatchDelay(watch(phase), { ...options, now: new Date(at(119)) })).toBeNull();
    expect(nextWatchDelay(watch(phase), { ...options, now: new Date(at(120)) })).toBeNull();
  });

  it("stops when steady, skipped, resolved, or unwatched", () => {
    expect(nextWatchDelay(watch("recovered", { steadySuggestedAt: at(64) }), options)).toBeNull();
    expect(nextWatchDelay(watch("elevated", { status: "skipped" }), options)).toBeNull();
    expect(nextWatchDelay({ ...watch("elevated"), status: "resolved" }, options)).toBeNull();
    expect(nextWatchDelay(incident(), options)).toBeNull();
  });

  it("stops at the source's check cap and records why", () => {
    expect(nextWatchDelay(watch("elevated", { checks: 239 }), options)).toBe(60);
    expect(nextWatchDelay(watch("elevated", { checks: 240 }), options)).toBeNull();
    const beforeCap = watch("elevated", { checks: 119, simulated: true });
    expect(nextWatchDelay(beforeCap, options)).toBe(60);
    const capped = applySignalsRead(beforeCap, read(spike), context).incident;
    expect(nextWatchDelay(capped, options)).toBeNull();
    expect(capped.metrics?.detail).toContain("Stopped watching; ask the Guide to check again");
  });

  it("counts the cap from where the move to monitoring restarted the watch", () => {
    expect(nextWatchDelay(watch("elevated", { checks: 240, capFrom: 240 }), options)).toBe(60);
    expect(nextWatchDelay(watch("elevated", { checks: 479, capFrom: 240 }), options)).toBe(60);
    expect(nextWatchDelay(watch("elevated", { checks: 480, capFrom: 240 }), options)).toBeNull();
    const restarted = watch("elevated", { checks: 120, capFrom: 120, simulated: true });
    const read1 = applySignalsRead(restarted, read(spike), context).incident;
    expect(read1.metrics?.detail).not.toContain("Stopped watching");
    expect(nextWatchDelay(read1, options)).toBe(60);
  });
});
