import { afterEach, describe, expect, it, vi } from "vitest";
import type { IncidentSnapshot } from "../src/shared/incident";
import { chat, feed, newId, record, request, settleRole } from "./app";
import { fakeWorkersAI, type ModelReply } from "./fake-ai";

/**
 * Role confirmation (#37) through the agent: the Guide proposes who holds a role, and only the
 * person it names confirms or rejects it with POST /agents/incident-agent/:id/roles.
 */

afterEach(() => vi.restoreAllMocks());

const assign = (role: string, person: string): ModelReply => ({ calls: [{ name: "assign_role", args: { role, person } }] });

describe("roles", () => {
  it("proposes a role the chat gives, and only the person named can confirm it", async () => {
    fakeWorkersAI([assign("commander", "Priya"), { text: "Asked Priya to confirm." }]);
    const id = newId();

    await chat(id, "Priya is taking point", { author: "Sam" });

    const proposed = await record(id);
    expect(proposed.roles.commander).toBeUndefined();
    expect(proposed.proposedRoles.commander?.person).toBe("Priya");

    const bySam = await settleRole(id, "commander", "confirm", "Sam");
    expect(bySam.status).toBe(403);
    expect(await bySam.text()).toBe("Only Priya can confirm or reject this.");

    const byPriya = await settleRole(id, "commander", "confirm", "Priya Shah");
    expect(byPriya.status).toBe(200);
    const { state } = (await byPriya.json()) as IncidentSnapshot;
    expect(state.roles.commander).toBe("Priya");
    expect(state.proposedRoles).toEqual({});
    expect(await feed(id)).toContain("notice: Priya confirmed they're incident commander.");
  });

  it("remembers a rejection, so the Guide doesn't propose them again unless they claim it", async () => {
    const ai = fakeWorkersAI([
      assign("comms", "Alex"),
      { text: "Asked Alex to confirm." },
      assign("comms", "Alex"),
      { text: "Who is on comms, then?" },
      assign("comms", "Alex"),
      { text: "Asked Alex to confirm." },
    ]);
    const id = newId();

    await chat(id, "Alex is on comms", { author: "Sam" });
    const rejected = await settleRole(id, "comms", "reject", "Alex");
    expect(rejected.status).toBe(200);
    const afterReject = await record(id);
    expect(afterReject.proposedRoles).toEqual({});
    expect(afterReject.declinedRoles.comms).toEqual(["Alex"]);
    expect(await feed(id)).toContain("notice: Alex said they aren't on comms.");

    const again = await chat(id, "Alex is on comms", { author: "Sam" });
    expect(again.body).toContain("Alex already said they aren't on comms");
    expect((await record(id)).proposedRoles).toEqual({});

    await chat(id, "I'm on comms after all", { author: "Alex" });
    expect((await record(id)).proposedRoles.comms?.person).toBe("Alex");
    expect((await settleRole(id, "comms", "confirm", "Alex")).status).toBe(200);
    const confirmed = await record(id);
    expect(confirmed.roles.comms).toBe("Alex");
    expect(confirmed.declinedRoles).toEqual({});
    expect(ai.unused()).toBe(0);
  });

  it("won't propose a role nobody gave", async () => {
    fakeWorkersAI([assign("ops", "Jordan"), { text: "Is Jordan on ops?" }]);
    const id = newId();

    const reply = await chat(id, "Jordan is looking at the logs", { author: "Sam" });

    expect(reply.body).toContain("Nobody said Jordan holds the ops role");
    expect((await record(id)).proposedRoles).toEqual({});
  });

  it("keeps a confirmed holder until the new person confirms", async () => {
    fakeWorkersAI([
      assign("commander", "Priya"),
      { text: "Asked Priya to confirm." },
      assign("commander", "Sam"),
      { text: "Asked Sam to confirm." },
    ]);
    const id = newId();
    await chat(id, "Priya is taking point", { author: "Sam" });
    await settleRole(id, "commander", "confirm", "Priya");

    await chat(id, "I'll run the incident", { author: "Sam" });

    const handover = await record(id);
    expect(handover.roles.commander).toBe("Priya");
    expect(handover.proposedRoles.commander?.person).toBe("Sam");
    await settleRole(id, "commander", "confirm", "Sam");
    expect((await record(id)).roles.commander).toBe("Sam");
  });

  it("checks the request", async () => {
    fakeWorkersAI();
    const id = newId();
    await chat(id, "Search is down");
    const post = (body: string) => request(`/agents/incident-agent/${id}/roles`, { method: "POST", body });

    expect((await request(`/agents/incident-agent/${id}/roles`)).status).toBe(405);
    expect((await post("not json")).status).toBe(400);
    expect((await post(JSON.stringify({ role: "chef", decision: "confirm" }))).status).toBe(400);
    expect((await post(JSON.stringify({ role: "ops", decision: "maybe" }))).status).toBe(400);
    expect((await post(JSON.stringify({ role: "ops", decision: "confirm", author: "x".repeat(2000) }))).status).toBe(413);
    const nobody = await post(JSON.stringify({ role: "ops", decision: "confirm", author: "Sam" }));
    expect(nobody.status).toBe(409);
    expect(await nobody.text()).toBe("Nobody is waiting to confirm that role.");
  });
});
