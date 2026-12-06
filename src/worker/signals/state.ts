import type { ImpactMetrics, Incident, MetricsCheck, Signal, SignalKind, TimelineEntry } from "../../shared/incident";
import {
  alreadyElevatedSummary, clock, noSpikeSummary, onsetSummary, recoveryAdvice, recoverySummary, relapseSummary, steadySummary,
} from "./findings";
import { computeImpact, fillMinutes, findOnset, findRecovery, findRelapse, heldSince, ONSET, rate } from "./onset";
import type { CloudflareTarget, DashboardLinks, MinuteBucket, RawSignalsRead } from "./types";

/**
 * Minutes of data a recovery must hold past the ONSET.RECOVERY_MIN it took to find it before the
 * steady finding: so in demo mode it comes about 5 minutes after the recovery's.
 */
export const STEADY_MIN = { live: 30, demo: 5 } as const;
export const MAX_SIGNALS = 20;

export const WATCH = {
  ACTIVE_S: 60,
  ACTIVE_DEMO_S: 30,
  QUIET_S: 300,
  QUIET_FOR_MIN: 60,
  MAX_CHECKS: 240,
  MAX_CHECKS_SIMULATED: 120,
} as const;

const MINUTE_MS = 60_000;
const BASELINE_LOOKBACK = ONSET.BASELINE_MIN + ONSET.BASELINE_GAP_MIN;

type ReadContext = { now: Date; demo: boolean; inputs: string; target: CloudflareTarget; links: DashboardLinks };
/**
 * Adds a finding, with what it suggests for the status (`advice`) in its posts only. The new
 * signal and its timeline entry come back, or nothing when the record already has it.
 */
type AddSignal = (
  kind: SignalKind, at: string, value: number, baseline: number, summary: string, advice?: string,
) => { signal: Signal; finding?: TimelineEntry } | undefined;

function shift(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * MINUTE_MS).toISOString();
}

function minute(at: number): string {
  return new Date(Math.floor(at / MINUTE_MS) * MINUTE_MS).toISOString();
}

function checkCap(metrics: Pick<MetricsCheck, "simulated">): number {
  return metrics.simulated ? WATCH.MAX_CHECKS_SIMULATED : WATCH.MAX_CHECKS;
}

/** Whether the watch made all its checks, counted from where the move to monitoring restarted it (capFrom). */
export function watchCapped(metrics: Pick<MetricsCheck, "checks" | "simulated" | "capFrom">): boolean {
  return metrics.checks - (metrics.capFrom ?? 0) >= checkCap(metrics);
}

function knownTarget(metrics: MetricsCheck | undefined, target: CloudflareTarget): boolean {
  return (!metrics?.worker || metrics.worker === target.worker) &&
    (!metrics?.worker || !!metrics.simulated === (target.source === "simulated"));
}

/** Keep findings in arrival order and prefer retaining onset and recovery. */
function capSignals(signals: Signal[]): Signal[] {
  while (signals.length > MAX_SIGNALS) {
    const disposable = signals.findIndex(({ kind }, index) => index < signals.length - 1 && kind !== "onset" && kind !== "recovery");
    signals.splice(disposable < 0 ? 0 : disposable, 1);
  }
  return signals;
}

/** Reuse measured totals before the read window when the two windows overlap. */
function measuredImpact(
  read: RawSignalsRead, buckets: MinuteBucket[], onset: string, to: string, simulated: boolean, prior?: ImpactMetrics,
): ImpactMetrics | undefined {
  const { series } = read;
  const from = onset < series.from ? series.from : onset;
  if (onset >= to || from > to) return undefined;
  const prefix = from > onset && prior?.from === onset && prior.to >= from && prior.to <= series.to &&
    prior.worker === series.worker && prior.source === series.source && !!prior.simulated === simulated ? prior : undefined;
  if (from === to && !prefix) return undefined;

  const addsMinutes = !prefix || to >= prefix.to;
  const measured = computeImpact(buckets, addsMinutes ? { from: prefix?.to ?? from, to } : { from: to, to: prefix.to });
  const sign = addsMinutes ? 1 : -1;
  const failedRequests = (prefix?.failedRequests ?? 0) + sign * measured.failedRequests;
  const requests = (prefix?.requests ?? 0) + sign * measured.requests;
  if (!addsMinutes && (failedRequests < 0 || requests < failedRequests)) {
    return measuredImpact(read, buckets, onset, to, simulated);
  }
  return {
    failedRequests,
    requests,
    percentAffected: requests > 0 ? Math.round(failedRequests / requests * 1_000) / 10 : 0,
    minutes: (prefix?.minutes ?? 0) + sign * measured.minutes,
    from: prefix?.from ?? from,
    to,
    worker: series.worker,
    source: series.source,
    ...(series.sampled || prefix?.sampled ? { sampled: true } : {}),
    ...(simulated ? { simulated: true } : {}),
  };
}

