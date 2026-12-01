import { useEffect, useMemo, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, getToolName, isToolUIPart } from "ai";
import type { UIMessage } from "ai";
import type { Incident, IncidentSnapshot } from "../shared/incident";

export function IncidentPage({ id }: { id: string }) {
  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: "/agents/incident-agent/" + encodeURIComponent(id) + "/chat",
        body: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
      }),
    [id],
  );

  const [incident, setIncident] = useState<Incident | null>(null);

  async function loadRecord() {
    try {
      const res = await fetch("/agents/incident-agent/" + encodeURIComponent(id));
      if (res.ok) {
        const body = (await res.json()) as IncidentSnapshot;
        setIncident(body.state);
      }
    } catch {
      // Ignore fetch errors; keep the record already shown.
    }
  }

  useEffect(() => {
    void loadRecord();
  }, [id]);

  const { messages, sendMessage, status, error, stop, clearError } = useChat({
    id,
    transport,
    onFinish: () => void loadRecord(),
  });

  const [input, setInput] = useState("");

  // After a failed reply the user can simply send again.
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
              {incident.resolvedAt && (
                <>
                  <dt>Resolved</dt>
                  <dd>{new Date(incident.resolvedAt).toLocaleString()}</dd>
                </>
              )}
            </dl>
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
          </>
        )}
      </aside>
    </div>
  );
}
