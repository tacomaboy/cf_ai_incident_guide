import { getToolName, isTextUIPart, isToolUIPart } from "ai";
import type { ActivityItem, ChatMessage, Source } from "../shared/incident";
import { formatTime } from "./api";
import { Markdown } from "./Markdown";

const SOURCE_LABELS: Record<Source, string> = {
  web: "Web",
  slack: "Slack",
  jira: "Jira",
  github: "GitHub",
  cloudflare: "Cloudflare",
  guide: "Guide",
};

/** The record tools, as the feed names them. */
const TOOL_LABELS: Record<string, string> = {
  add_timeline_event: "Timeline",
  set_severity: "Severity",
  set_status: "Status",
  set_service: "Service",
  assign_role: "Role",
  set_impact: "Impact",
  add_action_item: "Action item",
  resolve_incident: "Resolve",
  find_recent_changes: "Changes",
  query_metrics: "Metrics",
  mark_suspect: "Change",
};

/** One entry in the feed: a saved activity item, or a message still in flight in this browser. */
export type FeedEntry =
  | { kind: "item"; item: ActivityItem }
  | { kind: "pending"; message: ChatMessage; streaming: boolean };

export function FeedEntryView({ entry }: { entry: FeedEntry }) {
  if (entry.kind === "pending") {
    const { message, streaming } = entry;
    return (
      <MessageView
        message={message}
        source={message.role === "user" ? "web" : "guide"}
        author={message.metadata?.author}
        at={null}
        pending={message.role === "user" ? "Sending…" : streaming ? "Writing…" : null}
      />
    );
  }
  const { item } = entry;
  if (item.type === "notice") {
    return (
      <div
        className={`notice ${item.tone}${item.simulated ? " simulated" : ""}`}
        role={item.tone === "warning" ? "status" : undefined}
      >
        <span className="notice-icon" aria-hidden="true">
          {item.tone === "warning" ? "!" : "i"}
        </span>
        <div className="notice-body">
          {item.simulated && (
            // What a channel that isn't connected would have posted (#14).
            <header className="message-meta">
              <span className={`source source-${item.source}`}>{SOURCE_LABELS[item.source]}</span>
              <span className="simulated-tag" title="Not connected: this is what it would have received">
                simulated
              </span>
            </header>
          )}
          <Markdown text={item.text} />
        </div>
        <time className="when" dateTime={item.at}>
          {formatTime(item.at)}
        </time>
      </div>
    );
  }
  return <MessageView message={item.message} source={item.source} author={item.author} at={item.at} pending={null} />;
}

function MessageView({
  message,
  source,
  author,
  at,
  pending,
}: {
  message: ChatMessage;
  source: Source;
  author: string | undefined;
  at: string | null;
  pending: string | null;
}) {
  const fromGuide = message.role === "assistant";
  const who = fromGuide ? "Guide" : (author ?? "Someone");
  return (
    <article className={`message ${fromGuide ? "from-guide" : "from-person"}`}>
      <header className="message-meta">
        <span className="author">{who}</span>
        {!fromGuide && <span className={`source source-${source}`}>{SOURCE_LABELS[source]}</span>}
        {at && (
          <time className="when" dateTime={at}>
            {formatTime(at)}
          </time>
        )}
        {pending && <span className="pending">{pending}</span>}
      </header>
      <div className="message-body">
        {message.parts.map((part, index) => {
          if (isTextUIPart(part)) {
            if (!part.text.trim()) return null;
            return fromGuide ? (
              <Markdown key={index} text={part.text} />
            ) : (
              <p key={index} className="plain">
                {part.text}
              </p>
            );
          }
          if (isToolUIPart(part)) return <ToolChip key={index} name={getToolName(part)} part={part} />;
          return null;
        })}
      </div>
    </article>
  );
}

/** Tool results carry UTC times for the model; people read them in local time. */
function localTimes(text: string): string {
  return text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z/g, (iso) => formatTime(iso));
}

/** A record tool's progress or result. */
function ToolChip({ name, part }: { name: string; part: { state: string; output?: unknown; errorText?: string } }) {
  const label = TOOL_LABELS[name] ?? name;
  if (part.state === "output-available") {
    const output = part.output as
      | { ok?: boolean; message?: string; error?: string; awaiting?: { id: string; summary: string } }
      | undefined;
    if (output?.ok === false) {
      if (output.awaiting) {
        return (
          <span className="tool-chip" title={output.awaiting.summary}>
            {label}: awaiting confirmation
          </span>
        );
      }
      return (
        <span className="tool-chip rejected" title={output.error}>
          {label}: not recorded
        </span>
      );
    }
    return <span className="tool-chip done">{output?.message ? localTimes(output.message) : label}</span>;
  }
  if (part.state === "output-error") {
    return (
      <span className="tool-chip rejected" title={part.errorText}>
        {label}: failed
      </span>
    );
  }
  return <span className="tool-chip running">{label}…</span>;
}