/** Find the highest active minute before the end of the measured stretch. */
function updatePeak(metrics: MetricsCheck, buckets: MinuteBucket[], onset: string, end: string): void {
  let peakAt = metrics.peakAt && metrics.peakAt < end ? metrics.peakAt : undefined;
  let peakRate = peakAt ? metrics.peakRate : undefined;
  for (const bucket of buckets) {
    if (bucket.minute < onset || bucket.minute >= end || bucket.requests < ONSET.MIN_REQUESTS) continue;
    const measured = rate(bucket);
    if (peakRate === undefined || measured > peakRate || (measured === peakRate && peakAt && bucket.minute < peakAt)) {
      peakRate = measured;
      peakAt = bucket.minute;
    }
  }
  metrics.peakRate = peakRate;
  metrics.peakAt = peakAt;
}

/** Apply one read to the record and return newly published findings. */
export function applySignalsRead(
  incident: Incident,
  read: RawSignalsRead,
  context: ReadContext,
): { incident: Incident; added: Signal[] } {
  if (incident.status === "resolved") return { incident, added: [] };

  const { demo, inputs, target, links } = context;
  const { series, breakdown } = read;
  const { from, to: end, worker, source } = series;
  const previous = incident.metrics;
  const sameTarget = knownTarget(previous, target);
  // The source this Worker's onset was found on: its baseline is that source's. check.ts reads it
  // again, but after an onset on Workers metrics the 5xx fallback can still read Workers Logs.
  const established = sameTarget && previous?.onset ? previous.source : undefined;
  const otherSource = established !== undefined && established !== source;
  const simulated = target.source === "simulated";
  const buckets = fillMinutes(series.buckets, from, end);
  const activeMinutes = buckets.filter((bucket) => bucket.requests >= ONSET.MIN_REQUESTS);
  const latest = activeMinutes.at(-1);
  const metrics: MetricsCheck = {
    ...(sameTarget ? previous : undefined),
    status: "done",
    at: read.readAt,
    detail: "",
    inputs,
    worker,
    simulated: simulated ? true : undefined,
    source,
    phase: (sameTarget ? previous?.phase : undefined) ?? "none",
    risingSince: undefined,
    currentRate: latest ? rate(latest) : undefined,
    topPaths: [...breakdown.paths].sort((a, b) => b.failed - a.failed).slice(0, 3),
    versions: [...breakdown.versions].sort((a, b) => b.failed - a.failed).slice(0, 5),
    checks: (previous?.checks ?? 0) + 1,
    reportedStart: previous?.reportedStart,
    simulatedFaultAt: previous?.simulatedFaultAt,
  };
  const summary = { worker, timeZone: incident.timeZone, source, simulated };
  const added: Signal[] = [];
  const findings: TimelineEntry[] = [];
  const add: AddSignal = (kind, at, value, baseline, text, advice) => {
    if ([...incident.signals, ...added].some((signal) => signal.kind === kind && signal.at === at && signal.worker === worker)) return;
    const signal: Signal = {
      kind, at, metric: "error rate", value, baseline, summary: advice ? `${text} ${advice}` : text, worker,
      dashboardUrl: links.metrics,
      links: [{ label: "Logs", url: links.logs }, { label: "Deployments", url: links.deployments }],
      ...(simulated ? { simulated: true } : {}),
    };
    added.push(signal);
    // The timeline, and so the postmortem, keeps the finding without the advice: a status
    // suggestion holds only until the status changes.
    if (kind !== "onset" && kind !== "recovery") return { signal };
    const finding: TimelineEntry = { at, kind: "finding", source: "cloudflare", text };
    findings.push(finding);
    return { signal, finding };
  };
  /** The onset this read added, so a recovery found in the same read can close its window. */
  let onsetAdded: { signal: Signal; finding?: TimelineEntry; text: (recoveredAt: string) => string } | undefined;
  /** The first recovery this read found. */
  let recoveredInRead: string | undefined;

  let startedAt = incident.startedAt;
  let impactMetrics = sameTarget ? incident.impactMetrics : undefined;
  const searchFrom = shift(from, BASELINE_LOOKBACK);
  const found = findOnset(buckets, { searchFrom, end });
  const oldOnset = metrics.onset;
  // A later run cannot replace an onset outside the searchable window or a completed recovery.
  // Another source's series can only move it earlier, which starts over on that source.
  const canRevise = oldOnset === undefined || (found.kind === "onset" &&
    (found.at < oldOnset || (!otherSource && oldOnset >= searchFrom && !metrics.recoveredAt && !metrics.relapses)));

  if (found.kind === "onset" && canRevise && found.at !== oldOnset) {
    metrics.onset = found.at;
    metrics.baselineRate = found.baselineRate;
    metrics.baselineRequestsPerMin = found.baselineRequestsPerMin;
    metrics.phase = "elevated";
    metrics.peakRate = undefined;
    metrics.peakAt = undefined;
    metrics.recoveredAt = undefined;
    // Steady belongs to a recovery: a new onset withdraws it.
    metrics.steadySuggestedAt = undefined;
    metrics.relapses = 0;
    impactMetrics = undefined;

    const priorStart = Date.parse(startedAt);
    const onsetAt = Date.parse(found.at);
    const startMoved = onsetAt <= priorStart - MINUTE_MS ? { from: startedAt, to: found.at } : undefined;
    const statedStart = onsetAt > priorStart ? startedAt : undefined;
    if (startMoved) {
      metrics.reportedStart ??= startedAt;
      startedAt = found.at;
    }
    const onsetText = (recoveredAt?: string) => onsetSummary(summary, { onset: found, breakdown, startMoved, statedStart, recoveredAt });
    const posted = add("onset", found.at, found.rate, found.baselineRate, onsetText());
    if (posted) onsetAdded = { ...posted, text: onsetText };
  }

  // A series from another source than the onset's (and no earlier onset on it) is no measure of
  // this incident: its rates aren't comparable with the onset's baseline, so nothing is judged on
  // it, and the record keeps the onset's source and latest rate (the final impact reads that source).
  const unmeasured = otherSource && metrics.onset === oldOnset;
  if (unmeasured) {
    metrics.source = established;
    metrics.currentRate = previous?.currentRate;
  }
  const currentRate = metrics.currentRate;

  const onset = metrics.onset;
  if (!onset) {
    const sameInputs = sameTarget && previous?.inputs === inputs;
    const posted = (kind: SignalKind) => sameInputs && incident.signals.some((signal) => signal.kind === kind && signal.worker === worker);
    // Until the read reaches RUN_MIN minutes past the reported start, those minutes can't be
    // judged: no spike isn't a finding yet (an incident opened as the errors began).
    const unread = Date.parse(end) < Math.floor(Date.parse(startedAt) / MINUTE_MS) * MINUTE_MS + ONSET.RUN_MIN * MINUTE_MS;
    metrics.phase = found.kind === "already_elevated" ? "already_elevated"
      : found.kind === "rising" ? "rising"
      : unread ? undefined
      : "none";
    metrics.baselineRate = found.kind === "no_spike" || found.kind === "rising" ? found.baselineRate ?? undefined : undefined;
    metrics.baselineRequestsPerMin = undefined;
    if (found.kind === "rising") metrics.risingSince = found.at;
    if (found.kind === "already_elevated") {
      const peak = activeMinutes.reduce((highest, bucket) => rate(bucket) > rate(highest) ? bucket : highest);
      metrics.peakAt = peak.minute;
      metrics.peakRate = rate(peak);
      if (!posted(found.kind)) add(found.kind, found.at, found.rate, ONSET.ABS_RISE, alreadyElevatedSummary(summary, found));
    } else {
      metrics.peakAt = found.kind === "no_spike" ? found.peakAt : undefined;
      metrics.peakRate = found.kind === "no_spike" ? found.peakRate : undefined;
      if (found.kind === "no_spike" && !unread && !posted(found.kind)) {
        add(found.kind, found.peakAt, found.peakRate, found.baselineRate ?? 0, noSpikeSummary(summary, found, series));
      }
    }
  } else if (unmeasured) {
    metrics.phase = metrics.recoveredAt ? "recovered" : "elevated";
  } else {
    metrics.phase = metrics.recoveredAt ? "recovered" : "elevated";
    if (found.kind === "onset" && found.at === onset) {
      metrics.baselineRate ??= found.baselineRate;
      metrics.baselineRequestsPerMin ??= found.baselineRequestsPerMin;
    }
    const { baselineRate, baselineRequestsPerMin } = metrics;
    let priorRelapse = oldOnset === onset && metrics.relapses
      ? incident.signals.findLast((signal) => signal.kind === "relapse" && signal.worker === worker && signal.at >= onset)?.at
      : undefined;
    if (!priorRelapse && metrics.relapses && !metrics.recoveredAt && baselineRate !== undefined) {
      const lastRecovery = incident.signals.findLast((signal) => signal.kind === "recovery" && signal.worker === worker && signal.at >= onset);
      if (lastRecovery) priorRelapse = findRelapse(buckets, { recoveredAt: lastRecovery.at, baselineRate, end }) ?? undefined;
    }
    let after = priorRelapse ? shift(priorRelapse, ONSET.RUN_MIN) : undefined;

    // A read can contain multiple transitions. Advance the search after each confirmed run.
    while (baselineRate !== undefined && baselineRequestsPerMin !== undefined) {
      const { recoveredAt } = metrics;
      if (recoveredAt) {
        const relapseAt = findRelapse(buckets, { recoveredAt, baselineRate, end });
        if (!relapseAt) break;
        const relapseRate = rate(buckets.find((bucket) => bucket.minute === relapseAt)!);
        metrics.phase = "elevated";
        metrics.relapses = (metrics.relapses ?? 0) + 1;
        metrics.recoveredAt = undefined;
        // The steady suggestion was for the recovery that just ended: the watch goes on, and
        // a later recovery that holds gets one of its own.
        metrics.steadySuggestedAt = undefined;
        add("relapse", relapseAt, relapseRate, baselineRate, relapseSummary(summary, {
          at: relapseAt, rate: relapseRate, baselineRate, recoveredAt,
        }));
        after = shift(relapseAt, ONSET.RUN_MIN);
      } else {
        const recovery = findRecovery(buckets, { onset, baselineRate, baselineRequestsPerMin, after, end });
        if (recovery.kind !== "recovered") break;
        metrics.phase = "recovered";
        metrics.recoveredAt = recovery.at;
        updatePeak(metrics, buckets, onset, recovery.at);
        impactMetrics = measuredImpact(read, buckets, onset, recovery.at, simulated, impactMetrics);
        recoveredInRead ??= recovery.at;
        add("recovery", recovery.at, recovery.rate, baselineRate, recoverySummary(summary, {
          recoveredAt: recovery.at, baselineRate, peakRate: metrics.peakRate,
          peakAt: metrics.peakAt, impact: impactMetrics, rollback: read.rollback,
        }), recoveryAdvice(incident.status));
      }
    }

    const { recoveredAt } = metrics;
    if (!recoveredAt) {
      updatePeak(metrics, buckets, onset, end);
      impactMetrics = measuredImpact(read, buckets, onset, end, simulated, impactMetrics) ?? impactMetrics;
    }
    // Steady is measured on the minutes read, not the clock, and never in the read that found the
    // recovery: finding it took RECOVERY_MIN minutes of data, and it must hold STEADY_MIN more.
    // Every minute counted must have held, with traffic (heldSince): minutes with no requests show
    // nothing, so a quiet gap restarts the count rather than finishing it, and the watch goes on.
    if (
      incident.status === "monitoring" && recoveredAt && !recoveredInRead && !metrics.steadySuggestedAt &&
      baselineRate !== undefined && baselineRequestsPerMin !== undefined
    ) {
      const since = heldSince(buckets, { recoveredAt, baselineRate, baselineRequestsPerMin, end });
      const minutes = since ? Math.floor((Date.parse(end) - Date.parse(since)) / MINUTE_MS) : 0;
      if (since && minutes >= ONSET.RECOVERY_MIN + (demo ? STEADY_MIN.demo : STEADY_MIN.live)) {
        metrics.steadySuggestedAt = end;
        add("steady", end, currentRate ?? baselineRate, baselineRate, steadySummary(summary, {
          recoveredAt: since, minutes, currentRate: currentRate ?? baselineRate, baselineRate, impact: impactMetrics,
        }));
      }
    }
  }
  // A recovery in the same read closes the onset's window.
  if (onsetAdded && recoveredInRead) {
    const text = onsetAdded.text(recoveredInRead);
    onsetAdded.signal.summary = text;
    if (onsetAdded.finding) onsetAdded.finding.text = text;
  }

  const detail = [`Read ${worker} through ${clock(end, incident.timeZone)}.`];
  if (activeMinutes.length === 0) detail.push("No active minutes in this window.");
  if (impactMetrics?.sampled) detail.push("Impact is estimated from sampled data.");
  if (impactMetrics && onset && impactMetrics.from > onset) detail.push("Impact covers the minutes available in this read.");
  if (read.partial && !read.notes.length) detail.push("Cloudflare returned partial data.");
  detail.push(...read.notes);
  if (unmeasured) {
    const name = (from: "metrics" | "logs" | undefined) => from === "logs" ? "Workers Logs" : "Workers metrics";
    detail.push(`The onset was found on ${name(established)}, and this check's series is from ${name(source)}, so recovery and impact weren't judged.`);
  }
  if (watchCapped(metrics)) detail.push("Stopped watching; ask the Guide to check again");
  metrics.detail = detail.join(" ");

  const signals = capSignals([...incident.signals, ...added]);
  return {
    incident: {
      ...incident, startedAt, metrics, impactMetrics, signals,
      timeline: findings.length ? [...incident.timeline, ...findings].sort((a, b) => a.at.localeCompare(b.at)) : incident.timeline,
    },
    // The cap can drop a new finding too (a relapse behind 20 onsets and recoveries): a notice for
    // it would announce a signal the record doesn't hold, and signal_found would never post it.
    added: added.filter((signal) => signals.includes(signal)),
  };
}

