import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, isTextUIPart, isToolUIPart } from "ai";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import type { ChatMessage } from "../shared/incident";
import { livePending } from "../shared/pending";
import { isNamed } from "../shared/roles";
import { AlertBar } from "./AlertBar";
import { agentPath, deleteIncident, retryOpening, workspaceId } from "./api";
import { FeedEntryView, type FeedEntry } from "./Feed";
import { usePendingDecider } from "./PendingDecision";
import { PortalMembership } from "./PortalMembership";
import { RecordPanel } from "./RecordPanel";
import { useRoleDecider } from "./RoleConfirm";
import { useSuspectDecider } from "./SuspectDecision";
import { useIncidentStream, type StreamState } from "./useIncidentStream";

const STREAM_LABELS: Record<StreamState, string> = {
  connecting: "Connecting…",
  live: "Live",
  reconnecting: "Reconnecting…",
  paused: "Paused",
  deleted: "Deleted",
};

export function IncidentPage({ id, name }: { id: string; name: string }) {
  const { incident, channels, requestedResponders, feed, state } = useIncidentStream(id);
  const membershipChannels = channels.filter(({ id, simulated }) => !simulated && (id === "slack" || id === "jira"));
  const [tab, setTab] = useState<"chat" | "record">("chat");
  const decider = useRoleDecider(id, name);
  const suspectDecider = useSuspectDecider(id, name);
  const pendingDecider = usePendingDecider(id, name);
  const responding = state === "live" && requestedResponders.some((person) => isNamed(person, name));

  useEffect(() => {
    if (!responding) return;
    const controller = new AbortController();
    let retry: ReturnType<typeof setTimeout>;
    const respond = async () => {
      try {
        await fetch(`${agentPath(id)}/respond`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name }),
          signal: controller.signal,
          keepalive: true,
        });
      } catch {
        // Retry while the stream still shows a request for this responder.
      }
      if (!controller.signal.aborted) retry = setTimeout(respond, 5000);
    };
    void respond();
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [id, name, responding]);

  const transport = useMemo(
    () =>
      new DefaultChatTransport<ChatMessage>({
        api: `${agentPath(id)}/chat`,
        // The agent keeps the conversation, so only the new message goes up.
        prepareSendMessagesRequest: ({ messages }) => ({
          body: {
            message: messages.at(-1),
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            workspace: workspaceId(),
            author: name,
          },
        }),
      }),
    [id, name],
  );
  const { messages, sendMessage, status, error, clearError } = useChat<ChatMessage>({ id, transport });

  // Saved items come over the stream; messages this browser is still sending or receiving are
  // shown after them until their saved copy arrives.
  const entries = useMemo<FeedEntry[]>(() => {
    const saved = new Set(feed.flatMap((item) => (item.type === "message" ? [item.message.id] : [])));
    const last = messages.at(-1)?.id;
    return [
      ...feed.map((item): FeedEntry => ({ kind: "item", item })),
      ...messages
        // A reply that failed before saying anything leaves an empty message behind; the error shows instead.
        .filter((message) => !saved.has(message.id) && (message.role === "user" || message.parts.some(isVisiblePart)))
        .map((message): FeedEntry => ({ kind: "pending", message, streaming: message.id === last && status === "streaming" })),
    ];
  }, [feed, messages, status]);

  const title = incident?.number ? `INC-${incident.number}${incident.title ? ` · ${incident.title}` : ""}` : "New incident";
  useEffect(() => {
    document.title = `${title} · Incident Guide`;
  }, [title]);

  return (
    <div className="incident-page">
      <header className="topbar">
        <a className="brand" href="/">
          Incident Guide
        </a>
        <div className="topbar-title">
          <h1>{title}</h1>
          {incident && (
            <div className="topbar-badges">
              <span className={`badge sev-${incident.severity ? incident.severity.toLowerCase() : "none"}`}>
                {incident.severity ?? "No severity"}
              </span>
              <span className={`badge status-${incident.status}`}>{incident.status}</span>
            </div>
          )}
        </div>
        <div className="topbar-actions">
          <span className={`stream-state ${state}`}>{STREAM_LABELS[state]}</span>
          <CopyLinkButton />
        </div>
      </header>

      {incident && state !== "deleted" && (
        <AlertBar
          incidentId={id}
          alerts={incident.alerts ?? {}}
          proposedRoles={incident.proposedRoles ?? {}}
          pendingChanges={livePending(incident)}
          channels={channels}
          decider={decider}
          pendingDecider={pendingDecider}
        />
      )}

      {incident && state !== "deleted" && membershipChannels.length > 0 && (
        <PortalMembership
          key={membershipChannels.map(({ id }) => id).join(",")}
          incidentId={id}
          destinations={membershipChannels.map(({ label }) => label)}
        />
      )}

      <nav className="tabs" aria-label="Incident views">
        <button type="button" aria-pressed={tab === "chat"} onClick={() => setTab("chat")}>
          Chat
        </button>
        <button type="button" aria-pressed={tab === "record"} onClick={() => setTab("record")}>
          Record
        </button>
      </nav>

      <div className="incident-layout" data-tab={tab}>
        <section className="chat-column" aria-label="Chat and activity">
          <FeedList entries={entries} thinking={status === "submitted"} />
          {state === "deleted" ? (
            <div className="deleted-banner" role="status">
              This incident was deleted. <a href="/">Back to the workspace</a>
            </div>
          ) : (
            <Composer
              disabled={status === "submitted" || status === "streaming"}
              error={error?.message}
              onDismissError={clearError}
              onSend={(text) => {
                clearError();
                void sendMessage({ text, metadata: { source: "web", author: name } });
              }}
              empty={entries.length === 0}
              name={name}
              calloutsEnabled={incident?.status !== "resolved"}
            />
          )}
        </section>
        <aside className="record-column" aria-label="Incident record">
          {incident ? (
            <RecordPanel
              incident={incident}
              channels={channels}
              decider={state === "deleted" ? undefined : decider}
              suspectDecider={state === "deleted" ? undefined : suspectDecider}
              onRetryOpening={state === "deleted" ? undefined : () => retryOpening(id)}
            />
          ) : (
            <p className="empty">Loading the record…</p>
          )}
          {incident && state !== "deleted" && <DeleteIncident id={id} />}
        </aside>
      </div>
    </div>
  );
}

