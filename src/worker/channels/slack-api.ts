type Options = { read?: boolean; signal?: AbortSignal };

export class SlackApiError extends Error {
  constructor(method: string, readonly code: string) {
    super(`Slack ${method}: ${code}`);
  }
}

/** Slack may return HTTP 200 for method failures. Check both the HTTP and API results. */
export async function slackApi<T = unknown>(
  token: string,
  method: string,
  args: Record<string, unknown>,
  { read = false, signal = AbortSignal.timeout(10_000) }: Options = {},
): Promise<T> {
  const url = new URL(`https://slack.com/api/${method}`);
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (read) {
    for (const [key, value] of Object.entries(args)) url.searchParams.set(key, String(value));
  } else {
    headers["Content-Type"] = "application/json; charset=utf-8";
  }
  const response = await fetch(url, {
    method: read ? "GET" : "POST",
    headers,
    signal,
    ...(read ? {} : { body: JSON.stringify(args) }),
  });
  if (!response.ok) throw new SlackApiError(method, `HTTP ${response.status}`);
  const result = await response.json<{ ok?: boolean; error?: string }>();
  if (!result?.ok) throw new SlackApiError(method, result?.error ?? "invalid response");
  return result as T;
}
