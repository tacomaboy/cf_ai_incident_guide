import {
  CloudflareError,
  type CloudflareClient,
  type CloudflareErrorKind,
  type CloudflareQuery,
  type GraphQLOperation,
  type GraphQLVariables,
  type LiveCloudflareTarget,
  type TelemetryBody,
  type TelemetryEndpoint,
} from "./types";

export const CF_API = "https://api.cloudflare.com/client/v4";
/**
 * Cloudflare requests one metrics check may make, and how long it may take. The worst case is 11
 * (check.ts): the series and the scope with a degrade retry each (4), one Workers Logs series
 * read (after GraphQL fails, or the 5xx fallback, never both), Logs paths, statuses and
 * exceptions (3), then the deployments since the onset, the one before it and the versions (3).
 */
export const MAX_CALLS_PER_CHECK = 11;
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

const SCRIPT_READ = /^\/workers\/scripts\/[a-z0-9][a-z0-9_-]{0,62}\/(?:deployments|versions(?:\/[a-zA-Z0-9_-]+)?)$/;
const TELEMETRY_READ = /^\/workers\/observability\/telemetry\/(?:query|keys|values)$/;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function retrySeconds(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header)) {
    const seconds = Number(header);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  const at = header.endsWith(" GMT") ? Date.parse(header) : Number.NaN;
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : undefined;
}

function httpFailure(response: Response, now: number): CloudflareError {
  const { status } = response;
  const failures: Partial<Record<number, [CloudflareErrorKind, string]>> = {
    401: ["unauthorized", "Cloudflare rejected the read token."],
    403: ["forbidden", "The read token lacks permission for this Cloudflare endpoint."],
    404: ["not_found", "Cloudflare couldn't find the requested data."],
    429: ["rate_limited", "Cloudflare is rate limiting reads."],
  };
  const [kind, message] = failures[status] ?? ["http", `Cloudflare returned HTTP ${status}.`];
  const retryAfter = status === 429 ? retrySeconds(response.headers.get("retry-after"), now) : undefined;
  return new CloudflareError(kind, message, { status, retryAfter });
}

