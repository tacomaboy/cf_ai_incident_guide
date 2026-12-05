import { afterEach, expect, it, vi } from "vitest";
import { chat, newId, record, request, settled } from "./app";
import { fakeWorkersAI } from "./fake-ai";

afterEach(() => vi.restoreAllMocks());

it("shows new incidents and pending callouts to invited dashboards without sharing workspace ownership", async () => {
  fakeWorkersAI();
  const workspace = crypto.randomUUID();
  const otherWorkspace = crypto.randomUUID();
  const incident = newId();
  const share = () => request("/api/workspaces/dashboard-link", {
    method: "POST",
    headers: { "x-workspace": workspace },
  });
  const link = await share();
  expect(link.status).toBe(200);
  const { token } = await link.json<{ token: string }>();
  expect(token).not.toBe(workspace);
  expect(await (await share()).json()).toEqual({ token });

  const dashboardPath = `/api/workspace-dashboards/${token}`;
  const dashboard = async () => {
    const response = await request(dashboardPath);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return response.json<{ incidents: { id: string; requestedResponders?: string[] }[] }>();
  };
  expect(await dashboard()).toEqual({ incidents: [] });
  expect((await request(`/api/workspace-dashboards/${workspace}`)).status).toBe(404);

  await chat(incident, "Checkout is down. @{Sam Lee}, please join.", { workspace, author: "Priya" });
  await settled(incident);
  await vi.waitFor(async () => {
    expect((await dashboard()).incidents).toEqual([
      expect.objectContaining({ id: incident, requestedResponders: ["Sam Lee"] }),
    ]);
  });
  expect(await (await request(`/agents/team-agent/${otherWorkspace}`)).json()).toMatchObject({ incidents: [] });
  expect(await record(incident)).not.toHaveProperty("workspace");

  const incidentPath = `/agents/incident-agent/${incident}`;
  const respond = (name: string) => request(`${incidentPath}/respond`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });
  expect((await respond("Taylor")).status).toBe(204);
  expect((await dashboard()).incidents[0]?.requestedResponders).toEqual(["Sam Lee"]);
  expect((await respond("Sam Lee")).status).toBe(204);
  await vi.waitFor(async () => {
    expect((await dashboard()).incidents[0]?.requestedResponders ?? []).toEqual([]);
  });
  expect((await request(`/api/incidents/${incident}`, {
    method: "DELETE",
    headers: { "x-workspace": token },
  })).status).toBe(403);
  expect((await request(`/api/workspaces/${workspace}`, {
    method: "DELETE",
    headers: { "x-workspace": workspace },
  })).status).toBe(200);
  expect((await request(dashboardPath)).status).toBe(404);
});
