import { describe, expect, it } from "vitest";
import { blankIncident, type Incident } from "./incident";
import { decideRole, displayName, isNamed, proposeRole } from "./roles";

const record = (changes: Partial<Incident> = {}): Incident => ({ ...blankIncident("inc", new Date("2026-12-03T10:00:00Z")), ...changes });
const AT = "2026-12-03T10:05:00.000Z";

describe("proposeRole", () => {
  it("sets the proposal and leaves roles empty on an empty record", () => {
    const result = proposeRole(record(), "comms", "Sam", "writer", AT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.incident.roles).toEqual({});
    expect(result.incident.proposedRoles.comms).toEqual({ person: "Sam", at: AT });
  });

  it("keeps a newer proposal when an older message proposes someone else", () => {
    const newer = { person: "Priya", at: "2026-12-03T10:06:00.000Z" };
    const incident = record({ roles: { commander: "Priya" }, proposedRoles: { comms: newer } });
    expect(proposeRole(incident, "comms", "Sam", "writer", AT)).toMatchObject({ ok: false, status: 409 });
    expect(proposeRole(record({ roles: { comms: "Sam" }, proposedRoles: { comms: newer } }), "comms", "Sam", "writer", AT)).toMatchObject({ ok: false, status: 409 });
    expect(proposeRole(incident, "comms", "Priya", "writer", AT)).toMatchObject({ ok: true, incident });
    expect(proposeRole(incident, "comms", "Sam", "writer", "2026-12-03T10:07:00.000Z")).toMatchObject({ ok: true });
  });

  it("keeps the current holder when proposing someone else", () => {
    const result = proposeRole(record({ roles: { comms: "Sam" } }), "comms", "Ana", "writer", AT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.incident.roles.comms).toBe("Sam");
    expect(result.incident.proposedRoles.comms).toEqual({ person: "Ana", at: AT });
    expect(result.message).toContain("Sam keeps the role");
  });

  it("withdraws a waiting proposal when the current holder is proposed in lowercase", () => {
    const incident = record({ roles: { comms: "Sam" }, proposedRoles: { comms: { person: "Ana", at: AT } } });
    const result = proposeRole(incident, "comms", "sam", "writer", AT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.incident.proposedRoles.comms).toBeUndefined();
    expect(result.message).toContain("withdrawn");
  });

  it("returns the very same incident when the person is already proposed", () => {
    const incident = record({ proposedRoles: { comms: { person: "Sam", at: AT } } });
    const result = proposeRole(incident, "comms", "Sam", "writer", AT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.incident).toBe(incident);
  });

  it("replaces a waiting proposal with a newer one for someone else", () => {
    const incident = record({ proposedRoles: { comms: { person: "Ana", at: "2026-12-03T10:04:00.000Z" } } });
    const result = proposeRole(incident, "comms", "Sam", "writer", AT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.incident.proposedRoles.comms).toEqual({ person: "Sam", at: AT });
  });

  it("refuses a declined person unless they propose themselves, ignoring case", () => {
    const incident = record({ declinedRoles: { comms: ["Priya"] } });
    const refused = proposeRole(incident, "comms", "Priya", "Sam", AT);
    expect(refused).toMatchObject({ ok: false, status: 409 });

    const self = proposeRole(incident, "comms", "Priya", "priya", AT);
    expect(self.ok).toBe(true);
    if (!self.ok) return;
    expect(self.incident.proposedRoles.comms).toEqual({ person: "Priya", at: AT });
  });

  it("holds a decline under the names the rejecting page goes by", () => {
    const proposed = record({ proposedRoles: { comms: { person: "Sam", at: AT } } });
    const rejected = decideRole(proposed, "comms", false, "Sam Lee");
    if (!rejected.ok) throw new Error(rejected.error);
    expect(rejected.incident.declinedRoles.comms).toEqual(["Sam", "Sam Lee"]);
    expect(proposeRole(rejected.incident, "comms", "Sam Lee", "Ana", AT)).toMatchObject({ ok: false, status: 409 });
    expect(proposeRole(rejected.incident, "comms", "sam", "Ana", AT)).toMatchObject({ ok: false, status: 409 });
    expect(proposeRole(rejected.incident, "comms", "Sam Patel", "Ana", AT).ok).toBe(true);
  });

  it("holds a full-name decline against a first-name proposal", () => {
    const incident = record({ declinedRoles: { comms: ["Sam Lee"] } });
    expect(proposeRole(incident, "comms", "Sam", "Ana", AT)).toMatchObject({ ok: false, status: 409 });
  });

  it("lets someone who declined claim the role themselves under a shorter name", () => {
    const incident = record({ declinedRoles: { comms: ["Sam", "Sam Lee"] } });
    expect(proposeRole(incident, "comms", "Sam", "Sam Lee", AT).ok).toBe(true);
  });

  it("lets an unnamed writer's own role be proposed even when they declined it", () => {
    const incident = record({ declinedRoles: { commander: ["the reporter"] } });
    const result = proposeRole(incident, "commander", "the reporter", undefined, AT);
    expect(result.ok).toBe(true);
  });
});