/** Copy only field identifiers from known schema errors. Discard the rest of each message. */
function unknownFields(errors: unknown[], token: string, accountId: string): string[] {
  const names = new Set<string>();
  for (const error of errors) {
    if (!object(error) || typeof error.message !== "string") continue;
    const message = error.message;
    const field =
      /\b(?:cannot query|unknown|undefined|unrecognized|unsupported) field\s*:?\s*(["'`]?)([_A-Za-z][_0-9A-Za-z]*)\1(?=[\s.,:;)]|$)/i.exec(message) ??
      /\bfield\s+(["'`]?)([_A-Za-z][_0-9A-Za-z]*)\1\s+(?:is not defined|does not exist|is unknown)\b/i.exec(message) ??
      /\b(?:unknown|invalid) (?:enum )?value\s+(["'`]?)([_A-Za-z][_0-9A-Za-z]*_ASC)\1(?=[\s.,:;)]|$)/i.exec(message) ??
      /\bvalue\s+(["'`])([_A-Za-z][_0-9A-Za-z]*_ASC)\1\s+does not exist in\b/i.exec(message);
    const name = field?.[2];
    if (name && name.length <= 64 && (!token || !name.includes(token)) && !name.includes(accountId)) names.add(name);
  }
  return [...names];
}

export function cloudflareClient(
  { accountId, token }: LiveCloudflareTarget,
  { maxCalls, deadline, now = Date.now, fetcher = fetch }: CloudflareBudget,
): CloudflareClient {
  let calls = 0;
  let retryAfter: number | undefined;

  /** The HTTP failure, keeping the longest pause a 429 asked for (CloudflareClient.retryAfter). */
  function refused(response: Response): CloudflareError {
    const error = httpFailure(response, now());
    if (error.retryAfter !== undefined) retryAfter = Math.max(retryAfter ?? 0, error.retryAfter);
    return error;
  }

  async function request(method: "GET" | "POST", path: string, body?: unknown, query?: CloudflareQuery): Promise<unknown> {
    const graphql = method === "POST" && path === "/graphql";
    const allowed = method === "GET" ? path === "/logs/audit" || SCRIPT_READ.test(path) : graphql || TELEMETRY_READ.test(path);
    if (!allowed || /\s/.test(path) || accountId.length !== 32 || /[^0-9a-f]/i.test(accountId)) {
      throw new CloudflareError("query", "Cloudflare request is outside the read allow-list.");
    }
    if (calls >= maxCalls) throw new CloudflareError("budget", "The Cloudflare read reached its request limit.");
    const left = deadline - now();
    if (left <= 0) throw new CloudflareError("timeout", "The Cloudflare read reached its time limit.");

    const url = new URL(CF_API + (graphql ? path : `/accounts/${accountId}${path}`));
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const signal = AbortSignal.timeout(Math.min(CALL_TIMEOUT_MS, Math.ceil(left)));
    let response: Response | undefined;
    let payload: unknown;
    try {
      const headers: Record<string, string> = { Accept: "application/json", Authorization: `Bearer ${token}` };
      const init: RequestInit = {
        method,
        headers,
        redirect: "manual",
        signal,
      };
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      calls += 1;
      response = await fetcher(url, init);
      if (response.ok || (graphql && response.status === 400)) payload = await response.json();
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (signal.aborted || name === "AbortError" || name === "TimeoutError") {
        throw new CloudflareError("timeout", "Cloudflare didn't answer in time.");
      }
      if (response) {
        if (!response.ok) throw refused(response);
        throw new CloudflareError("bad_response", "Cloudflare sent unreadable JSON.", { status: response.status });
      }
      throw new CloudflareError("http", "Cloudflare couldn't be reached.");
    }
    if (graphql && object(payload) && Array.isArray(payload.errors) && payload.errors.length) {
      const fields = unknownFields(payload.errors, token, accountId);
      const message = fields.length ? `Cloudflare GraphQL didn't recognize ${fields.join(", ")}.` : "Cloudflare rejected the GraphQL query.";
      throw new CloudflareError("query", message, { fields });
    }
    if (!response.ok) throw refused(response);
    return payload;
  }

  async function v4<T>(method: "GET" | "POST", path: string, body?: unknown, query?: CloudflareQuery): Promise<T> {
    const payload = await request(method, path, body, query);
    if (object(payload) && payload.success === false) {
      throw new CloudflareError("http", "Cloudflare refused the read.");
    }
    if (!object(payload) || payload.success !== true || !("result" in payload)) {
      throw new CloudflareError("bad_response", "Cloudflare sent an invalid response.");
    }
    return payload as T;
  }

  return {
    accountId,
    simulated: false,
    get calls() {
      return calls;
    },
    get retryAfter() {
      return retryAfter;
    },
    get<T>(path: string, query?: CloudflareQuery) {
      return v4<T>("GET", path, undefined, query);
    },
    async graphql<T>(operation: GraphQLOperation, query: string, variables: GraphQLVariables) {
      if (!/^query(?=[\s({])/.test(query.trimStart()) || /\bmutation\b/i.test(query)) {
        throw new CloudflareError("query", "Cloudflare GraphQL accepts only read queries.");
      }
      const payload = await request("POST", "/graphql", { operationName: operation, query, variables });
      if (!object(payload) || !object(payload.data) || (payload.errors != null && !Array.isArray(payload.errors))) {
        throw new CloudflareError("bad_response", "Cloudflare sent an invalid GraphQL response.");
      }
      return payload.data as T;
    },
    async telemetry<T>(endpoint: TelemetryEndpoint, body: TelemetryBody) {
      // Cloudflare stores a query's run and results on the account unless it is a dry run.
      if (endpoint === "query" && !("dry" in body && body.dry === true)) {
        throw new CloudflareError("query", "Workers Logs queries must be dry runs, so nothing is saved on the account.");
      }
      return v4<T>("POST", `/workers/observability/telemetry/${endpoint}`, body);
    },
  };
}
