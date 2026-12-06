#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { UUID_PATTERN, buildEnv, createPrompter, fixesSoFar, heading, out, parseArgs } from "./check-channels.mjs";

const API = "https://api.cloudflare.com/client/v4";
const DASHBOARD = "https://dash.cloudflare.com";
export const WORKER_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const ACCOUNT_ID = /^[0-9a-f]{32}$/;
export const MINUTE = 60_000;
export const SETTINGS = ["CLOUDFLARE_READ_TOKEN", "CLOUDFLARE_READ_ACCOUNT_ID", "CLOUDFLARE_WORKERS"];
export const FULL_FEATURES = { datetimeMinute: true, scriptVersion: true, coloCode: true, wallTime: true };
export const REDUCED_FEATURES = { datetimeMinute: false, scriptVersion: false, coloCode: false, wallTime: false };

const FILTER = "filter: { scriptName: $script, datetime_geq: $start, datetime_lt: $end }";

// The query builders below are copies of the Worker's, character for character, so the check
// sends what the Guide sends. src/worker/signals/queries.test.ts fails when they drift apart.

// As in src/worker/signals/graphql.ts
function analyticsQuery(operation, nodes) {
  return `query ${operation}($accountTag: string!, $script: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      ${nodes.join("\n      ")}
    }
  }
}`;
}

// As in src/worker/signals/graphql.ts
export function seriesQuery({ datetimeMinute }) {
  const time = datetimeMinute ? "datetimeMinute" : "datetime";
  return analyticsQuery("IncidentGuideSeries", [
    `workersInvocationsAdaptive(limit: 5000, ${FILTER}, orderBy: [${time}_ASC]) {
        sum { requests errors }
        dimensions { ${time} }
      }`,
  ]);
}

// As in src/worker/signals/graphql.ts
export function scopeQuery({ scriptVersion, coloCode, wallTime }) {
  const grouped = (alias, dimension) =>
    `${alias}: workersInvocationsAdaptive(limit: 5000, ${FILTER}) {
        sum { requests errors }
        dimensions { ${dimension} }
      }`;
  const nodes = [];
  if (scriptVersion) nodes.push(grouped("byVersion", "scriptVersion"));
  if (coloCode) nodes.push(grouped("byColo", "coloCode"));
  nodes.push(grouped("byStatus", "status"));
  nodes.push(`overall: workersInvocationsAdaptive(limit: 1, ${FILTER}) {
        quantiles { cpuTimeP50 cpuTimeP99${wallTime ? " wallTimeP50 wallTimeP99" : ""} }
      }`);
  return analyticsQuery("IncidentGuideScope", nodes);
}

export const TIME_SETTINGS_QUERY = `query IncidentGuideSettings($accountTag: string!) {
  viewer { accounts(filter: { accountTag: $accountTag }) { settings { workersInvocationsAdaptive { maxDuration maxPageSize notOlderThan } } } }
}`;

export const TELEMETRY_KEYS = {
  service: "$metadata.service",
  error: "$metadata.error",
  path: "$workers.event.request.path",
  status: "$workers.event.response.status",
  outcome: "$workers.outcome",
  version: "$workers.scriptVersion.id",
};

function timeframe({ from, to }) {
  return { from: Date.parse(from), to: Date.parse(to) };
}

function serviceFilter(worker) {
  return { key: TELEMETRY_KEYS.service, operation: "eq", type: "string", value: worker };
}

// As in src/worker/signals/telemetry.ts
export function seriesBody(window) {
  const range = timeframe(window);
  return {
    queryId: "incident-guide-series",
    timeframe: range,
    view: "calculations",
    chartType: "timeseries",
    granularity: Math.max(1, Math.ceil((range.to - range.from) / MINUTE)),
    limit: 2000,
    parameters: {
      filters: [serviceFilter(window.worker)],
      calculations: [{ operator: "count", alias: "requests" }],
      groupBys: [
        { type: "string", value: TELEMETRY_KEYS.outcome },
        { type: "number", value: TELEMETRY_KEYS.status },
      ],
    },
  };
}

