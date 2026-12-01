/**
 * Server-Sent Events from an agent to every open browser.
 *
 * Each stream starts with the current state, so a reconnecting browser is up to date at once;
 * the browser's EventSource reconnects by itself. Streams end after a few minutes to bound how
 * long they keep the agent in memory (see "Web app transport" in docs/DESIGN.md).
 */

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

  /** Opens a stream for one browser and sends it `first` straight away. */
  connect(event: string, first: unknown): Response {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const client: Client = { writer: writable.getWriter(), timers: [] };
    this.clients.add(client);

    this.write(client, `retry: ${RECONNECT_MS}\n\n`);
    this.write(client, format(event, first));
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
  send(event: string, data: unknown): void {
    if (this.clients.size === 0) return;
    const message = format(event, data);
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

function format(event: string, data: unknown): string {
  // JSON.stringify never emits raw newlines, so the payload is one `data:` line.
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
