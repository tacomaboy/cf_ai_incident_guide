/**
 * Cloudflare settings (#19), and whether an incident's metrics come from a real account, the
 * recorded stand-in, or nowhere. Like GitHub (#17): only CHANNELS_WORKSPACE's incidents read the
 * account, so public visitors always get the stand-in.
 *
 * The gate (metricsPlan):
 * 1. No service: skip with "Waiting for the affected service".
 * 2. Live when the token, the account id and CHANNELS_WORKSPACE === incident.workspace are all set
 *    and the service is mapped. Otherwise skip with "No Worker is mapped to <service>", or
 *    "CLOUDFLARE_READ_ACCOUNT_ID isn't a 32-character account id".
 * 3. Else simulated, when SIMULATED_CHANNELS lists "cloudflare" and the service is checkout.
 *    Otherwise skip with "No Worker is mapped to <service> (simulated Cloudflare covers checkout)".
 * 4. Else skip with "Cloudflare isn't connected".
 * CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are Wrangler's own deploy credentials and are
 * never read here.
 */
import { normalizeService, type Incident } from "../../shared/incident";
import { channelSettings, simulates } from "../channels/config";
import { SIMULATED_WORKER } from "./simulated";
import type { CloudflareTarget } from "./types";

/**
 * Read by casting env, like changeSettings (see .dev.vars.example). Apply only to
 * CHANNELS_WORKSPACE's incidents. Set locally in .dev.vars, and in production with
 * `npx wrangler secret put`.
 */
export type CloudflareSettings = {
  /** A read-only account token: Account Analytics Read, Workers Scripts Read, Audit Logs Read (+ Workers Observability). */
  CLOUDFLARE_READ_TOKEN?: string;
  /** 32 hex characters. */
  CLOUDFLARE_READ_ACCOUNT_ID?: string;
  /** One Worker per service: "checkout=acme-checkout; payments=acme-payments". */
  CLOUDFLARE_WORKERS?: string;
};

/** A Worker's script name as the Guide accepts it. */
export const WORKER_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
export const ACCOUNT_ID = /^[0-9a-f]{32}$/;

/** A plan, or why there is nothing to read (shown as the check's detail). */
export type MetricsPlan = CloudflareTarget | { skip: string };

export function cloudflareSettings(env: Env): CloudflareSettings {
  return env as unknown as CloudflareSettings;
}

/**
 * CLOUDFLARE_WORKERS as a map from service (normalized like set_service) to Worker name. A bad
 * entry, or a second Worker for a service, is dropped with a warning that never prints a token.
 */
export function parseWorkers(text: string | undefined): Map<string, string> {
  const workers = new Map<string, string>();
  for (const raw of (text ?? "").split(/[;\n]/)) {
    const entry = raw.trim();
    if (!entry) continue;
    const equals = entry.indexOf("=");
    const service = equals > 0 ? normalizeService(entry.slice(0, equals)) : null;
    const worker = entry.slice(equals + 1).trim();
    if (!service || !WORKER_NAME.test(worker)) {
      console.warn("CLOUDFLARE_WORKERS dropped an invalid entry. Use service=worker.");
    } else if (workers.has(service)) {
      console.warn("CLOUDFLARE_WORKERS dropped a second mapping for a service.");
    } else {
      workers.set(service, worker);
    }
  }
  return workers;
}

/**
 * Why the token's shape can't be right, or null when it looks right. The Worker never reads
 * CLOUDFLARE_API_TOKEN, so it can't compare the two: `npm run check:cloudflare` flags a read token
 * that equals the deploy token.
 */
export function tokenProblem(token: string | undefined): string | null {
  const value = token?.trim();
  if (!value) return "CLOUDFLARE_READ_TOKEN isn't set";
  return /^[A-Za-z0-9_-]+$/.test(value) ? null : "CLOUDFLARE_READ_TOKEN contains invalid characters";
}

export function metricsPlan(env: Env, incident: Pick<Incident, "service" | "workspace">): MetricsPlan {
  if (!incident.service) return { skip: "Waiting for the affected service" };
  const service = normalizeService(incident.service) ?? incident.service;
  const { CLOUDFLARE_READ_TOKEN, CLOUDFLARE_READ_ACCOUNT_ID, CLOUDFLARE_WORKERS } = cloudflareSettings(env);
  const { CHANNELS_WORKSPACE } = channelSettings(env);
  const token = CLOUDFLARE_READ_TOKEN?.trim();
  const accountId = CLOUDFLARE_READ_ACCOUNT_ID?.trim().toLowerCase();
  if (token && accountId && CHANNELS_WORKSPACE && incident.workspace === CHANNELS_WORKSPACE) {
    if (!ACCOUNT_ID.test(accountId)) return { skip: "CLOUDFLARE_READ_ACCOUNT_ID isn't a 32-character account id" };
    const worker = parseWorkers(CLOUDFLARE_WORKERS).get(service);
    if (!worker) return { skip: `No Worker is mapped to ${service}` };
    return { source: "cloudflare", accountId, token, service, worker };
  }
  if (simulates(env, "cloudflare")) {
    if (service !== "checkout") return { skip: `No Worker is mapped to ${service} (simulated Cloudflare covers checkout)` };
    return { source: "simulated", service, worker: SIMULATED_WORKER };
  }
  return { skip: "Cloudflare isn't connected" };
}

/** What a check with this target looks at, so a repeat or a finding already posted is recognized. */
export function metricsInputs(target: CloudflareTarget, incident: Incident): string {
  const { startedAt, metrics } = incident;
  const start = startedAt === metrics?.onset ? metrics.reportedStart ?? startedAt : startedAt;
  const at = Date.parse(start);
  const minute = Number.isFinite(at) ? new Date(at).toISOString().slice(0, 16) : "";
  return JSON.stringify([target.source, target.service, target.worker, minute]);
}
