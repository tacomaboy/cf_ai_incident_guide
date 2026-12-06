import { describe, expect, it } from "vitest";
import { CloudflareError } from "../signals/types";
import type {
  ApiEnvelope,
  AuditEntry,
  CloudflareClient,
  CloudflareQuery,
  Deployment,
  ResultInfo,
  WorkerVersion,
} from "../signals/types";
import { auditCandidates, cloudflareChanges, deploymentCandidates, isRollback } from "./cloudflare";

const worker = "acme-checkout";
const script = `/workers/scripts/${worker}`;
const since = Date.parse("2026-12-06T14:00:00.000Z");
const iso = (minute: number) => new Date(since + minute * 60_000).toISOString();
const links = {
  deployments: "https://dash.cloudflare.com/workers/services/view/acme-checkout/production/deployments",
  auditLog: "https://dash.cloudflare.com/?to=/:account/audit-log",
  workers: "", metrics: "", logs: "",
};
const context = { worker, links, simulated: false };
const good = "41a00000-0000-4000-8000-000000000041";
const bad = "7f3a9c10-0000-4000-8000-000000000042";
const third = "43a00000-0000-4000-8000-000000000043";

function version(id: string, number: number): WorkerVersion {
  return { id, number, metadata: { created_on: iso(0), source: "workersci" } };
}

function deploy(id: string, minute: number, target: string, percent = 100): Deployment {
  return { id, created_on: iso(minute), source: "wrangler", strategy: "percentage", versions: [{ version_id: target, percentage: percent }] };
}

function audit(id: string, overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id,
    action: { type: "update", result: "success", time: iso(5) },
    resource: { type: "dns_record", scope: "zone" },
    ...overrides,
  };
}

function envelope<T>(result: T, result_info?: ResultInfo): ApiEnvelope<T> {
  return { success: true, errors: [], messages: [], result, result_info };
}

function fakeClient(read: (path: string, query: CloudflareQuery) => unknown, simulated = false) {
  const requests: { path: string; query: CloudflareQuery }[] = [];
  const client: CloudflareClient = {
    accountId: "",
    simulated,
    get calls() { return requests.length; },
    async get<T>(path: string, query: CloudflareQuery = {}) {
      requests.push({ path, query });
      return read(path, query) as T;
    },
    async graphql() { throw new Error("Unexpected GraphQL request"); },
    async telemetry() { throw new Error("Unexpected telemetry request"); },
  };
  return { client, requests };
}

describe("Cloudflare deployment candidates", () => {
  it("uses version details for the message and SHA, with windowed read-only calls", async () => {
    const { client, requests } = fakeClient((path) => {
      if (path === `${script}/deployments`) return envelope({ deployments: [deploy("outside", 20, third), deploy("bad-deploy", 3, bad)] });
      if (path === `${script}/versions`) return envelope({ items: [version(bad, 42)] });
      if (path === `${script}/versions/${bad}`) return envelope({
        ...version(bad, 42),
        annotations: { "workers/tag": "release_9c4e7b2", "workers/message": "checkout timeout" },
      });
      if (path === "/logs/audit") return envelope([]);
      throw new Error(`Unexpected GET ${path}`);
    }, true);
    const source = cloudflareChanges(client, { worker, service: "checkout" }, links);
    const result = await source.list(worker, since, Date.parse(iso(10)));
    expect(result).toEqual({ partial: false, candidates: [{
      repo: worker,
      kind: "deploy",
      ref: "deploy 7f3a9c1",
      title: "Deployed version 42 of acme-checkout: checkout timeout",
      description: "workersci",
      url: `${links.deployments}#bad-deploy`,
      at: iso(3),
      deployedAt: iso(3),
      workerVersion: bad,
      versionNumber: 42,
      sha: "9c4e7b2",
      origin: "cloudflare",
      simulated: true,
      files: null,
    }] });
    expect(await source.files(worker, result.candidates[0]!)).toBeNull();
    expect(requests).toHaveLength(4);
    expect(requests).toContainEqual({
      path: `${script}/deployments`, query: { since: iso(0), until: iso(10), per_page: 100 },
    });
    expect(requests).toContainEqual({
      path: "/logs/audit", query: { since: iso(0), before: iso(10), limit: 500, direction: "desc" },
    });
  });

  it("chooses the new version in a 10% split and identifies the following rollback", () => {
    const prior = deploy("stable", 1, good);
    const gradual = deploy("gradual", 2, bad, 10);
    gradual.versions.unshift({ version_id: good, percentage: 90 });
    const rollback = deploy("rollback", 3, good);
    const versions = [version(good, 41), version(bad, 42)];
    const [first, second, third] = deploymentCandidates([rollback, prior, gradual], versions, context);
    expect(first?.versionNumber).toBe(41);
    expect(second).toMatchObject({
      workerVersion: bad,
      versionNumber: 42,
      title: "Deployed version 42 of acme-checkout to 10% of traffic",
    });
    expect(third).toMatchObject({ workerVersion: good, title: "Rolled back acme-checkout to version 41" });
    expect(isRollback(prior, gradual, versions)).toBe(false);
    expect(isRollback(gradual, rollback, versions)).toBe(true);
    expect(isRollback(gradual, rollback, [])).toBe(false);
  });

  it("uses a short ID for missing version details and removes emails from every candidate field", () => {
    const email = "deadbeef@example.invalid";
    const deployment = {
      ...deploy("one", 1, bad),
      author_email: email,
      source: `wrangler ${email}`,
      annotations: { "workers/message": `From ${email} rev 012a3b4 ${"x".repeat(160)}` },
    };
    const [candidate] = deploymentCandidates([deployment], [], context);
    const prefix = "Deployed version 7f3a9c1 of acme-checkout: ";
    expect(candidate).toMatchObject({ sha: "012a3b4", description: "wrangler [redacted]" });
    expect(candidate?.title.startsWith(`${prefix}From [redacted]`)).toBe(true);
    expect(candidate?.title.slice(prefix.length)).toHaveLength(120);
    expect(JSON.stringify(candidate)).not.toContain(email);

    const action = { type: "update", result: "success", time: iso(3), description: `Changed by ${email}` };
    const entry = { ...audit("audit-one", { action }), actor: { email, type: "user" } };
    expect(auditCandidates([entry], context)[0]?.title).toBe("Changed by [redacted]");
    expect(JSON.stringify(auditCandidates([entry], context))).not.toContain(email);
  });
});

