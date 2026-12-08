import type { OutboxEvent } from "./types";

type SqlValue = string | number | boolean | null;
type Sql = (strings: TemplateStringsArray, ...values: SqlValue[]) => Record<string, SqlValue>[];

/** Seconds to wait after the 1st, 2nd, 3rd and 4th failed attempt. The 5th failure parks the channel. */
export const RETRY_DELAYS_S = [5, 30, 120, 600] as const;

const MAX_ERROR_CHARS = 300;

export type OutboxRow = {
  id: number;
  channel: string;
  event: OutboxEvent;
  /** Failed attempts so far. */
  attempts: number;
  /** When it may be tried next, in ms since the epoch. */
  nextAt: number;
  parked: boolean;
  lastError: string | null;
};

type Row = {
  id: number;
  channel: string;
  event: string;
  attempts: number;
  next_at: number;
  parked: number;
  last_error: string | null;
};

/**
 * An incident's outbox in its agent's SQLite storage (#14): one row per event per subscribed
 * channel, added in the same transaction as the record change that caused it. Each channel's rows
 * are delivered oldest first, one at a time, so a channel sees changes in the order they happened.
 * A row that keeps failing parks its channel: nothing more goes to it until someone retries, so
 * the order holds and nothing is skipped. See "Keeping channels in step" in docs/DESIGN.md.
 */
export class Outbox {
  private ready = false;

  constructor(private readonly sql: Sql) {}

  add(channel: string, event: OutboxEvent, now: number): number {
    this.ensure();
    const [row] = this.sql`INSERT INTO outbox (channel, event, next_at)
      VALUES (${channel}, ${JSON.stringify(event)}, ${now}) RETURNING id` as { id: number }[];
    return row!.id;
  }

  /** The channel's oldest undelivered row: the only one that may be sent next. */
  head(channel: string): OutboxRow | null {
    this.ensure();
    const [row] = this.sql`SELECT * FROM outbox WHERE channel = ${channel} ORDER BY id LIMIT 1` as Row[];
    return row ? toRow(row) : null;
  }

  delivered(id: number): void {
    this.ensure();
    this.sql`DELETE FROM outbox WHERE id = ${id}`;
  }

  /** Records a failed attempt. Returns when to try again (ms), or null if the channel is now parked. */
  failed(id: number, error: string, now: number): number | null {
    this.ensure();
    const [row] = this.sql`SELECT attempts FROM outbox WHERE id = ${id}` as { attempts: number }[];
    const attempts = (row?.attempts ?? 0) + 1;
    const delay = RETRY_DELAYS_S[attempts - 1];
    const message = error.length > MAX_ERROR_CHARS ? `${error.slice(0, MAX_ERROR_CHARS - 1)}…` : error;
    const nextAt = delay === undefined ? now : now + delay * 1000;
    const parked = delay === undefined ? 1 : 0;
    this.sql`UPDATE outbox SET attempts = ${attempts}, next_at = ${nextAt}, parked = ${parked}, last_error = ${message}
             WHERE id = ${id}`;
    return parked ? null : nextAt;
  }

  /** Unparks a channel so it is tried again now. Returns false if it wasn't parked. */
  retry(channel: string, now: number): boolean {
    this.ensure();
    const rows = this.sql`UPDATE outbox SET parked = 0, attempts = 0, next_at = ${now}
                          WHERE channel = ${channel} AND parked = 1 RETURNING id`;
    return rows.length > 0;
  }

  /** Channels with rows still to deliver. */
  channels(): string[] {
    this.ensure();
    return this.sql`SELECT DISTINCT channel FROM outbox ORDER BY channel`.map((row) => String(row.channel));
  }

  /** How a channel stands: rows waiting, and whether it is parked (and why). */
  health(channel: string): { waiting: number; parked: boolean; lastError?: string } {
    this.ensure();
    const [count] = this.sql`SELECT COUNT(*) AS waiting FROM outbox WHERE channel = ${channel}` as { waiting: number }[];
    const head = this.head(channel);
    return {
      waiting: count?.waiting ?? 0,
      parked: head?.parked ?? false,
      ...(head?.lastError ? { lastError: head.lastError } : {}),
    };
  }

  private ensure(): void {
    if (this.ready) return;
    this.sql`CREATE TABLE IF NOT EXISTS outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      event TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      parked INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    )`;
    this.sql`CREATE INDEX IF NOT EXISTS outbox_by_channel ON outbox (channel, id)`;
    this.ready = true;
  }
}

function toRow(row: Row): OutboxRow {
  return {
    id: row.id,
    channel: row.channel,
    event: JSON.parse(row.event) as OutboxEvent,
    attempts: row.attempts,
    nextAt: row.next_at,
    parked: row.parked === 1,
    lastError: row.last_error,
  };
}

/** Inbound event ids already handled, so a webhook retried or sent twice changes nothing. */
export class SeenEvents {
  private ready = false;

  constructor(private readonly sql: Sql) {}

  /** True the first time an event id is seen for its channel. */
  firstTime(channel: string, id: string, now: number): boolean {
    this.ensure();
    const rows = this.sql`INSERT OR IGNORE INTO inbound_seen (channel, id, at) VALUES (${channel}, ${id}, ${now}) RETURNING id`;
    return rows.length > 0;
  }

  private ensure(): void {
    if (this.ready) return;
    this.sql`CREATE TABLE IF NOT EXISTS inbound_seen (
      channel TEXT NOT NULL,
      id TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (channel, id)
    )`;
    this.ready = true;
  }
}

/**
 * The newest time a channel reported a change to each field (status, severity), kept even when
 * the value already matched the record. Webhooks can arrive out of order: without this, a change
 * that was undone in Jira could arrive after its undo and win.
 */
export class FieldChangeTimes {
  private ready = false;

  constructor(private readonly sql: Sql) {}

  /** Notes a reported change at `at` (ms). Returns the newest time noted for the field before it. */
  note(field: string, at: number): number | undefined {
    this.ensure();
    const [row] = this.sql`SELECT at FROM inbound_field_at WHERE field = ${field}` as { at: number }[];
    if (Number.isFinite(at)) {
      this.sql`INSERT INTO inbound_field_at (field, at) VALUES (${field}, ${at})
               ON CONFLICT (field) DO UPDATE SET at = MAX(at, excluded.at)`;
    }
    return row?.at;
  }

  /** The newest time noted for the field, without noting one. */
  latest(field: string): number | undefined {
    this.ensure();
    const [row] = this.sql`SELECT at FROM inbound_field_at WHERE field = ${field}` as { at: number }[];
    return row?.at;
  }

  private ensure(): void {
    if (this.ready) return;
    this.sql`CREATE TABLE IF NOT EXISTS inbound_field_at (field TEXT PRIMARY KEY, at INTEGER NOT NULL)`;
    this.ready = true;
  }
}
