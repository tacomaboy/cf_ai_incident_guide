import { describe, expect, it, vi } from "vitest";
import { cloudflareClient } from "./cloudflare-api";
import { redactLogText } from "./findings";
import { exceptionsBody, pathsBody, readLogScope, readLogSeries, seriesBody } from "./telemetry";
import { TELEMETRY_KEYS } from "./types";

vi.mock("./findings", () => ({
  redactLogText: vi.fn((text: string) => text.replace(/[\w.]+@example\.test/g, "[redacted]").slice(0, 120)),
}));

const window = { worker: "acme-checkout", from: "2026-12-06T14:00:00.000Z", to: "2026-12-06T14:03:00.000Z" };
const from = Date.parse(window.from);
const to = Date.parse(window.to);
const keys = TELEMETRY_KEYS;

function clientFor(...responses: Response[]) {
  const fetcher = vi.fn<typeof fetch>();
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
  return cloudflareClient({
    source: "cloudflare", accountId: "a".repeat(32), token: "fake-read-token", worker: window.worker, service: "checkout",
  }, { maxCalls: 8, deadline: 30_000, now: () => 0, fetcher });
}

function envelope(result: object): Response {
  return Response.json({ success: true, errors: [], messages: [], result });
}

function calculation(result: object): Response {
  return envelope({ calculations: [{ calculation: "COUNT", ...result }] });
}

function aggregate(count: number, dimensions: Record<string, string | number>, sampleInterval = 1) {
  return { count, sampleInterval, groups: Object.entries(dimensions).map(([key, value]) => ({ key, value })) };
}

function event(error?: string, versionId?: string, message?: string) {
  return {
    timestamp: from,
    $metadata: { id: "fake-event", error, message },
    $workers: { scriptVersion: { id: versionId } },
  };
}

describe("Workers Logs query bodies", () => {
  it("uses millisecond bounds and filters on the Worker first", () => {
    const series = seriesBody(window);
    const paths = pathsBody(window);
    const exceptions = exceptionsBody(window);
    for (const body of [series, paths, exceptions]) {
      expect(body.timeframe).toEqual({ from, to });
      expect(body.parameters.filters[0]).toEqual({ key: keys.service, operation: "eq", type: "string", value: window.worker });
    }
    expect(series).toMatchObject({ queryId: "incident-guide-series", view: "calculations", granularity: 3 });
    expect(series.parameters.calculations).toEqual([{ operator: "count", alias: "requests" }]);
    expect(series.parameters.groupBys).toEqual([
      { type: "string", value: keys.outcome },
      { type: "number", value: keys.status },
    ]);
    expect(paths).toMatchObject({ queryId: "incident-guide-paths", view: "calculations", chartType: "aggregate" });
    expect(paths.parameters.groupBys).toEqual([
      { type: "string", value: keys.path },
      { type: "number", value: keys.status },
    ]);
    expect(exceptions).toMatchObject({ queryId: "incident-guide-exceptions", view: "events", limit: 20 });
    expect(exceptions.parameters.filters[1]).toEqual({ key: keys.error, operation: "exists", type: "string" });
  });
});