describe("Cloudflare audit candidates", () => {
  it("keeps successful Worker and account changes and drops unrelated or duplicated actions", () => {
    const entry = (id: string, uri: string) => audit(id, { raw: { uri } });
    const kept = auditCandidates([
      entry("self-settings", `${script}/settings`),
      entry("other-settings", "/workers/scripts/acme-cart/settings"),
      entry("upload", `${script}/content?source=wrangler`),
      entry("deploy", `${script}/deployments`),
      entry("version", `${script}/versions/${bad}`),
      audit("view", { action: { type: "view", result: "success", time: iso(5) } }),
      audit("failure", { action: { type: "delete", result: "failure", time: iso(5) } }),
      audit("account", { resource: { type: "ruleset", scope: "account" } }),
    ], context);
    expect(kept).toMatchObject([
      { repo: worker, kind: "config", ref: "config self-se", url: `${links.auditLog}#self-settings` },
      { repo: "Cloudflare account", kind: "config", title: "update ruleset", url: `${links.auditLog}#account` },
    ]);
  });

  it.each(["forbidden", "not_found"] as const)("keeps deployments when the audit log is %s", async (kind) => {
    const { client } = fakeClient((path) => {
      if (path === `${script}/deployments`) return envelope({ deployments: [{
        ...deploy("one", 1, bad),
        annotations: { "workers/tag": "9c4e7b2", "workers/message": "Update checkout" },
      }] });
      if (path === `${script}/versions`) return envelope({ items: [version(bad, 42)] });
      if (path === "/logs/audit") throw new CloudflareError(kind, "Audit data unavailable.");
      throw new Error(`Unexpected GET ${path}`);
    });
    const source = cloudflareChanges(client, { worker, service: "checkout" }, links);
    const result = await source.list(worker, since, Date.parse(iso(10)));
    expect(result.candidates).toHaveLength(1);
    expect(result.partial).toBe(true);
    expect(result.notes).toEqual(["Cloudflare audit log unavailable."]);
  });

  it("caps a list at six calls, marks it partial at a second cursor, and keeps at most 20 audit changes", async () => {
    const { client, requests } = fakeClient((path, query) => {
      if (path === `${script}/deployments`) return envelope({
        deployments: [deploy("one", 1, good), deploy("two", 2, bad), deploy("three", 3, third)],
      });
      if (path === `${script}/versions`) return envelope({ items: [version(good, 41), version(bad, 42), version(third, 43)] });
      if (path === `${script}/versions/${bad}`) return envelope(version(bad, 42));
      if (path === `${script}/versions/${third}`) return envelope(version(third, 43));
      if (path === "/logs/audit") {
        return envelope(Array.from({ length: 15 }, (_, index) => audit(`entry-${query.cursor ?? "first"}-${index}`)), {
          cursor: query.cursor ? "third" : "second",
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links)
      .list(worker, since, Date.parse(iso(10)));
    expect(result.partial).toBe(true);
    expect(result.candidates.filter(({ kind }) => kind === "config")).toHaveLength(20);
    expect(requests).toHaveLength(6);
    expect(requests.filter(({ path }) => path === "/logs/audit").map(({ query }) => query.cursor)).toEqual([undefined, "second"]);
  });

  it("marks a full versions page partial even if the audit log has no cursor", async () => {
    const { client } = fakeClient((path) => {
      if (path === `${script}/deployments`) return envelope({ deployments: [] });
      if (path === `${script}/versions`) return envelope({
        items: Array.from({ length: 100 }, (_, number) => version(`version-${number}`, number)),
      });
      if (path === "/logs/audit") return envelope([]);
      throw new Error(`Unexpected GET ${path}`);
    });
    const result = await cloudflareChanges(client, { worker, service: "checkout" }, links)
      .list(worker, since, Date.parse(iso(10)));
    expect(result).toEqual({ candidates: [], partial: true });
  });
});
