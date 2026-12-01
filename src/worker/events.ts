/**
 * Server-Sent Events from an agent to every open browser.
 *
 * Each stream starts with whatever the caller passes (the current state, then the events the
 * browser missed), so a reconnecting browser catches up at once; the browser's EventSource
 * reconnects by itself and sends the last `id` it saw. Streams end after a few minutes to bound
 * how long they keep the agent in memory (see "Web app transport" in docs/DESIGN.md).
 */

export type ServerEvent = { event: string; data: unknown; id?: number };

const encoder = new TextEncoder();
const KEEPALIVE_MS = 25_000;
const MAX_STREAM_MS = 5 * 60_000;
const RECONNECT_MS = 3_000;

type Client = {
  writer: WritableStreamDefaultWriter<Uint8Array>;
  timers: ReturnType<typeof setInterval>[];
};

export class EventHub {
  private readonly clients = new Set<Client>();

  /** Opens a stream for one browser and sends it `initial` straight away. */
  connect(initial: ServerEvent[]): Response {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const client: Client = { writer: writable.getWriter(), timers: [] };
    this.clients.add(client);

    this.write(client, `retry: ${RECONNECT_MS}\n\n`);
    for (const item of initial) this.write(client, format(item));
    client.timers.push(setInterval(() => this.write(client, ": keepalive\n\n"), KEEPALIVE_MS));
    client.timers.push(setTimeout(() => this.drop(client), MAX_STREAM_MS));

    return new Response(readable, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
      },
    });
  }

  /** Sends one event to every open stream. */
  send(item: ServerEvent): void {
    if (this.clients.size === 0) return;
    const message = format(item);
    for (const client of this.clients) this.write(client, message);
  }

  get size(): number {
    return this.clients.size;
  }

  private write(client: Client, text: string): void {
    // Not awaited: a slow browser must not hold up the agent. A failed write means it left.
    client.writer.write(encoder.encode(text)).catch(() => this.drop(client));
  }

  private drop(client: Client): void {
    if (!this.clients.delete(client)) return;
    for (const timer of client.timers) clearTimeout(timer);
    client.writer.close().catch(() => {});
  }
}

function format({ event, data, id }: ServerEvent): string {
  // JSON.stringify never emits raw newlines, so the payload is one `data:` line. Events without
  // an id leave the browser's last event id as it was.
  const idLine = id === undefined ? "" : `id: ${id}\n`;
  return `event: ${event}\n${idLine}data: ${JSON.stringify(data)}\n\n`;
}

/** The last event id a browser saw: the Last-Event-ID header on a reconnect, or ?after= on a fresh stream. */
export function lastEventId(request: Request): number | null {
  const header = Number(request.headers.get("last-event-id") ?? NaN);
  const query = Number(new URL(request.url).searchParams.get("after") ?? NaN);
  const best = Math.max(Number.isInteger(header) ? header : -1, Number.isInteger(query) ? query : -1);
  return best >= 0 ? best : null;
}
