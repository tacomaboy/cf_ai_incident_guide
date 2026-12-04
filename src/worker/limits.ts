/**
 * Abuse limits for the public demo, so one visitor can't use up the account's Workers AI
 * allowance or flood it with incidents. Counted per client IP with the Workers rate limiting
 * binding; the limits themselves are in wrangler.jsonc.
 */

/** Routes that spend Workers AI: chat, opening and postmortem Workflows, and similarity search. */
const AI_ROUTES = [
  /^\/agents\/incident-agent\/[^/]+\/chat\/?$/,
  /^\/agents\/incident-agent\/[^/]+\/opening\/?$/,
  /^\/agents\/incident-agent\/[^/]+\/postmortem\/?$/,
  /^\/agents\/team-agent\/[^/]+\/similar\/?$/,
];

/** Who is asking: the client IP Cloudflare saw, or "local" in development. */
export function clientKey(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "local";
}

/** A 429 for a request over its limit, or null if it may go ahead. */
export async function checkAiLimit(request: Request, env: Env, pathname: string): Promise<Response | null> {
  if (!AI_ROUTES.some((route) => route.test(pathname))) return null;
  const { success } = await env.AI_LIMITER.limit({ key: clientKey(request) });
  return success
    ? null
    : tooManyRequests("This demo allows a few model requests a minute per person. Wait a minute, then send your message again.");
}

/** Whether this client may open another incident right now. */
export async function mayOpenIncident(request: Request, env: Env): Promise<boolean> {
  const { success } = await env.OPEN_LIMITER.limit({ key: clientKey(request) });
  return success;
}

export function tooManyRequests(message: string): Response {
  return new Response(message, {
    status: 429,
    headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "60" },
  });
}
