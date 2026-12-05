import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chat, newId, request, settled } from "./app";
import { fakeWorkersAI } from "./fake-ai";

/** The Worker's own routes: health, deletion, the live event stream and what it refuses. */

afterEach(() => vi.restoreAllMocks());

/**
 * The tables left in an incident agent's storage. Deleting wipes them; in production the agent
 * also restarts, so the id reads as a new, blank incident, but the test runtime keeps the wiped
 * instance running, so the record can't be read back here.
 */
async function tablesOf(id: string): Promise<string[]> {
  const stub = env.IncidentAgent.get(env.IncidentAgent.idFromName(id));
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map((row) => row.name)
      .filter((name) => !name.startsWith("_cf")),
  );
}

describe("the Worker", () => {
  it("answers the health check", async () => {
    const response = await request("/api/health");
    expect(await response.json()).toEqual({ ok: true, service: "incident-guide" });
  });

  it("refuses WebSockets: the app uses HTTP and Server-Sent Events", async () => {
    const response = await request(`/agents/incident-agent/${newId()}`, { headers: { upgrade: "websocket" } });
    expect(response.status).toBe(403);
  });

  it("limits model requests per client", async () => {
    fakeWorkersAI();
    const client = `10.0.0.${Math.floor(Math.random() * 200) + 1}`;
    const id = newId();
    // Six a minute (AI_LIMITER in wrangler.jsonc); an empty body costs a request without a model call.
    for (let n = 0; n < 6; n += 1) {
      const response = await request(`/agents/incident-agent/${id}/chat`, { method: "POST", body: "{}", client });
      expect(response.status).toBe(400);
    }
    const refused = await request(`/agents/incident-agent/${id}/chat`, { method: "POST", body: "{}", client });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
  });

  it("limits decisions per client, roles and changes worth a look together (#17)", async () => {
    const client = `10.0.1.${Math.floor(Math.random() * 200) + 1}`;
    const id = newId();
    // Ten a minute (DECISION_LIMITER in wrangler.jsonc); an empty body costs a decision without changing anything.
    for (let n = 0; n < 10; n += 1) {
      const response = await request(`/agents/incident-agent/${id}/${n % 2 ? "roles" : "suspects"}`, { method: "POST", body: "{}", client });
      expect(response.status).toBe(400);
    }
    const refused = await request(`/agents/incident-agent/${id}/suspects`, { method: "POST", body: "{}", client });
    expect(refused.status).toBe(429);
    expect(await refused.text()).toContain("a few decisions a minute");
    // Reading the record isn't a decision.
    expect((await request(`/agents/incident-agent/${id}`, { client })).status).toBe(200);
  });
});

describe("live events", () => {
  /** Reads Server-Sent Events from /events until `count` have arrived, then hangs up. */
  async function readEvents(path: string, count: number, headers: Record<string, string> = {}) {
    const response = await request(path, { headers });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    const events: { event: string; id?: string; data: unknown }[] = [];
    while (events.length < count) {
      const { value, done } = await reader.read();
      if (done) break;
      text += value;
      let end: number;
      while ((end = text.indexOf("\n\n")) >= 0) {
        const block = text.slice(0, end);
        text = text.slice(end + 2);
        const fields = Object.fromEntries(
          block.split("\n").flatMap((line) => {
            const match = /^(event|id|data): (.*)$/.exec(line);
            return match ? [[match[1], match[2]]] : [];
          }),
        );
        if (fields.event) events.push({ event: fields.event, id: fields.id, data: JSON.parse(fields.data ?? "null") });
      }
    }
    await reader.cancel();
    return events;
  }

  it("sends the record first, then the activity, and replays only what a reconnect missed", async () => {
    fakeWorkersAI([{ text: "First reply." }, { text: "Second reply." }]);
    const id = newId();
    await chat(id, "Search is down", { author: "Sam" });
    await settled(id);
    await chat(id, "Still down", { author: "Sam" });

    const all = await readEvents(`/agents/incident-agent/${id}/events`, 6);
    expect(all[0]).toMatchObject({ event: "record", data: { agent: "IncidentAgent", id } });
    const activity = all.slice(1);
    expect(activity.every((item) => item.event === "activity")).toBe(true);
    const seqs = activity.map((item) => Number(item.id));
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));

    const missed = await readEvents(`/agents/incident-agent/${id}/events`, 3, { "last-event-id": String(seqs[2]) });
    expect(missed[0]?.event).toBe("record");
    expect(missed.slice(1).map((item) => Number(item.id))).toEqual(seqs.slice(3, 5));
  });
});

describe("deleting", () => {
  it("deletes an incident only for the workspace that opened it", async () => {
    fakeWorkersAI();
    const workspace = `ws-${crypto.randomUUID()}`;
    const id = newId();
    await chat(id, "Search is down", { workspace });
    await settled(id);
    const remove = (caller?: string) =>
      request(`/api/incidents/${id}`, { method: "DELETE", ...(caller ? { headers: { "x-workspace": caller } } : {}) });

    expect((await remove()).status).toBe(400);
    expect((await remove(`ws-${crypto.randomUUID()}`)).status).toBe(403);
    expect((await request(`/api/incidents/${id}`)).status).toBe(405);

    expect(await tablesOf(id)).not.toEqual([]);
    expect((await remove(workspace)).status).toBe(204);
    expect(await tablesOf(id)).toEqual([]);
    const team = await getAgentByName(env.TeamAgent, workspace);
    expect(await team.incidentIds()).toEqual([]);
  });

  it("deletes a workspace and every incident in it", async () => {
    fakeWorkersAI();
    const workspace = `ws-${crypto.randomUUID()}`;
    const ids = [newId(), newId()];
    for (const id of ids) {
      await chat(id, "Search is down", { workspace });
      await settled(id);
    }

    expect((await request(`/api/workspaces/${workspace}`, { method: "DELETE", headers: { "x-workspace": `ws-${crypto.randomUUID()}` } })).status).toBe(403);
    const deleted = await request(`/api/workspaces/${workspace}`, { method: "DELETE", headers: { "x-workspace": workspace } });

    expect(await deleted.json()).toEqual({ deletedIncidents: 2 });
    for (const id of ids) expect(await tablesOf(id)).toEqual([]);
  });
});
