import { afterEach, describe, expect, it, vi } from "vitest";
import { CALL_TIMEOUT_MS, CF_API, cloudflareClient, type CloudflareBudget } from "./cloudflare-api";
import { GRAPHQL_OPERATIONS, TELEMETRY_QUERY_IDS, type LiveCloudflareTarget, type TelemetryEndpoint, type TelemetryQueryBody } from "./types";

const NOW = Date.parse("2026-12-06T14:30:00.000Z");
const TOKEN = "FAKE_TOKEN_DO_NOT_USE_123";
const TARGET: LiveCloudflareTarget = {
  source: "cloudflare",
  accountId: "0".repeat(32),
  token: TOKEN,
  service: "checkout",
  worker: "acme-checkout",
};
const SCRIPT = "/workers/scripts/acme-checkout";
const VERSION = "00000000-0000-4000-8000-000000000000";
const AUDIT = "/logs/audit";
const SERIES = GRAPHQL_OPERATIONS.series;
const QUERY = `query ${SERIES} { viewer { __typename } }`;
const VARIABLES = {
  accountTag: TARGET.accountId,
  script: TARGET.worker,
  start: "2026-12-06T14:00:00.000Z",
  end: "2026-12-06T14:30:00.000Z",
};
const ENVELOPE = { success: true, result: [], errors: [], messages: [] };

function clientFor(fetcher: typeof fetch, options: Partial<CloudflareBudget> = {}) {
  return cloudflareClient(TARGET, { maxCalls: 8, deadline: NOW + 30_000, now: () => NOW, fetcher, ...options });
}

afterEach(() => vi.restoreAllMocks());