/**
 * Seconds until the next poll, or null when the watch has ended. Steady ends it only while the
 * recovery holds: after a relapse the watch polls again.
 */
export function nextWatchDelay(incident: Incident, { now, demo }: { now: Date; demo: boolean }): number | null {
  const { metrics } = incident;
  if (!metrics || incident.status === "resolved" || metrics.status === "skipped" ||
      (metrics.phase === "recovered" && metrics.steadySuggestedAt) || watchCapped(metrics)) return null;
  // Rising errors, or reported minutes not read in full yet, are settled within a minute or so.
  const settled = Math.floor(Date.parse(incident.startedAt) / MINUTE_MS) * MINUTE_MS + (ONSET.RUN_MIN + ONSET.LAG_MIN) * MINUTE_MS;
  if (metrics.phase === "elevated" || metrics.phase === "recovered" || metrics.phase === "rising" || now.getTime() < settled) {
    return demo ? WATCH.ACTIVE_DEMO_S : WATCH.ACTIVE_S;
  }
  const opened = Date.parse(incident.detectedAt ?? metrics.reportedStart ?? incident.startedAt);
  const nextPoll = now.getTime() + WATCH.QUIET_S * 1_000;
  return nextPoll <= opened + WATCH.QUIET_FOR_MIN * MINUTE_MS ? WATCH.QUIET_S : null;
}

/** Read complete minutes, with enough lead-in for a baseline when possible. */
export function metricsWindow(incident: Incident, now: Date): { from: string; to: string; searchFrom: string } {
  const to = minute(now.getTime() - ONSET.LAG_MIN * MINUTE_MS);
  const { startedAt, metrics } = incident;
  const anchor = Math.min(Date.parse(startedAt), Date.parse(metrics?.reportedStart ?? startedAt));
  const start = metrics?.onset
    ? Date.parse(metrics.onset) - BASELINE_LOOKBACK * MINUTE_MS
    : anchor - ONSET.WINDOW_BEFORE_MIN * MINUTE_MS;
  const end = Date.parse(to);
  const from = minute(Math.min(end, Math.max(end - ONSET.MAX_WINDOW_MIN * MINUTE_MS, start)));
  return { from, to, searchFrom: shift(from, BASELINE_LOOKBACK) };
}
