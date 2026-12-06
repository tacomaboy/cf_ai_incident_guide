import assert from "node:assert/strict";
import { test } from "node:test";
import { checkCloudflareAccess, cloudflareReads, parseWorkers } from "./check-cloudflare.mjs";
import { recordFixture } from "./record-cloudflare.mjs";

const env = {
  CLOUDFLARE_READ_TOKEN: "fake-token-for-tests-only".padEnd(40, "_"),
  CLOUDFLARE_READ_ACCOUNT_ID: "a".repeat(32),
  CLOUDFLARE_WORKERS: "Checkout=acme-checkout",
};
const v4 = (result) => Response.json({ success: true, result });
const graphql = (account) => Response.json({ data: { viewer: { accounts: [account] } }, errors: null });

test("rejects the deploy credential and duplicate service mappings before fetching", async () => {
  function fetcher() { assert.fail("Unexpected fetch"); }
  const check = await checkCloudflareAccess({ ...env, CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_READ_TOKEN }, { fetcher });
  assert.equal(check.lines[0].ok, false);
  assert.match(check.lines[0].text, /matches CLOUDFLARE_API_TOKEN/);
  assert.ok(!JSON.stringify(check).includes(env.CLOUDFLARE_READ_TOKEN));
  const map = parseWorkers("Checkout API=valid_worker; checkout_api=second; payments=invalid/name");
  assert.deepEqual([...map.workers], [["checkout-api", "valid_worker"]]);
  assert.equal(map.invalid, 2);
});

test("falls back to user token verification and reduced analytics, and reports missing log keys", async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    assert.equal(url.origin, "https://api.cloudflare.com");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.authorization, `Bearer ${env.CLOUDFLARE_READ_TOKEN}`);
    calls.push(url.pathname);
    if (url.pathname.endsWith("/graphql")) {
      assert.equal(init.method, "POST");
      const { query } = JSON.parse(init.body);
      if (query.includes("IncidentGuideSettings")) return graphql({ settings: { workersInvocationsAdaptive: { maxDuration: 60, maxPageSize: 5000, notOlderThan: 100 } } });
      if (query.includes("datetimeMinute")) return Response.json({ errors: [{ message: 'Cannot query field "datetimeMinute"' }] });
      return graphql({ workersInvocationsAdaptive: [], byStatus: [] });
    }
    if (url.pathname.endsWith("/telemetry/keys")) {
      assert.equal(init.method, "POST");
      const { keyNeedle } = JSON.parse(init.body);
      return v4(keyNeedle.value.endsWith(".path") ? [{ key: keyNeedle.value }] : []);
    }
    assert.equal(init.method, "GET");
    if (url.pathname.includes("/accounts/") && url.pathname.endsWith("/tokens/verify")) return new Response(null, { status: 403 });
    if (url.pathname.endsWith("/user/tokens/verify")) return v4({ status: "active" });
    if (url.pathname.endsWith("/logs/audit")) {
      assert.equal(url.searchParams.get("limit"), "1");
      assert.ok(url.searchParams.has("before"));
      return v4([]);
    }
    assert.equal(url.searchParams.get("per_page"), "1");
    if (url.pathname.endsWith("/deployments")) return v4({ deployments: [] });
    if (url.pathname.endsWith("/versions")) return v4({ items: [] });
    assert.fail("Unexpected Cloudflare route");
  };
  const result = await checkCloudflareAccess(env, { fetcher });
  assert.equal(calls.filter((url) => url.endsWith("/tokens/verify")).length, 2);
  assert.equal(calls.filter((url) => url.endsWith("/graphql")).length, 4);
  assert.ok(result.lines.every(({ ok, optional }) => ok || optional));
  assert.ok(result.lines.some(({ ok, text }) => !ok && text.includes("refused datetimeMinute")));
  assert.ok(result.lines.some(({ ok, text }) => !ok && text.includes("scriptVersion.id")));
  assert.ok(result.links.every(({ url }) => url.startsWith("https://dash.cloudflare.com/")));
});