describe("Workers Logs response parsing", () => {
  it("counts a failed outcome or HTTP 5xx once and uses the estimated count without extrapolation", async () => {
    const client = clientFor(calculation({ series: [
      { time: "2026-12-06T14:01:25Z", data: [{ value: 8, groups: [{ key: keys.status, value: "503" }] }] },
      { time: from, data: [
        aggregate(12, { [keys.outcome]: "ok", [keys.status]: 200 }),
        aggregate(3, { [keys.outcome]: "ok", [keys.status]: 500 }),
        { ...aggregate(4, { [keys.outcome]: "exception", [keys.status]: 502 }, 2), value: 2 },
        aggregate(1, { [keys.outcome]: "exception" }),
        aggregate(100, {}),
        { groups: [{ key: keys.outcome, value: "ok" }] },
      ] },
      { time: to, data: [aggregate(15, { [keys.status]: 500 })] },
      { time: "bad timestamp", data: [] },
      { time: from + 120_000 },
      null,
    ] }));
    expect(await readLogSeries(client, window)).toEqual({
      ...window, source: "logs", sampled: true, buckets: [
        { minute: window.from, requests: 20, failed: 8 },
        { minute: "2026-12-06T14:01:00.000Z", requests: 8, failed: 8 },
      ],
    });
  });

  it("sums paths and HTTP statuses and redacts the three most common distinct exceptions", async () => {
    const client = clientFor(
      calculation({ aggregates: [
        aggregate(15, { [keys.path]: "/checkout", [keys.status]: 200 }),
        aggregate(5, { [keys.path]: "/checkout", [keys.status]: 500 }),
        aggregate(4, { [keys.path]: "/cart", [keys.status]: 500 }),
        aggregate(2, { [keys.status]: 200 }),
      ] }),
      envelope({ events: { events: [
        event("one-time failure"),
        event("timeout for first@example.test", "bad-version"),
        event(undefined, "old-version", "database closed"),
        { timestamp: from },
        event("timeout for second@example.test", "bad-version"),
        event("database closed", "new-version"),
        event("timeout for third@example.test", "bad-version"),
        event("queue full"),
        event("queue full"),
      ] } }),
    );
    expect(await readLogScope(client, window)).toEqual({
      paths: [
        { path: "/checkout", requests: 20, failed: 5 },
        { path: "/cart", requests: 4, failed: 4 },
      ],
      statuses: [{ status: "200", requests: 17, source: "logs" }, { status: "500", requests: 9, source: "logs" }],
      exceptions: [
        { message: "timeout for [redacted]", count: 3, versionId: "bad-version" },
        { message: "database closed", count: 2 },
        { message: "queue full", count: 2 },
      ],
      versions: [],
      missing: [],
    });
    expect(redactLogText).toHaveBeenCalledWith("timeout for first@example.test");
  });

  it("redacts request paths and caps them at 120 characters, counting paths that differ only there as one", async () => {
    // The real redaction: anyone can send a path, so it is treated like exception text.
    const { redactLogText: real } = await vi.importActual<typeof import("./findings")>("./findings");
    const stub = vi.mocked(redactLogText).getMockImplementation();
    vi.mocked(redactLogText).mockImplementation(real);
    try {
      const long = `/search/${"q".repeat(200)}`;
      const client = clientFor(
        calculation({ aggregates: [
          aggregate(3, { [keys.path]: "/users/ann@example.test/orders/12345678", [keys.status]: 500 }),
          aggregate(2, { [keys.path]: "/users/bob@example.test/orders/87654321", [keys.status]: 500 }),
          aggregate(1, { [keys.path]: "/from/192.0.2.1/ed9e99b2-5ecd-4a2e-ae82-b844c2ae0f93", [keys.status]: 200 }),
          aggregate(1, { [keys.path]: long, [keys.status]: 200 }),
        ] }),
        envelope({ events: { events: [] } }),
      );
      const { paths } = await readLogScope(client, window);
      expect(paths).toEqual([
        { path: "/users/[redacted]/orders/[redacted]", requests: 5, failed: 5 },
        { path: "/from/[redacted]/[redacted]", requests: 1, failed: 0 },
        { path: long.slice(0, 120), requests: 1, failed: 0 },
      ]);
    } finally {
      vi.mocked(redactLogText).mockImplementation(stub!);
    }
  });

  it("keeps exceptions when the path read fails and reports the missing breakdowns", async () => {
    const client = clientFor(new Response(null, { status: 403 }), envelope({ events: { events: [event("timeout")] } }));
    expect(await readLogScope(client, window)).toEqual({
      paths: [], statuses: [], exceptions: [{ message: "timeout", count: 1 }], versions: [], missing: ["paths", "statuses"],
    });
  });

  it("reports unavailable shape sections without throwing for missing fields", async () => {
    const client = clientFor(envelope({}), calculation({}), envelope({ events: {} }));
    expect(await readLogSeries(client, window)).toEqual({ ...window, source: "logs", sampled: false, buckets: [] });
    expect(await readLogScope(client, window)).toEqual({
      paths: [], statuses: [], exceptions: [], versions: [], missing: ["paths", "statuses", "exceptions"],
    });
  });
});