function isVisiblePart(part: ChatMessage["parts"][number]): boolean {
  return (isTextUIPart(part) && part.text.trim() !== "") || isToolUIPart(part);
}

function FeedList({ entries, thinking }: { entries: FeedEntry[]; thinking: boolean }) {
  const list = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  // Follow new entries while the reader is at the bottom; leave them alone if they scrolled up.
  useEffect(() => {
    const element = list.current;
    if (element && pinned.current) element.scrollTop = element.scrollHeight;
  });

  return (
    <div
      className="feed"
      ref={list}
      onScroll={(event) => {
        const element = event.currentTarget;
        pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
      }}
      aria-live="polite"
    >
      {entries.length === 0 && (
        <div className="feed-empty">
          <h2>What's happening?</h2>
          <p>
            Describe the symptom, when it started and who is running the incident. The Guide opens the incident, keeps
            the record, and reminds you when an update is due.
          </p>
        </div>
      )}
      {entries.map((entry) => (
        <FeedEntryView key={entry.kind === "item" ? `seq-${entry.item.seq}` : `msg-${entry.message.id}`} entry={entry} />
      ))}
      {thinking && <p className="thinking">The Guide is thinking…</p>}
    </div>
  );
}

function Composer({
  disabled,
  error,
  onDismissError,
  onSend,
  empty,
  name,
  calloutsEnabled,
}: {
  disabled: boolean;
  error: string | undefined;
  onDismissError: () => void;
  onSend: (text: string) => void;
  empty: boolean;
  name: string;
  calloutsEnabled: boolean;
}) {
  const [text, setText] = useState("");
  const canSend = !disabled && text.trim() !== "";

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!canSend) return;
    onSend(text.trim());
    setText("");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <form className="composer" onSubmit={submit}>
      {error && (
        <div className="composer-error" role="alert">
          <span>{error}</span>
          <button type="button" className="link-button" onClick={onDismissError}>
            Dismiss
          </button>
        </div>
      )}
      <textarea
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
        rows={2}
        maxLength={4000}
        aria-label="Message to the Guide"
        aria-describedby={calloutsEnabled ? "composer-callout-hint" : undefined}
        placeholder={
          empty ? "e.g. Checkout API is throwing 5xx errors since 14:05. I'm IC." : "Tell the Guide what changed, or ask it something"
        }
      />
      <div className="composer-row">
        <div className="name-field">
          <span>Posting as {name}</span>
          {calloutsEnabled && <div id="composer-callout-hint">Call someone in with @Sam or {"@{Sam Lee}"}.</div>}
        </div>
        <button type="submit" className="primary" disabled={!canSend}>
          Send
        </button>
      </div>
    </form>
  );
}

function DeleteIncident({ id }: { id: string }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <section className="danger-zone">
      <button
        type="button"
        className="danger"
        disabled={busy}
        onClick={async () => {
          if (!window.confirm("Delete this incident? Its record, conversation and postmortem are removed for everyone, and this can't be undone.")) return;
          setBusy(true);
          const failure = await deleteIncident(id);
          if (failure) {
            setProblem(failure);
            setBusy(false);
          } else {
            window.location.assign("/");
          }
        }}
      >
        {busy ? "Deleting…" : "Delete incident"}
      </button>
      {problem && <p className="job-error">{problem}</p>}
    </section>
  );
}

function CopyLinkButton() {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="secondary"
      onClick={() => {
        void navigator.clipboard.writeText(window.location.href).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        });
      }}
    >
      {copied ? "Link copied" : "Copy link"}
    </button>
  );
}