test("does not send a mutation or an unlisted request", async () => {
  const reads = cloudflareReads(env, () => assert.fail("Unexpected fetch"));
  assert.ok(reads.graphql("mutation ChangeSettings { viewer }").problem);
  assert.ok(reads.script("acme-checkout", "settings").problem);
  assert.ok(reads.telemetry("saved", {}).problem);
});

test("records minute segments with scrubbed exception and audit metadata", async () => {
  const good = "12345678-1234-1234-1234-123456789012";
  const bad = "23456789-1234-1234-1234-123456789012";
  const fault = "2026-01-05T10:00:00.000Z";
  const rollback = "2026-01-05T10:02:00.000Z";
  const deploy = (version_id, created_on) => ({ created_on, versions: [{ version_id, percentage: 100 }] });
  const fetcher = async (url, { body }) => {
    if (url.pathname.endsWith("/deployments")) return v4({ deployments: [
      deploy(good, "2026-01-05T09:00:00.000Z"), deploy(bad, fault), deploy(good, rollback),
    ] });
    if (url.pathname.endsWith("/versions")) return v4({ items: [
      { id: good, number: 41, annotations: { "workers/tag": "123abc1" } },
      { id: bad, number: 42, annotations: { "workers/tag": "123abc2" } },
    ] });
    if (url.pathname.endsWith("/graphql")) {
      const { variables, query } = JSON.parse(body);
      const dimensions = { datetimeMinute: variables.start, ...(query.includes("coloCode") ? { coloCode: "ORD" } : {}) };
      return graphql({ workersInvocationsAdaptive: [{ dimensions, sum: { requests: 100, errors: 18 } }] });
    }
    if (url.pathname.endsWith("/audit")) return v4([{
      action: { time: fault, type: "update", result: "success", description: "owner@example.test" },
      actor: { token_name: "private-name", ip_address: "198.51.100.1" },
      raw: { cf_ray_id: "private-ray", uri: `/accounts/${env.CLOUDFLARE_READ_ACCOUNT_ID}/workers/scripts/acme-checkout/settings` },
    }]);
    assert.ok(url.pathname.endsWith("/telemetry/query"));
    const query = JSON.parse(body);
    if (query.view === "events") return v4({ events: { events: [{
      $metadata: { error: "TypeError: owner@example.test at 198.51.100.1" },
      $workers: { scriptVersion: { id: bad }, event: { request: { path: "/checkout/12345?secret=1" } } },
    }] } });
    return v4({ calculations: [{ series: [{ time: query.timeframe.from, data: [{ value: 7, groups: [
      { key: "$workers.event.request.path", value: "/checkout" },
      { key: "$workers.event.response.status", value: 500 },
      { key: "$workers.outcome", value: "exception" },
    ] }] }] }] });
  };
  const fixture = await recordFixture(env, { worker: "acme-checkout", fault, rollback, now: Date.parse(rollback) + 20 * 60_000, fetcher });
  assert.deepEqual(Object.values(fixture.segments).map((segment) => segment.length), [30, 3, 10]);
  assert.deepEqual(fixture.segments.fault[0].colos, [{ colo: "ORD", requests: 100, errors: 18 }]);
  assert.deepEqual(fixture.segments.fault[0].logs, [{ path: "/checkout", status: 500, outcome: "exception", count: 7 }]);
  assert.equal(fixture.deployments[0].versions[0].version_id, fixture.versions.good.id);
  assert.equal(fixture.exceptions[0].$workers.scriptVersion.id, fixture.versions.bad.id);
  assert.equal(fixture.exceptions[0].$metadata.error, "TypeError");
  assert.equal(fixture.exceptions[0].$workers.event.request.path, "/checkout/[redacted]");
  const json = JSON.stringify(fixture);
  for (const value of [good, bad, env.CLOUDFLARE_READ_TOKEN, env.CLOUDFLARE_READ_ACCOUNT_ID,
    "owner@example.test", "198.51.100.1", "private-name", "private-ray", "secret=1"]) {
    assert.ok(!json.includes(value));
  }
});