describe("Cloudflare read transport", () => {
  it("uses only the allowed methods and account paths, returning the v4 envelope or GraphQL data", async () => {
    const data = { viewer: { __typename: "Viewer" } };
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input) =>
      String(input).endsWith("/graphql") ? Response.json({ data, errors: null }) : Response.json(ENVELOPE),
    );
    const client = clientFor(fetcher);
    const timeframe = { from: NOW - 1_800_000, to: NOW };
    const paths = [`${SCRIPT}/deployments`, `${SCRIPT}/versions`, `${SCRIPT}/versions/${VERSION}`, AUDIT];

    for (const path of paths) {
      await expect(client.get(path, path === AUDIT ? { cursor: "next+page", limit: 500, since: undefined } : {})).resolves.toEqual(
        ENVELOPE,
      );
    }
    await expect(client.graphql(SERIES, QUERY, VARIABLES)).resolves.toEqual(data);
    await expect(
      client.telemetry("query", { queryId: TELEMETRY_QUERY_IDS.series, dry: true, timeframe, view: "calculations", parameters: { filters: [] } }),
    ).resolves.toEqual(ENVELOPE);
    await expect(client.telemetry("keys", { ...timeframe })).resolves.toEqual(ENVELOPE);
    await expect(client.telemetry("values", { key: "$metadata.service", type: "string", timeframe })).resolves.toEqual(ENVELOPE);

    const base = `${CF_API}/accounts/${TARGET.accountId}`;
    expect(fetcher.mock.calls.map(([url, init]) => [init?.method, String(url)])).toEqual([
      ...paths.slice(0, 3).map((path) => ["GET", base + path]),
      ["GET", `${base}${AUDIT}?cursor=next%2Bpage&limit=500`],
      ["POST", `${CF_API}/graphql`],
      ...["query", "keys", "values"].map((name) => ["POST", `${base}/workers/observability/telemetry/${name}`]),
    ]);
    for (const [, init] of fetcher.mock.calls) {
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);
    }
    expect(JSON.parse(String(fetcher.mock.calls[4]?.[1]?.body))).toMatchObject({ query: QUERY, variables: VARIABLES });
    expect(client.calls).toBe(8);
  });

  it("refuses disallowed paths and a mutation anywhere in a GraphQL request before fetching", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = clientFor(fetcher);
    for (const path of [
      "/graphql",
      "/workers/scripts/acme-checkout",
      `${SCRIPT}/content`,
      `${SCRIPT}/versions/../deployments`,
      `${SCRIPT}/versions/%2e%2e`,
      `${SCRIPT}/deployments?extra=1`,
      "https://example.invalid/logs/audit",
    ]) {
      await expect(client.get(path)).rejects.toMatchObject({ name: "CloudflareError" });
    }
    await expect(client.telemetry("delete" as TelemetryEndpoint, {})).rejects.toMatchObject({ name: "CloudflareError" });
    // A query that isn't a dry run would save its run and results on the account.
    const saved: TelemetryQueryBody = { queryId: TELEMETRY_QUERY_IDS.series, timeframe: { from: NOW - 60_000, to: NOW }, view: "calculations", parameters: { filters: [] } };
    await expect(client.telemetry("query", saved)).rejects.toMatchObject({ kind: "query" });
    await expect(client.telemetry("query", { ...saved, dry: false })).rejects.toMatchObject({ kind: "query" });
    await expect(client.graphql(SERIES, "mutation { change }", VARIABLES)).rejects.toMatchObject({ kind: "query" });
    await expect(client.graphql(SERIES, `${QUERY}\nmutation { change }`, VARIABLES)).rejects.toMatchObject({ kind: "query" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(client.calls).toBe(0);
  });

  it("reports a redirect with one request", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.redirect("https://example.invalid/", 307));
    await expect(clientFor(fetcher).get(AUDIT)).rejects.toMatchObject({ kind: "http", status: 307 });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ redirect: "manual" }));
  });

  it("times out an aborted fetch with an 8 second per-call limit", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const fetcher = vi.fn<typeof fetch>().mockImplementation(
      (_input, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }),
    );
    const result = expect(clientFor(fetcher).get(AUDIT)).rejects.toMatchObject({ kind: "timeout" });
    controller.abort();
    await result;
    expect(timeout).toHaveBeenCalledExactlyOnceWith(CALL_TIMEOUT_MS);
    expect(CALL_TIMEOUT_MS).toBe(8_000);
  });

  it("honors the call budget and the remaining deadline", async () => {
    let now = NOW;
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(ENVELOPE));
    const client = clientFor(fetcher, { maxCalls: 1, deadline: NOW + 100, now: () => now });
    await client.get(AUDIT);
    await expect(client.get(AUDIT)).rejects.toMatchObject({ kind: "budget" });
    expect(client.calls).toBe(1);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(100);

    now += 100;
    const expired = clientFor(fetcher, { deadline: now, now: () => now });
    await expect(expired.get(AUDIT)).rejects.toMatchObject({ kind: "timeout" });
    expect(expired.calls).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "not_found"],
    [429, "rate_limited"],
    [503, "http"],
  ])("maps HTTP %i to %s without copying its body", async (status, kind) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(TOKEN, { status, headers: { "retry-after": "42" } }));
    const request = clientFor(fetcher).get(AUDIT);
    await expect(request).rejects.toMatchObject({ kind, status, ...(status === 429 ? { retryAfter: 42 } : {}) });
    await expect(request).rejects.not.toThrow(TOKEN);
  });

  it("keeps the longest pause a 429 asked for, even after the caller caught it", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "120" } }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "30" } }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": new Date(NOW + 300_000).toUTCString() } }))
      .mockResolvedValueOnce(Response.json(ENVELOPE));
    const client = clientFor(fetcher);
    expect(client.retryAfter).toBeUndefined();
    await client.get(AUDIT).catch(() => undefined);
    expect(client.retryAfter).toBe(120);
    await client.get(AUDIT).catch(() => undefined);
    expect(client.retryAfter).toBe(120);
    await client.get(AUDIT).catch(() => undefined);
    expect(client.retryAfter).toBe(300);
    await client.get(AUDIT);
    expect(client.retryAfter).toBe(300);
  });

  it("asks for no pause after other failures or a 429 without Retry-After", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { "retry-after": "42" } }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    const client = clientFor(fetcher);
    await expect(client.get(AUDIT)).rejects.toMatchObject({ kind: "http" });
    await expect(client.get(AUDIT)).rejects.toMatchObject({ kind: "rate_limited" });
    expect(client.retryAfter).toBeUndefined();
  });

  it("keeps fetch failures, malformed JSON and v4 errors free of credentials", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error(`Authorization: Bearer ${TOKEN}`))
      .mockResolvedValueOnce(new Response(TOKEN))
      .mockResolvedValueOnce(Response.json({ success: false, errors: [{ message: TOKEN }] }));
    const client = clientFor(fetcher);
    for (const kind of ["http", "bad_response", "http"]) {
      const request = client.get(AUDIT);
      await expect(request).rejects.toMatchObject({ kind });
      await expect(request).rejects.not.toThrow(TOKEN);
    }
  });

  it.each([200, 400])("keeps only safe GraphQL field names in an HTTP %i query error", async (status) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      data: null,
      errors: [
        { message: 'Cannot query field "datetimeMinute" on type "WorkerInvocation".' },
        { message: `Cannot query field "${TOKEN}" on type "WorkerInvocation".` },
        { message: `Authorization: Bearer ${TOKEN}` },
      ],
    }, { status }));
    const request = clientFor(fetcher).graphql(SERIES, QUERY, VARIABLES);
    await expect(request).rejects.toMatchObject({ kind: "query", fields: ["datetimeMinute"], message: expect.stringContaining("datetimeMinute") });
    await expect(request).rejects.not.toThrow(TOKEN);
  });
});
