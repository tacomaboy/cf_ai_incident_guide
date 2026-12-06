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
import type { Incident } from "../../shared/incident";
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

export function cloudflareSettings(_env: Env): CloudflareSettings {
  throw new Error("not built: #19 WP5");
}

/**
 * CLOUDFLARE_WORKERS as a map from service (normalized like set_service) to Worker name. A bad
 * entry, or a second Worker for a service, is dropped with a warning that never prints a token.
 */
export function parseWorkers(_text: string | undefined): Map<string, string> {
  throw new Error("not built: #19 WP5");
}

/**
 * Why the token's shape can't be right, or null when it looks right. The Worker never reads
 * CLOUDFLARE_API_TOKEN, so it can't compare the two: `npm run check:cloudflare` flags a read token
 * that equals the deploy token.
 */
export function tokenProblem(_token: string | undefined): string | null {
  throw new Error("not built: #19 WP5");
}

export function metricsPlan(_env: Env, _incident: Pick<Incident, "service" | "workspace">): MetricsPlan {
  throw new Error("not built: #19 WP5");
}

/** What a check with this target looks at, so a repeat or a finding already posted is recognized. */
export function metricsInputs(_target: CloudflareTarget, _incident: Incident): string {
  throw new Error("not built: #19 WP5");
}
