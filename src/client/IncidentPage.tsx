import { useEffect, useMemo, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, getToolName, isToolUIPart } from "ai";
import type { UIMessage } from "ai";
import type { Incident, Job, JobStep, RecordEvent } from "../shared/incident";

function workspaceId(): string {
  const key = "incident-guide.workspace";
  const stored = localStorage.getItem(key);
  if (stored && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) {
    return stored;
  }
  const id = crypto.randomUUID();
  localStorage.setItem(key, id);
  return id;
}

const MARKERS: Record<JobStep["status"], string> = {
  pending: "○",
  running: "◐",
  done: "✓",
  skipped: "–",
  failed: "✗",
};

function JobView({ title, job }: { title: string; job: Job }) {
  if (job.status === "none") return null;

  return (
    <>
      <h3>
        {title} <span className="muted">{job.status}</span>
      </h3>
      <ol className="job">
        {job.steps.map((step) => (
          <li key={step.name} className={"step " + step.status}>
            <span className="marker">{MARKERS[step.status]}</span>
            {step.label}
            {step.detail && <span className="detail">{step.detail}</span>}
          </li>
        ))}
      </ol>
      {job.error && <p className="chat-error">{job.error}</p>}
    </>
  );
}

export function IncidentPage({ id }: { id: string }) {
  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: "/agents/incident-agent/" + encodeURIComponent(id) + "/chat",
        body: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, workspace: workspaceId() },
      }),
    [id],
  );

  const [incident, setIncident] = useState<Incident | null>(null);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const url = "/agents/incident-agent/" + encodeURIComponent(id) + "/events";
    let source: EventSource | null = null;

    const open = () => {
      if (source) return;
      const next = new EventSource(url);
      next.addEventListener("open", () => setConnected(true));
      next.addEventListener("error", () => setConnected(false));
      next.addEventListener("record", (e) => {
        const body = JSON.parse((e as MessageEvent<string>).data) as RecordEvent;
        setIncident(body.state);
      });
      source = next;
    };

    const close = () => {
      if (!source) return;
      source.close();
      source = null;
      setConnected(false);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") close();
      else open();
    };

    if (document.visibilityState !== "hidden") open();
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      close();
    };
  }, [id]);

  const { messages, sendMessage, status, error, stop, clearError } = useChat({
    id,
    transport,
  });

  const [input, setInput] = useState("");

  const canSend = (status === "ready" || status === "error") && input.trim() !== "";

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canSend) return;
    clearError();
    sendMessage({ text: input.trim() });
    setInput("");
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.currentTarget.form?.requestSubmit();
    }
  };

  return (
    <div className="incident">
      <header className="incident-header">
        <a href="/">Incident Guide</a>
        <span>Incident {id}</span>
        <span className={connected ? "live" : "live off"}>{connected ? "Live" : "Reconnecting…"}</span>
      </header>
      <section className="chat">
        <div className="messages">
          {messages.map((message: UIMessage) => (
            <div key={message.id} className={`message ${message.role}`}>
              <strong>{message.role === "user" ? "You" : "Guide"}</strong>
              <div>
                {message.parts.map((part, idx) => {
                  if (part.type === "text") {
                    return (
                      <p key={idx} className="msg-text">
                        {part.text}
                      </p>
                    );
                  }
                  if (isToolUIPart(part)) {
                    let marker = "";
                    if (part.state === "input-streaming" || part.state === "input-available") {
                      marker = " …";
                    } else if (part.state === "output-available") {
                      marker = " ✓";
                    } else if (part.state === "output-error") {
                      marker = " ✗ " + part.errorText;
                    }
                    return (
                      <span key={idx} className="tool-chip">
                        {getToolName(part)}
                        {marker}
                      </span>
                    );
                  }
                  return null;
                })}
              </div>
            </div>
          ))}
          {status === "submitted" && <p>Guide is thinking…</p>}
          {error && (
            <div className="chat-error" role="alert">
              {error.message}
              <button type="button" onClick={() => clearError()}>
                Dismiss
              </button>
            </div>
          )}
        </div>
        <form onSubmit={handleSubmit}>
          <textarea
            rows={3}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Describe what's happening, e.g. Checkout API is throwing 5xx since 14:05. I'm IC."
          />
          <div className="chat-controls">
            <button type="submit" disabled={!canSend}>
              Send
            </button>
            {(status === "submitted" || status === "streaming") && (
              <button type="button" onClick={() => stop()}>
                Stop
              </button>
            )}
          </div>
        </form>
      </section>
      <aside className="record">
        <h3>Record</h3>
        {incident === null ? (
          <p>Loading…</p>
        ) : (
          <>
            {incident.number > 0 && (
              <p className="incident-title">
                INC-{incident.number}
                {incident.title && ` ${incident.title}`}
              </p>
            )}
            {incident.reminder && (
              <div className="reminder" role="status">
                {incident.reminder.text}{" "}
                <span className="muted">
                  {new Date(incident.reminder.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </span>
              </div>
            )}
            {incident.nextUpdateDue && (
              <p className="muted">
                Next status update due at{" "}
                {new Date(incident.nextUpdateDue).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </p>
            )}
            <dl>
              <dt>Severity</dt>
              <dd>{incident.severity ?? "not set"}</dd>
              <dt>Status</dt>
              <dd>{incident.status}</dd>
              <dt>Service</dt>
              <dd>{incident.service ?? "not set"}</dd>
              <dt>Commander</dt>
              <dd>{incident.roles.commander ?? "unassigned"}</dd>
              <dt>Comms</dt>
              <dd>{incident.roles.comms ?? "unassigned"}</dd>
              <dt>Ops</dt>
              <dd>{incident.roles.ops ?? "unassigned"}</dd>
              <dt>Impact</dt>
              <dd>{incident.impact ?? "unknown"}</dd>
              <dt>Started</dt>
              <dd>{new Date(incident.startedAt).toLocaleString()}</dd>
              {incident.detectedAt && (
                <>
                  <dt>Detected</dt>
                  <dd>{new Date(incident.detectedAt).toLocaleString()}</dd>
                </>
              )}
              {incident.mitigatedAt && (
                <>
                  <dt>Mitigated</dt>
                  <dd>{new Date(incident.mitigatedAt).toLocaleString()}</dd>
                </>
              )}
              {incident.resolvedAt && (
                <>
                  <dt>Resolved</dt>
                  <dd>{new Date(incident.resolvedAt).toLocaleString()}</dd>
                </>
              )}
            </dl>
            <JobView title="Opening" job={incident.opening} />
            <h3>Timeline</h3>
            {incident.timeline.length === 0 ? (
              <p>None yet</p>
            ) : (
              <ol>
                {incident.timeline.map((item, idx) => (
                  <li key={idx}>
                    {new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}{" "}
                    <span className="kind">{item.kind}</span> {item.text}
                  </li>
                ))}
              </ol>
            )}
            <h3>Action items</h3>
            {incident.actionItems.length === 0 ? (
              <p>None yet</p>
            ) : (
              <ul>
                {incident.actionItems.map((item) => (
                  <li key={item.id}>
                    {item.text}
                    {item.owner ? ` (${item.owner})` : ""}
                  </li>
                ))}
              </ul>
            )}
            <JobView title="Postmortem" job={incident.postmortem} />
            {incident.similarIncidents.length > 0 && (
              <>
                <h3>Similar past incidents</h3>
                <ul>
                  {incident.similarIncidents.map((sim) => (
                    <li key={sim.id}>
                      INC-{sim.number} {sim.title}
                      {sim.resolvedAt && (
                        <span className="muted"> (resolved {new Date(sim.resolvedAt).toLocaleDateString()})</span>
                      )}
                      {sim.openActionItems.length > 0 && (
                        <ul>
                          {sim.openActionItems.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {incident.postmortem.markdown && (
              <>
                <h3>Postmortem draft</h3>
                <pre className="postmortem">{incident.postmortem.markdown}</pre>
              </>
            )}
          </>
        )}
      </aside>
    </div>
  );
}
