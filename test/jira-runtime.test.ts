import { afterEach, describe, expect, it, vi } from "vitest";
import { jiraApi } from "../src/worker/channels/jira-api";

const site = "https://jira.example.invalid";
const path = "/project/INC";
const email = "guide@example.invalid";
const token = "test-token";
const client = jiraApi({ baseUrl: site, projectKey: "INC", email, token });

function mockJira(response: Response) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    // Workerd validates fetch options when it constructs the request.
    const request = new Request(input, init);
    expect(request.url).toBe(`${site}/rest/api/3${path}`);
    expect(request.redirect).toBe("manual");
    expect(request.headers.get("authorization")).toBe(`Basic ${btoa(`${email}:${token}`)}`);
    return response;
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe("Jira requests in Workerd", () => {
  it("accepts the fetch options under the Worker compatibility settings", async () => {
    const job = { key: "INC" };
    const fetch = mockJira(Response.json(job));

    await expect(client.request(path)).resolves.toEqual(job);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("rejects a redirect from Jira without making a second request", async () => {
    const fetch = mockJira(Response.redirect("https://other.example.invalid/login", 302));

    await expect(client.request(path)).rejects.toThrow("Jira GET /project/INC: HTTP 302");
    expect(fetch).toHaveBeenCalledOnce();
  });
});
