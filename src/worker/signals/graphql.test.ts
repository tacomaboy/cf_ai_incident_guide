import { beforeEach, describe, expect, it, vi } from "vitest";

const window = { worker: "acme-checkout", from: "2026-12-06T14:00:00.000Z", to: "2026-12-06T14:03:00.000Z" };
const accountId = "a".repeat(32);
const target = { source: "cloudflare", accountId, token: "fake-read-token", service: "checkout", worker: window.worker } as const;
const row = (dimensions: Record<string, string>, requests: number, errors: number) => ({
  dimensions,
  sum: { requests, errors },
});

function data(account: object): Response {
  return Response.json({ data: { viewer: { accounts: [account] } }, errors: null });
}

function schemaError(field: string): Response {
  return Response.json({ data: null, errors: [{ message: `Cannot query field "${field}" on type "WorkersDimensions".` }] });
}

/** A GraphQL error whose message names no field. */
function unnamedError(): Response {
  return Response.json({ data: null, errors: [{ message: "Something went wrong." }] });
}

/** A scope answer with every node and quantile. */
const fullScope = {
  byVersion: [row({ scriptVersion: "bad-version" }, 12, 7)],
  byColo: [row({ coloCode: "DFW" }, 12, 7)],
  byStatus: [row({ status: "scriptThrewException" }, 7, 7), row({ status: "success" }, 5, 0)],
  overall: [{ quantiles: { cpuTimeP50: 1000, cpuTimeP99: 2500, wallTimeP50: 3800, wallTimeP99: 12_000 } }],
};

async function clients(...responses: Response[]) {
  const [{ cloudflareClient }, analytics] = await Promise.all([import("./cloudflare-api"), import("./graphql")]);
  const fetcher = vi.fn<typeof fetch>();
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
  const client = cloudflareClient(target, { maxCalls: 8, deadline: 30_000, now: () => 0, fetcher });
  const sent = (index: number) => JSON.parse(String(fetcher.mock.calls[index]?.[1]?.body));
  return { client, fetcher, sent, ...analytics };
}

beforeEach(() => vi.resetModules());

