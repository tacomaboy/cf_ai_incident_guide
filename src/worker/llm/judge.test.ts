import { describe, expect, it } from "vitest";
import { blankIncident, type Incident } from "../../shared/incident";
import { judgeContext, judgePrompt, outcomeFor, verdictOf } from "./judge";

describe("outcomeFor", () => {
  it.each([[0, "ask"], [49, "ask"], [50, "confirm"], [90, "confirm"], [91, "apply"], [100, "apply"]])(
    "maps %i to %s",
    (score, outcome) => expect(outcomeFor(score)).toBe(outcome),
  );
});

describe("verdictOf", () => {
  it.each([
    { stated: true, given: -2, confidence: 0, score: 0 },
    { stated: true, given: 102, confidence: 100, score: 100 },
    { stated: true, given: 70.6, confidence: 71, score: 71 },
    { stated: false, given: 70.6, confidence: 71, score: 29 },
  ])("turns confidence $given with stated=$stated into score $score", ({ stated, given, confidence, score }) => {
    expect(verdictOf({ stated, confidence: given, reason: "  Based on\n the reply.  " })).toEqual({
      stated, confidence, score, reason: "Based on the reply.",
    });
  });
});

describe("judgePrompt", () => {
  it("clips a long message and keeps only the first 12 record lines in valid JSON", () => {
    const message = 'Checkout says "timeout".\n'.repeat(100);
    const context = Array.from({ length: 15 }, (_, index) => `Record line ${index + 1}`);
    const prompt = judgePrompt({
      tool: "set_severity", change: "Set the severity to SEV2", message, author: "Sam", previousReply: "Was this SEV2?", context,
    });

    expect(JSON.parse(prompt)).toEqual({
      proposedChange: "Set the severity to SEV2",
      record: context.slice(0, 12),
      guideReplyBefore: "Was this SEV2?",
      writer: "Sam",
      message: `${message.slice(0, 2000)}…`,
    });
  });
});

describe("judgeContext", () => {
  const at = "2026-12-05T10:00:00.000Z";
  const incident: Incident = {
    ...blankIncident("inc", new Date(at)),
    severity: "SEV2",
    status: "monitoring",
    roles: { commander: "Sam" },
    proposedRoles: { ops: { person: "Priya", at } },
    suspectedChanges: [{
      source: "github", where: "acme/checkout", kind: "pr", ref: "PR #48", title: "Lower the timeout",
      url: "https://github.com/acme/checkout/pull/48", at, score: 0.5, reason: "Landed before the outage", status: "suspected",
    }],
  };

  it("shows the current severity", () => {
    expect(judgeContext(incident, "set_severity")).toEqual(["Severity now: SEV2"]);
  });

  it("shows the current status for a move or resolution", () => {
    expect(judgeContext(incident, "set_status")).toEqual(["Status now: monitoring"]);
    expect(judgeContext(incident, "resolve_incident")).toEqual(["Status now: monitoring"]);
  });

  it("shows confirmed and proposed roles", () => {
    expect(judgeContext(incident, "assign_role")).toEqual(["Roles now: commander: Sam, ops: Priya (awaiting confirmation)"]);
  });

  it("shows a change worth a look and its status", () => {
    expect(judgeContext(incident, "mark_suspect")).toEqual([
      'Change worth a look: PR #48 in acme/checkout (pr), "Lower the timeout", status suspected',
    ]);
  });
});