// As in src/worker/signals/telemetry.ts
export function pathsBody(window) {
  return {
    queryId: "incident-guide-paths",
    timeframe: timeframe(window),
    view: "calculations",
    chartType: "aggregate",
    limit: 2000,
    parameters: {
      filters: [serviceFilter(window.worker)],
      calculations: [{ operator: "count", alias: "requests" }],
      groupBys: [
        { type: "string", value: TELEMETRY_KEYS.path },
        { type: "number", value: TELEMETRY_KEYS.status },
      ],
      orderBy: { value: "requests", order: "desc" },
    },
  };
}

// As in src/worker/signals/telemetry.ts
export function exceptionsBody(window) {
  return {
    queryId: "incident-guide-exceptions",
    timeframe: timeframe(window),
    view: "events",
    limit: 20,
    parameters: {
      filters: [serviceFilter(window.worker), { key: TELEMETRY_KEYS.error, operation: "exists", type: "string" }],
    },
  };
}

export function parseWorkers(text) {
  const workers = new Map();
  let invalid = 0;
  for (const raw of (text ?? "").split(/[;\n]/)) {
    if (!raw.trim()) continue;
    const [name, script, extra] = raw.split("=");
    const service = name.trim().toLowerCase().replace(/[\s_]+/g, "-");
    const worker = script?.trim() ?? "";
    if (extra !== undefined || !/^[a-z0-9][a-z0-9.-]{0,62}$/.test(service) || !WORKER_NAME.test(worker) || workers.has(service)) {
      invalid++;
      continue;
    }
    workers.set(service, worker);
  }
  return { workers, invalid };
}

export function credentialProblem(env) {
  const token = env.CLOUDFLARE_READ_TOKEN?.trim();
  if (token && token === env.CLOUDFLARE_API_TOKEN?.trim()) {
    return "CLOUDFLARE_READ_TOKEN matches CLOUDFLARE_API_TOKEN. Create a separate account token for the Guide.";
  }
  if (!token || !/^(?:[A-Za-z0-9_-]{40}|(?:cfat|cfut)_[A-Za-z0-9_-]{30,})$/.test(token)) {
    return "CLOUDFLARE_READ_TOKEN needs a Cloudflare API token. See section 9 of docs/demo-setup.md.";
  }
  if (!ACCOUNT_ID.test(env.CLOUDFLARE_READ_ACCOUNT_ID?.trim() ?? "")) {
    return "CLOUDFLARE_READ_ACCOUNT_ID needs 32 lowercase hexadecimal characters.";
  }
}

export function cloudflareProblem(env) {
  const credentials = credentialProblem(env);
  if (credentials) return credentials;
  const { workers, invalid } = parseWorkers(env.CLOUDFLARE_WORKERS);
  if (!workers.size || invalid) return "CLOUDFLARE_WORKERS needs one Worker per service, such as checkout=acme-checkout.";
}

