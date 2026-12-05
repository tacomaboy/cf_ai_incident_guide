export type JiraCredentials = {
  baseUrl: string;
  projectKey: string;
  email: string;
  token: string;
};

type JiraRequest = {
  method?: "GET" | "POST" | "PUT";
  query?: Record<string, string | number>;
  json?: object | string;
  form?: FormData;
};

/** The demo uses an unscoped API token with Jira Cloud's site URL and basic auth. */
export function jiraApi(credentials: JiraCredentials) {
  const baseUrl = credentials.baseUrl.trim().replace(/\/+$/, "");
  return {
    baseUrl,
    async request<T = void>(path: string, { method = "GET", query, json, form }: JiraRequest = {}): Promise<T> {
      const site = new URL(baseUrl);
      if (site.protocol !== "https:" || site.username || site.password || site.pathname !== "/" || site.search || site.hash) {
        throw new Error("JIRA_BASE_URL must be the Jira site's HTTPS address.");
      }
      const url = new URL(`/rest/api/3${path}`, site);
      for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, String(value));
      const bytes = new TextEncoder().encode(`${credentials.email}:${credentials.token}`);
      const headers = new Headers({
        Accept: "application/json",
        Authorization: `Basic ${btoa(String.fromCharCode(...bytes))}`,
      });
      if (json !== undefined) headers.set("Content-Type", "application/json");
      if (form) headers.set("X-Atlassian-Token", "no-check");
      const response = await fetch(url, {
        method,
        headers,
        body: form ?? (json === undefined ? null : JSON.stringify(json)),
        // Reject redirects below without forwarding the Jira token or requiring a Workers flag.
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Jira ${method} ${path}: HTTP ${response.status}`);
      const body = await response.text();
      return (body ? JSON.parse(body) : undefined) as T;
    },
  };
}
