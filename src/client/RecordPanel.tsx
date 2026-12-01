import type { Incident, Job, JobStep } from "../shared/incident";
import { formatTime, formatDateTime } from "./api";
import { Markdown } from "./Markdown";

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function JobSteps({ job }: { job: Job }) {
  const markers: Record<JobStep["status"], string> = {
    pending: "○",
    running: "◐",
    done: "✓",
    skipped: "–",
    failed: "✗",
  };

  return (
    <>
      <ol className="job-steps">
        {job.steps.map((step, idx) => (
          <li key={idx} className={"job-step " + step.status}>
            <span className="step-marker" aria-hidden="true">{markers[step.status]}</span>
            <span className="step-label">{step.label}</span>
            {step.detail && <span className="step-detail">{step.detail}</span>}
          </li>
        ))}
      </ol>
      {job.error && <p className="job-error" role="alert">{job.error}</p>}
    </>
  );
}

export function RecordPanel({ incident }: { incident: Incident }) {
  const { severity, status, service, roles, impact, startedAt, detectedAt, mitigatedAt, resolvedAt, nextUpdateDue } = incident;

  return (
    <div className="record-panel">
      <section className="panel-section">
        <h2 className="section-title">Overview</h2>
        <dl className="facts">
          <div className="fact">
            <dt>Severity</dt>
            <dd>
              <span className={"badge sev-" + (severity ? severity.toLowerCase() : "none")}>
                {severity ?? "Not set"}
              </span>
            </dd>
          </div>
          <div className="fact">
            <dt>Status</dt>
            <dd>
              <span className={"badge status-" + status}>{capitalize(status)}</span>
            </dd>
          </div>
          <div className="fact">
            <dt>Service</dt>
            <dd>{service ? <span>{service}</span> : <span className="muted">Not set</span>}</dd>
          </div>
          <div className="fact">
            <dt>Commander</dt>
            <dd>{roles.commander ? <span>{roles.commander}</span> : <span className="muted">Unassigned</span>}</dd>
          </div>
          <div className="fact">
            <dt>Comms</dt>
            <dd>{roles.comms ? <span>{roles.comms}</span> : <span className="muted">Unassigned</span>}</dd>
          </div>
          <div className="fact">
            <dt>Ops</dt>
            <dd>{roles.ops ? <span>{roles.ops}</span> : <span className="muted">Unassigned</span>}</dd>
          </div>
          <div className="fact">
            <dt>Impact</dt>
            <dd>{impact ? <span>{impact}</span> : <span className="muted">Unknown</span>}</dd>
          </div>
          <div className="fact">
            <dt>Started</dt>
            <dd>{formatDateTime(startedAt)}</dd>
          </div>
          {detectedAt && (
            <div className="fact">
              <dt>Detected</dt>
              <dd>{formatDateTime(detectedAt)}</dd>
            </div>
          )}
          {mitigatedAt && (
            <div className="fact">
              <dt>Mitigated</dt>
              <dd>{formatDateTime(mitigatedAt)}</dd>
            </div>
          )}
          {resolvedAt && (
            <div className="fact">
              <dt>Resolved</dt>
              <dd>{formatDateTime(resolvedAt)}</dd>
            </div>
          )}
          {nextUpdateDue && (
            <div className="fact">
              <dt>Next update due</dt>
              <dd>{formatTime(nextUpdateDue)}</dd>
            </div>
          )}
        </dl>
      </section>

      <section className="panel-section">
        <h2 className="section-title">Links</h2>
        <ul className="links">
          <li>
            <span className="link-label">Slack</span>
            {incident.links.slackUrl ? (
              <a href={incident.links.slackUrl} target="_blank" rel="noreferrer">Channel</a>
            ) : (
              <span className="muted">Not connected</span>
            )}
          </li>
          <li>
            <span className="link-label">Jira</span>
            {incident.links.jiraUrl ? (
              <a href={incident.links.jiraUrl} target="_blank" rel="noreferrer">
                {incident.links.jiraKey ?? "Ticket"}
              </a>
            ) : (
              <span className="muted">Not connected</span>
            )}
          </li>
        </ul>
      </section>

      {incident.opening.status !== "none" && (
        <section className="panel-section">
          <h2 className="section-title">
            Opening
            <span className={"job-status " + incident.opening.status}>{incident.opening.status}</span>
          </h2>
          <JobSteps job={incident.opening} />
        </section>
      )}

      <section className="panel-section">
        <h2 className="section-title">Timeline</h2>
        {incident.timeline.length === 0 ? (
          <p className="empty">Nothing recorded yet.</p>
        ) : (
          <ol className="timeline">
            {[...incident.timeline]
              .sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime())
              .map((entry, idx) => (
                <li key={entry.at + idx} className={"timeline-item kind-" + entry.kind}>
                  <time className="when" dateTime={entry.at}>{formatTime(entry.at)}</time>
                  <span className="kind">{entry.kind}</span>
                  <span className="what">{entry.text}</span>
                  <span className={"source source-" + entry.source}>{entry.source}</span>
                </li>
              ))}
          </ol>
        )}
      </section>

      <section className="panel-section">
        <h2 className="section-title">Suspected changes</h2>
        {incident.suspectedChanges.length === 0 ? (
          <p className="empty">None yet. Change checks against GitHub and Cloudflare arrive with #17.</p>
        ) : (
          <ul className="suspects">
            {incident.suspectedChanges.map((change, idx) => (
              <li key={idx} className={"suspect " + change.status}>
                <a href={change.url} target="_blank" rel="noreferrer">{change.title}</a>
                <span className="muted">{change.kind} · {change.where} · {formatTime(change.at)}</span>
                <span className={"badge suspect-" + change.status}>
                  {change.status === "suspected" ? "Suspected" : change.status === "confirmed" ? "Confirmed" : "Ruled out"}
                </span>
                <p className="reason">{change.reason}</p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel-section">
        <h2 className="section-title">Action items</h2>
        {incident.actionItems.length === 0 ? (
          <p className="empty">None yet.</p>
        ) : (
          <ul className="actions">
            {incident.actionItems.map((item) => (
              <li key={item.id} className={item.done ? "action done" : "action"}>
                <span className="check" aria-hidden="true">{item.done ? "☑" : "☐"}</span>
                <span className="what">{item.text}</span>
                {item.owner && <span className="owner">{item.owner}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>

      {incident.similarIncidents.length > 0 && (
        <section className="panel-section">
          <h2 className="section-title">Similar past incidents</h2>
          <ul className="similar">
            {incident.similarIncidents.map((sim) => (
              <li key={sim.id}>
                <strong>INC-{sim.number}</strong> {sim.title}
                {sim.resolvedAt && <span className="muted"> · resolved {formatDateTime(sim.resolvedAt)}</span>}
                {sim.summary && <p className="reason">{sim.summary}</p>}
                {sim.openActionItems.length > 0 && (
                  <ul className="open-actions">
                    {sim.openActionItems.map((action, idx) => (
                      <li key={idx}>{action}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {incident.postmortem.status !== "none" && (
        <section className="panel-section">
          <h2 className="section-title">
            Postmortem
            <span className={"job-status " + incident.postmortem.status}>{incident.postmortem.status}</span>
          </h2>
          <JobSteps job={incident.postmortem} />
          {incident.postmortem.markdown && (
            <div className="postmortem-doc">
              <Markdown text={incident.postmortem.markdown} />
            </div>
          )}
        </section>
      )}
    </div>
  );
}
