import type { ActivityItem, ChatMessage, Source } from "../shared/incident";

type SqlValue = string | number | boolean | null;
type Sql = (strings: TemplateStringsArray, ...values: SqlValue[]) => Record<string, SqlValue>[];

type Row = {
  seq: number;
  at: string;
  type: "message" | "notice";
  source: Source;
  author: string | null;
  data: string;
};

/** What a caller adds; the log assigns `seq`. */
export type NewActivity =
  | { at: string; type: "message"; source: Source; author?: string; message: ChatMessage }
  | { at: string; type: "notice"; source: Source; tone: "info" | "warning"; text: string; simulated?: boolean };

/**
 * An incident's activity feed in the agent's SQLite storage: chat messages (web now, Slack
 * later), the Guide's replies, and notices. `seq` orders it and is the SSE event id, so a
 * reconnecting browser asks for everything after the last one it saw.
 */
export class ActivityLog {
  private ready = false;

  constructor(private readonly sql: Sql) {}

  /** Adds an item. Returns null if a message with the same id is already in the log. */
  append(item: NewActivity): ActivityItem | null {
    this.ensure();
    const data =
      item.type === "message"
        ? JSON.stringify(item.message)
        : JSON.stringify({ tone: item.tone, text: item.text, ...(item.simulated ? { simulated: true } : {}) });
    const messageId = item.type === "message" ? item.message.id : null;
    const author = item.type === "message" ? (item.author ?? null) : null;
    const rows = this.sql`
      INSERT OR IGNORE INTO activity (at, type, source, author, message_id, data)
      VALUES (${item.at}, ${item.type}, ${item.source}, ${author}, ${messageId}, ${data})
      RETURNING seq`;
    const seq = rows[0]?.seq;
    return typeof seq === "number" ? { ...item, seq } : null;
  }

  /** Items after `seq`, oldest first. */
  after(seq: number, limit: number): ActivityItem[] {
    this.ensure();
    return (this.sql`SELECT * FROM activity WHERE seq > ${seq} ORDER BY seq LIMIT ${limit}` as Row[]).map(toItem);
  }

  /** The newest `limit` items, oldest first. */
  latest(limit: number): ActivityItem[] {
    this.ensure();
    const rows = this.sql`SELECT * FROM activity ORDER BY seq DESC LIMIT ${limit}` as Row[];
    return rows.reverse().map(toItem);
  }

  /** The newest `limit` chat messages, oldest first: the conversation the model sees. */
  messages(limit: number): ChatMessage[] {
    this.ensure();
    const rows = this.sql`SELECT * FROM activity WHERE type = 'message' ORDER BY seq DESC LIMIT ${limit}` as Row[];
    return rows.reverse().map((row) => JSON.parse(row.data) as ChatMessage);
  }

  /** The reporter's original message, for restarting an opening Workflow. */
  firstWebMessage(): ChatMessage | undefined {
    this.ensure();
    const [row] = this.sql`SELECT data FROM activity WHERE type = 'message' AND source = 'web' ORDER BY seq LIMIT 1` as Row[];
    return row ? JSON.parse(row.data) as ChatMessage : undefined;
  }

  hasMessage(id: string): boolean {
    this.ensure();
    return this.sql`SELECT 1 AS found FROM activity WHERE message_id = ${id}`.length > 0;
  }

  private ensure(): void {
    if (this.ready) return;
    this.sql`CREATE TABLE IF NOT EXISTS activity (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      type TEXT NOT NULL,
      source TEXT NOT NULL,
      author TEXT,
      message_id TEXT UNIQUE,
      data TEXT NOT NULL
    )`;
    this.ready = true;
  }
}

function toItem(row: Row): ActivityItem {
  if (row.type === "message") {
    return {
      seq: row.seq,
      at: row.at,
      type: "message",
      source: row.source,
      ...(row.author ? { author: row.author } : {}),
      message: JSON.parse(row.data) as ChatMessage,
    };
  }
  const { tone, text, simulated } = JSON.parse(row.data) as { tone: "info" | "warning"; text: string; simulated?: boolean };
  return { seq: row.seq, at: row.at, type: "notice", source: row.source, tone, text, ...(simulated ? { simulated } : {}) };
}