describe("Workers invocation analytics", () => {
  it("reads sampled per-minute counts in UTC within the requested window", async () => {
    const { client, sent, readInvocationSeries } = await clients(data({ workersInvocationsAdaptive: [
      { ...row({ datetimeMinute: "2026-12-06T08:01:00-06:00" }, 30, 6), avg: { sampleInterval: 3 } },
      row({ datetimeMinute: window.from }, 20, 0),
      row({ datetimeMinute: window.to }, 40, 20),
      row({ datetimeMinute: "invalid" }, 10, 3),
      { dimensions: { datetimeMinute: "2026-12-06T14:02:00Z" } },
      null,
    ] }));
    expect(await readInvocationSeries(client, window)).toEqual({
      ...window, sampled: true, source: "metrics", buckets: [
        { minute: window.from, requests: 20, failed: 0 },
        { minute: "2026-12-06T14:01:00.000Z", requests: 30, failed: 6 },
      ],
    });
    const { query, variables } = sent(0);
    expect(variables).toEqual({ accountTag: accountId, script: window.worker, start: window.from, end: window.to });
    expect(query).toContain("query IncidentGuideSeries($accountTag: string!, $script: string!, $start: Time!, $end: Time!)");
    expect(query).toContain("limit: 5000");
    expect(query).toContain("orderBy: [datetimeMinute_ASC]");
    expect(query).toContain("datetime_geq: $start, datetime_lt: $end");
    // Without it the sampled flag could never be set.
    expect(query).toContain("avg { sampleInterval }");
  });

  it("retries without a refused avg { sampleInterval } and keeps it off", async () => {
    const minuteRows = () => data({ workersInvocationsAdaptive: [row({ datetimeMinute: window.from }, 20, 1)] });
    const { client, fetcher, sent, readInvocationSeries } = await clients(schemaError("avg"), minuteRows(), minuteRows());
    expect(await readInvocationSeries(client, window)).toMatchObject({ sampled: false, buckets: [{ minute: window.from, requests: 20, failed: 1 }] });
    expect(sent(0).query).toContain("avg { sampleInterval }");
    expect(sent(1).query).not.toContain("avg");
    expect(sent(1).query).toContain("datetimeMinute_ASC");
    await readInvocationSeries(client, window);
    expect(sent(2).query).toBe(sent(1).query);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("keeps minute buckets on the retry after an error that names no field", async () => {
    const { client, sent, readInvocationSeries } = await clients(
      unnamedError(),
      data({ workersInvocationsAdaptive: [row({ datetimeMinute: window.from }, 20, 0)] }),
    );
    expect((await readInvocationSeries(client, window)).buckets).toEqual([{ minute: window.from, requests: 20, failed: 0 }]);
    expect(sent(1).query).toContain("orderBy: [datetimeMinute_ASC]");
    expect(sent(1).query).not.toContain("avg");
  });

  it("never returns a per-second series cut short at the row limit as complete", async () => {
    // 150 minutes at a request a second: grouped by `datetime`, 9,000 rows, oldest first.
    const long = { ...window, from: "2026-12-06T10:00:00.000Z", to: "2026-12-06T12:30:00.000Z" };
    const [{ cloudflareClient }, { readInvocationSeries }] = await Promise.all([import("./cloudflare-api"), import("./graphql")]);
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { query, variables } = JSON.parse(String(init?.body));
      if (query.includes("datetimeMinute")) return schemaError("datetimeMinute");
      const limit = Number(/limit: (\d+)/.exec(query)![1]);
      const rows = [];
      for (let at = Date.parse(variables.start); at < Date.parse(variables.end) && rows.length < limit; at += 1000) {
        rows.push(row({ datetime: new Date(at).toISOString() }, 1, at >= Date.parse("2026-12-06T12:00:00Z") ? 1 : 0));
      }
      return data({ workersInvocationsAdaptive: rows });
    });
    const client = cloudflareClient(target, { maxCalls: 8, deadline: 30_000, now: () => 0, fetcher });
    await expect(readInvocationSeries(client, long)).rejects.toMatchObject({ name: "CloudflareError", kind: "bad_response" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("retries without only the refused optional field and keeps it off for both operations", async () => {
    const documented = () => data({ workersInvocationsAdaptive: [
      row({ datetime: "2026-12-06T14:00:02Z" }, 12, 1),
      row({ datetime: "2026-12-06T14:00:59Z" }, 18, 2),
    ] });
    const { client, fetcher, sent, readInvocationSeries, readInvocationScope } = await clients(
      schemaError("datetimeMinute"),
      documented(),
      data(fullScope),
      documented(),
    );
    const initial = await readInvocationSeries(client, window);
    expect(initial.buckets).toEqual([{ minute: window.from, requests: 30, failed: 3 }]);
    expect(initial.sampled).toBe(false);
    expect(sent(0).query).toContain("datetimeMinute_ASC");
    expect(sent(1).query).toContain("orderBy: [datetime_ASC]");
    expect(sent(1).query).toContain("dimensions { datetime }");
    // The version split (and with it the version factor) survives a refused datetimeMinute.
    expect((await readInvocationScope(client, window)).missing).toEqual([]);
    for (const field of ["byVersion", "byColo", "wallTimeP50 wallTimeP99"]) expect(sent(2).query).toContain(field);
    expect(await readInvocationSeries(client, window)).toEqual(initial);
    expect(sent(3).query).toBe(sent(1).query);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("drops only the refused scope fields and keeps the version split", async () => {
    const { client, fetcher, sent, readInvocationScope, readInvocationSeries } = await clients(
      schemaError("coloCode"),
      data({ ...fullScope, byColo: undefined }),
      data({ workersInvocationsAdaptive: [row({ datetimeMinute: window.from }, 20, 0)] }),
    );
    const scope = await readInvocationScope(client, window);
    expect(scope.versions).toEqual([{ id: "bad-version", requests: 12, failed: 7 }]);
    expect(scope.missing).toEqual(["locations"]);
    expect(sent(0).query).toContain("byColo");
    expect(sent(1).query).not.toContain("byColo");
    expect(sent(1).query).toContain("byVersion: workersInvocationsAdaptive");
    expect(sent(1).query).toContain("wallTimeP99");
    await readInvocationSeries(client, window);
    expect(sent(2).query).toContain("datetimeMinute_ASC");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("retries errors naming no field once with the documented fields, for that read only", async () => {
    const { client, fetcher, sent, readInvocationSeries, readInvocationScope } = await clients(
      unnamedError(),
      data({ workersInvocationsAdaptive: [row({ datetime: window.from }, 20, 0)] }),
      unnamedError(),
      data({ byStatus: [row({ status: "success" }, 20, 0)], overall: [{ quantiles: { cpuTimeP50: 1000, cpuTimeP99: 3000 } }] }),
      data(fullScope),
    );
    expect((await readInvocationSeries(client, window)).buckets).toEqual([{ minute: window.from, requests: 20, failed: 0 }]);
    expect(sent(0).query).toContain("datetimeMinute_ASC");
    // The series keeps its minute buckets: nothing says the schema refused datetimeMinute.
    expect(sent(1).query).toContain("orderBy: [datetimeMinute_ASC]");
    expect(sent(1).query).not.toContain("avg");
    expect((await readInvocationScope(client, window)).missing).toEqual(["versions", "locations", "wall time"]);
    expect(sent(2).query).toMatch(/byVersion[\s\S]*byColo[\s\S]*wallTimeP99/);
    expect(sent(3).query).not.toMatch(/byVersion|byColo|wallTime/);
    // Such an error may be unrelated to the schema (a passing fault, a limit sent as a GraphQL
    // error), so it turns nothing off for later reads: the version split comes back.
    expect((await readInvocationScope(client, window)).missing).toEqual([]);
    expect(sent(4).query).toBe(sent(2).query);
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it("keeps the optional fields when the documented retry fails too", async () => {
    const { client, fetcher, sent, readInvocationSeries } = await clients(
      unnamedError(),
      unnamedError(),
      data({ workersInvocationsAdaptive: [] }),
    );
    await expect(readInvocationSeries(client, window)).rejects.toMatchObject({ kind: "query", fields: [] });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await readInvocationSeries(client, window);
    expect(sent(2).query).toContain("datetimeMinute_ASC");
  });

  it("doesn't retry a refusal made before any request", async () => {
    const [{ cloudflareClient }, { readInvocationSeries }] = await Promise.all([import("./cloudflare-api"), import("./graphql")]);
    const fetcher = vi.fn<typeof fetch>();
    // An account id the allow-list refuses: a CloudflareError of kind "query" naming no fields.
    const client = cloudflareClient({ ...target, accountId: "not-an-account" }, { maxCalls: 8, deadline: 30_000, now: () => 0, fetcher });
    const graphql = vi.spyOn(client, "graphql");
    await expect(readInvocationSeries(client, window)).rejects.toMatchObject({ kind: "query" });
    expect(graphql).toHaveBeenCalledOnce();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("returns a second schema failure without retrying again", async () => {
    const { client, fetcher, readInvocationSeries } = await clients(schemaError("datetimeMinute"), schemaError("datetime"));
    await expect(readInvocationSeries(client, window)).rejects.toMatchObject({ kind: "query", fields: ["datetime"] });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("reports a non-optional schema failure after one call", async () => {
    const { client, fetcher, readInvocationSeries } = await clients(schemaError("requests"));
    await expect(readInvocationSeries(client, window)).rejects.toMatchObject({ kind: "query", fields: ["requests"] });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("reads three grouped nodes and uses the ungrouped window latency", async () => {
    const { client, fetcher, sent, readInvocationScope } = await clients(data({
      byVersion: [row({ scriptVersion: "bad-version" }, 10, 6), row({ scriptVersion: "bad-version" }, 2, 1), row({}, 10, 3)],
      byColo: [row({ coloCode: "DFW" }, 12, 7)],
      byStatus: [{ ...row({ status: "scriptThrewException" }, 7, 7), quantiles: { cpuTimeP99: 50_000 } },
        row({ status: "success" }, 5, 0)],
      overall: [{ quantiles: { cpuTimeP50: 1000, cpuTimeP99: 2500, wallTimeP50: 3800, wallTimeP99: 12_000 } }],
    }));
    expect(await readInvocationScope(client, window)).toEqual({
      versions: [{ id: "bad-version", requests: 12, failed: 7 }],
      locations: [{ colo: "DFW", requests: 12, failed: 7 }],
      statuses: [
        { status: "scriptThrewException", requests: 7, source: "metrics" },
        { status: "success", requests: 5, source: "metrics" },
      ],
      latency: { cpuP50Ms: 1, cpuP99Ms: 2.5, wallP50Ms: 3.8, wallP99Ms: 12 },
      missing: [],
    });
    expect(fetcher).toHaveBeenCalledOnce();
    for (const node of ["byVersion", "byColo", "byStatus", "overall"]) {
      expect(sent(0).query).toContain(`${node}: workersInvocationsAdaptive`);
    }
  });

  it("treats empty nodes from a quiet window as read, not as missing", async () => {
    const { client, readInvocationScope } = await clients(data({ byVersion: [], byColo: [], byStatus: [], overall: [] }));
    expect(await readInvocationScope(client, window)).toEqual({ versions: [], locations: [], statuses: [], missing: [] });
  });

  it("reports nodes that came back without usable rows as missing", async () => {
    const { client, readInvocationScope } = await clients(data({
      byVersion: [row({}, 10, 3)],
      byColo: [row({ coloCode: "" }, 10, 3)],
      byStatus: [row({ status: "success" }, 10, 0)],
      overall: [{ quantiles: { cpuTimeP50: 1000 } }],
    }));
    expect((await readInvocationScope(client, window)).missing).toEqual(["versions", "locations", "latency", "wall time"]);
  });

  it("degrades an incomplete data shape into an empty series and missing scope", async () => {
    const { client, readInvocationSeries, readInvocationScope } = await clients(data({}), data({}));
    expect((await readInvocationSeries(client, window)).buckets).toEqual([]);
    expect(await readInvocationScope(client, window)).toEqual({
      versions: [], locations: [], statuses: [], missing: ["versions", "locations", "statuses", "latency"],
    });
  });
});