describe("decideRole", () => {
  it("makes the person the holder when they confirm their own proposal", () => {
    const incident = record({ proposedRoles: { comms: { person: "Sam", at: AT } } });
    const result = decideRole(incident, "comms", true, "Sam");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.incident.roles.comms).toBe("Sam");
    expect(result.incident.proposedRoles.comms).toBeUndefined();
    expect(result.message).toBe("Sam confirmed they're on comms.");
  });

  it("drops the confirming person from the declined list", () => {
    const incident = record({ proposedRoles: { comms: { person: "Sam", at: AT } }, declinedRoles: { comms: ["Sam", "Ana"] } });
    const result = decideRole(incident, "comms", true, "Sam");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.incident.declinedRoles.comms).toEqual(["Ana"]);
  });

  it("clears a decline under either name when that person later confirms", () => {
    const incident = record({
      proposedRoles: { comms: { person: "Sam", at: AT } },
      declinedRoles: { comms: ["Sam", "Sam Lee", "Ana"] },
    });
    const result = decideRole(incident, "comms", true, "Sam Lee");
    if (!result.ok) throw new Error(result.error);
    expect(result.incident.declinedRoles.comms).toEqual(["Ana"]);
  });

  it("keeps the current holder and records the decline when the person rejects", () => {
    const incident = record({ roles: { comms: "Ana" }, proposedRoles: { comms: { person: "Sam", at: AT } } });
    const result = decideRole(incident, "comms", false, "Sam");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.incident.proposedRoles.comms).toBeUndefined();
    expect(result.incident.roles.comms).toBe("Ana");
    expect(result.incident.declinedRoles.comms).toEqual(["Sam"]);
    expect(result.message).toBe("Sam said they aren't on comms.");
  });

  it("refuses another person's settlement and leaves the record unchanged", () => {
    const incident = record({ proposedRoles: { comms: { person: "Sam", at: AT } } });
    const before = JSON.parse(JSON.stringify(incident));
    const result = decideRole(incident, "comms", true, "Ana");
    expect(result).toMatchObject({ ok: false, status: 403 });
    expect(incident).toEqual(before);
  });

  it("lets a page posting as only an emoji settle a proposal for the reporter", () => {
    const incident = record({ proposedRoles: { commander: { person: "the reporter", at: AT } } });
    const rejected = decideRole(incident, "commander", false, "🦊");
    if (!rejected.ok) throw new Error(rejected.error);
    expect(rejected.incident.declinedRoles.commander).toEqual(["the reporter"]);
  });

  it("refuses to settle a role when nobody is waiting to confirm it", () => {
    const result = decideRole(record(), "comms", true, "Sam");
    expect(result).toMatchObject({ ok: false, status: 409 });
  });

  it("lets an unnamed page confirm a proposal for the reporter, with an empty or missing name", () => {
    const withEmpty = decideRole(record({ proposedRoles: { commander: { person: "the reporter", at: AT } } }), "commander", true, "");
    expect(withEmpty.ok).toBe(true);
    if (!withEmpty.ok) return;
    expect(withEmpty.incident.roles.commander).toBe("the reporter");

    const withUndefined = decideRole(record({ proposedRoles: { commander: { person: "the reporter", at: AT } } }), "commander", true, undefined);
    expect(withUndefined.ok).toBe(true);
    if (!withUndefined.ok) return;
    expect(withUndefined.incident.roles.commander).toBe("the reporter");
  });
});

describe("isNamed", () => {
  it("ignores case and extra spacing in a full name", () => {
    expect(isNamed("Sam  Lee", "sam lee")).toBe(true);
  });

  it("matches a one-word name against the first word of a page's name only", () => {
    expect(isNamed("Sam", "Sam Lee")).toBe(true);
    expect(isNamed("Sam Lee", "Sam")).toBe(false);
    expect(isNamed("Sam", "Samantha")).toBe(false);
  });

  it("treats a page whose name the Worker would strip to nothing as the reporter", () => {
    expect(isNamed("the reporter", "🦊")).toBe(true);
    expect(isNamed("the reporter", "   ")).toBe(true);
    expect(isNamed("Sam", "🦊 Sam")).toBe(true);
  });

  it("treats a page with no name as the reporter", () => {
    expect(isNamed("the reporter", "")).toBe(true);
    expect(isNamed("the reporter", undefined)).toBe(true);
    expect(isNamed("Sam", "")).toBe(false);
  });
});

describe("displayName", () => {
  it("keeps a name the way the Worker does", () => {
    expect(displayName("  Sam   Lee ")).toBe("Sam Lee");
    expect(displayName("🦊 Sam")).toBe("Sam");
    expect(displayName("x".repeat(50))).toHaveLength(40);
  });

  it("gives nothing for a name with no letters or digits", () => {
    expect(displayName("🦊")).toBeUndefined();
    expect(displayName("")).toBeUndefined();
    expect(displayName(42)).toBeUndefined();
  });
});