/** Only known read endpoints receive the token. */
export function cloudflareReads(env, fetcher = fetch) {
  const problem = credentialProblem(env);
  if (problem) throw new Error(problem);
  const accountId = env.CLOUDFLARE_READ_ACCOUNT_ID.trim();
  const account = `/accounts/${accountId}`;
  const token = env.CLOUDFLARE_READ_TOKEN.trim();
  async function read(path, { params = {}, body } = {}) {
    const url = new URL(API + path);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
    try {
      const response = await fetcher(url, {
        method: body ? "POST" : "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) return { problem: `HTTP ${response.status}` };
      const data = await response.json();
      if (!data || typeof data !== "object") return { problem: "Invalid Cloudflare response" };
      if (path !== "/graphql" && data.success !== true) return { problem: "Cloudflare refused the read" };
      return { data };
    } catch (error) {
      return { problem: error?.name === "TimeoutError" ? "Timed out after 8 seconds" : "Could not read the Cloudflare response" };
    }
  }
  return {
    accountId,
    verifyAccount: () => read(`${account}/tokens/verify`),
    verifyUser: () => read("/user/tokens/verify"),
    script(worker, endpoint, params) {
      if (!WORKER_NAME.test(worker) || !/^(?:deployments|versions(?:\/[0-9a-f-]{36})?)$/.test(endpoint)) {
        return { problem: "Unsupported Worker read" };
      }
      return read(`${account}/workers/scripts/${worker}/${endpoint}`, { params });
    },
    audit: (params) => read(`${account}/logs/audit`, { params }),
    graphql(query, variables) {
      if (!/^query\s+[A-Za-z_]/.test(query) || /\bmutation\b/i.test(query)) return { problem: "Expected a GraphQL read query" };
      return read("/graphql", { body: { query, variables: { ...variables, accountTag: accountId } } });
    },
    telemetry(endpoint, body) {
      if (!["query", "keys", "values"].includes(endpoint)) return { problem: "Unsupported telemetry read" };
      return read(`${account}/workers/observability/telemetry/${endpoint}`, { body });
    },
  };
}

export function unknownFields(data) {
  const fields = ["datetimeMinute", "scriptVersion", "coloCode", "wallTimeP50", "wallTimeP99"];
  const errors = Array.isArray(data?.errors) ? data.errors : [];
  return fields.filter((field) => errors.some((error) =>
    typeof error?.message === "string" && /unknown|cannot query|does not exist|not (?:defined|found)|doesn't exist/i.test(error.message)
      && new RegExp(`\\b${field}(?:_ASC)?\\b`).test(error.message),
  ));
}

function dashboardLinks(accountId, worker) {
  const root = `${DASHBOARD}/${accountId}/workers/services/view/${worker}/production`;
  return [
    { label: `${worker} Metrics`, url: `${root}/metrics` },
    { label: `${worker} Deployments`, url: `${root}/deployments` },
    { label: `${worker} Logs`, url: `${root}/observability/logs` },
  ];
}

export async function checkCloudflareAccess(env, { fetcher = fetch, now = Date.now() } = {}) {
  const lines = [];
  const links = [];
  const note = (ok, text, optional = false) => lines.push({ ok, text, optional });
  const problem = cloudflareProblem(env);
  if (problem) {
    note(false, problem);
    return { lines, links };
  }
  const reads = cloudflareReads(env, fetcher);
  const token = env.CLOUDFLARE_READ_TOKEN.trim();
  const workers = new Set(parseWorkers(env.CLOUDFLARE_WORKERS).workers.values());
  let verified = await reads.verifyAccount();
  if (verified.problem || verified.data?.result?.status !== "active") verified = await reads.verifyUser();
  const active = verified.data?.result?.status === "active";
  note(active, active ? "Cloudflare verified the token is active." : `Could not verify an active Cloudflare token${verified.problem ? ` (${verified.problem})` : ""}.`);
  if (!active) return { lines, links };

  const end = new Date(Math.floor(now / MINUTE) * MINUTE).toISOString();
  const start = new Date(Date.parse(end) - 60 * MINUTE).toISOString();
  const settings = await reads.graphql(TIME_SETTINGS_QUERY);
  const limits = settings.data?.data?.viewer?.accounts?.[0]?.settings?.workersInvocationsAdaptive;
  const shownLimits = ["maxDuration", "maxPageSize", "notOlderThan"]
    .map((key) => `${key} ${Number.isFinite(limits?.[key]) ? limits[key] : "unavailable"}`);
  note(Boolean(limits) && !settings.data?.errors?.length && shownLimits.every((item) => !item.endsWith("unavailable")),
    `Analytics limits: ${shownLimits.join(", ")}.`, true);
  const audit = await reads.audit({ since: start, before: end, limit: 1 });
  const auditReadable = Array.isArray(audit.data?.result);
  note(auditReadable, `Audit log: ${auditReadable ? "read one page." : `${audit.problem ?? "Unexpected response"}. Check Audit Logs Read.`}`);

  for (const worker of workers) {
    for (const endpoint of ["deployments", "versions"]) {
      const result = await reads.script(worker, endpoint, { per_page: 1 });
      const items = result.data?.result?.[endpoint === "versions" ? "items" : "deployments"];
      note(Array.isArray(items), `${worker} ${endpoint}: ${Array.isArray(items) ? "read one page." : `${result.problem ?? "Unexpected response"}. Check Workers Scripts Read and the Worker name.`}`);
    }
    for (const [label, build, field] of [["series", seriesQuery, "workersInvocationsAdaptive"], ["scope", scopeQuery, "byStatus"]]) {
      const variables = { script: worker, start, end };
      let reply = await reads.graphql(build(FULL_FEATURES), variables);
      const missing = unknownFields(reply.data);
      if (missing.length) {
        note(false, `${worker} Analytics ${label} refused ${missing.join(", ")}. Trying the documented fields.`, true);
        reply = await reads.graphql(build(REDUCED_FEATURES), variables);
      }
      const rows = reply.data?.data?.viewer?.accounts?.[0]?.[field];
      const readable = Array.isArray(rows) && !reply.data?.errors?.length;
      note(readable, `${worker} Analytics ${label}: ${readable ? `${rows.length} rows in the last hour.` : `${reply.problem ?? "Query refused or missing data"}. Check Account Analytics Read.`}`);
    }
    for (const key of [TELEMETRY_KEYS.path, TELEMETRY_KEYS.status, TELEMETRY_KEYS.version, TELEMETRY_KEYS.outcome]) {
      const result = await reads.telemetry("keys", {
        from: Date.parse(start),
        to: Date.parse(end),
        filters: [serviceFilter(worker)],
        keyNeedle: { value: key, matchCase: true },
        limit: 1000,
      });
      const found = Array.isArray(result.data?.result) && result.data.result.some((entry) => entry?.key === key);
      note(found, `${worker} Logs ${key}: ${found ? "found." : `${result.problem ?? "missing"}. Check that the Worker has recent logs and review Workers Observability access.`}`, true);
    }
    links.push(...dashboardLinks(reads.accountId, worker));
  }
  links.push(
    { label: "Workers & Pages", url: `${DASHBOARD}/?to=/:account/workers-and-pages` },
    { label: "Observability", url: `${DASHBOARD}/?to=/:account/workers-and-pages/observability` },
    { label: "Audit log", url: `${DASHBOARD}/?to=/:account/audit-log` },
  );
  // The Worker map is also user input. Keep a pasted token out of all output.
  return {
    lines: lines.map((line) => ({ ...line, text: line.text.replaceAll(token, "[redacted]") })),
    links: links.filter(({ url, label }) => !url.includes(token) && !label.includes(token)),
  };
}

async function main() {
  const { varsPath, varsNamed, ask } = parseArgs(process.argv.slice(2));
  const env = buildEnv(ask && !varsNamed ? "" : varsPath, varsNamed);
  if (ask && !process.stdin.isTTY) out("FIX", "--ask needs a terminal to type into.");
  else if (ask) {
    const prompter = createPrompter();
    try {
      for (const name of ["CHANNELS_WORKSPACE", ...SETTINGS]) {
        if (!env[name]) env[name] = await prompter.ask(name, true);
      }
    } finally {
      prompter.close();
    }
  }
  heading("Cloudflare");
  if (!UUID_PATTERN.test(env.CHANNELS_WORKSPACE ?? "")) {
    out("FIX", "Set CHANNELS_WORKSPACE to the workspace UUID to enable live Cloudflare reads.");
  }
  const { lines, links } = await checkCloudflareAccess(env);
  // An optional field or Logs key that is missing degrades the Guide's reads; it isn't a FIX.
  for (const { ok, text, optional } of lines) out(ok ? "ok" : optional ? "skip" : "FIX", text);
  if (links.length) {
    heading("Open in the Cloudflare dashboard");
    for (const { label, url } of links) console.log(`${label}: ${url}`);
  }
  console.log("Review token permissions on the token's page in Cloudflare. See section 9 of docs/demo-setup.md.");
  process.exitCode = fixesSoFar() > 0 ? 1 : 0;
}

const startedAs = process.argv[1] ? resolve(process.argv[1]) : "";
if (startedAs.toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) await main();
