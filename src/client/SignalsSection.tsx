import type { Incident, MetricsCheck, Signal } from "../shared/incident";
import { changeTiming, httpsUrl } from "../shared/suspects";
import { formatDateTime } from "./api";

const PHASE_LABELS: Record<NonNullable<MetricsCheck["phase"]>, string> = {
  none: "No spike detected",
  rising: "Rising",
  elevated: "Elevated",
  already_elevated: "Already elevated",
  recovered: "Recovered",
};

function SignalItem({ signal, startedAt }: { signal: Signal; startedAt: string }) {
  const timing = changeTiming(signal.at, startedAt);
  const moreLinks = signal.links ?? [];
  const hasMetricsLink = moreLinks.some(({ url, label }) => url === signal.dashboardUrl && /^metrics\b/i.test(label));
  const links = hasMetricsLink ? moreLinks : [{ label: "Metrics", url: signal.dashboardUrl }, ...moreLinks];

  return (
    <li className="signal-item">
      <div className="signal-meta">
        <time dateTime={signal.at} title={formatDateTime(signal.at)}>
          {timing || formatDateTime(signal.at)}
        </time>
        {signal.simulated && <span className="tag-simulated">Simulated</span>}
      </div>
      <p>{signal.summary}</p>
      <div className="signal-links">
        {links.map(({ label, url }) => {
          const href = httpsUrl(url);
          return href && <a key={JSON.stringify([label, href])} href={href} target="_blank" rel="noopener noreferrer">{label}</a>;
        })}
      </div>
    </li>
  );
}

/**
 * The Record tab's measured impact. Until the metrics find the recovery, or the incident is
 * resolved (the postmortem's final read ends it there), it is a running total.
 */
export function MeasuredImpactFact({ metrics, impactMetrics, status }: Pick<Incident, "metrics" | "impactMetrics" | "status">) {
  if (!impactMetrics) return null;
  const ongoing = status !== "resolved" && metrics?.phase === "elevated" && !metrics.recoveredAt;
  return (
    <div className="fact measured-impact">
      <dt>{ongoing ? "Measured impact so far" : "Measured impact"}</dt>
      <dd>
        {impactMetrics.failedRequests.toLocaleString()} of {impactMetrics.requests.toLocaleString()} requests failed
        {` (${impactMetrics.percentAffected.toFixed(1)}%) over ${impactMetrics.minutes} min.`}
        {impactMetrics.sampled && <span className="muted"> Sampled estimate.</span>}
        {impactMetrics.simulated && <span className="tag-simulated">Simulated</span>}
      </dd>
    </div>
  );
}

export function SignalsSection({ metrics, signals, startedAt }: Pick<Incident, "metrics" | "signals" | "startedAt">) {
  const phase = metrics?.phase;
  return (
    <section className="panel-section">
      <h2 className="section-title">What the metrics say</h2>
      <p className="muted signal-meta signal-status">
        <span>{metrics?.detail || "Not checked yet."}</span>
        {phase && <span className={`badge phase-${phase}`}>{PHASE_LABELS[phase]}</span>}
        {metrics?.simulated && <span className="tag-simulated">Simulated</span>}
      </p>
      {signals.length > 0 && (
        <ol className="signals">
          {[...signals].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map((signal) => (
            <SignalItem key={JSON.stringify([signal.kind, signal.at, signal.worker])} signal={signal} startedAt={startedAt} />
          ))}
        </ol>
      )}
    </section>
  );
}
