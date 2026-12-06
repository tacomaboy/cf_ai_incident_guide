/**
 * The only HTTP client for Cloudflare (#19): read-only by construction. One request function with
 * an allow-list:
 * - GET …/workers/scripts/{w}/deployments, …/versions, …/versions/{id}, and …/logs/audit;
 * - POST /graphql, with a body that must start with `query` (never `mutation`);
 * - POST …/workers/observability/telemetry/(query|keys|values).
 * Every request uses redirect: "manual" and an 8 s timeout, within a budget of calls and a
 * deadline. CloudflareError messages never hold the token, the request headers or the response body.
 */
import type { CloudflareClient, LiveCloudflareTarget } from "./types";

export const CF_API = "https://api.cloudflare.com/client/v4";
/** Cloudflare requests one metrics check may make, and how long it may take. */
export const MAX_CALLS_PER_CHECK = 8;
export const CHECK_DEADLINE_MS = 30_000;
/** Each request's own timeout. */
export const CALL_TIMEOUT_MS = 8_000;

export type CloudflareBudget = {
  maxCalls: number;
  /** Epoch milliseconds after which no request starts. */
  deadline: number;
  /** The clock, for tests. */
  now?: () => number;
  /** fetch, for tests. */
  fetcher?: typeof fetch;
};

export function cloudflareClient(_target: LiveCloudflareTarget, _budget: CloudflareBudget): CloudflareClient {
  throw new Error("not built: #19 WP2");
}
