import { describe, expect, it } from "vitest";
import { blankIncident, type Incident, type SuspectStatus } from "../../shared/incident";
import { pendingSummary, type PendingProposal } from "../../shared/pending";
import {
  judgeContext, judgePrompt, outcomeFor, proposalOf, verdictOf,
  type JudgeAnswer, type JudgeRequest, type JudgeStatement, type Proposal,
} from "./judge";

describe("outcomeFor", () => {
  it.each([[0, "ask"], [49, "ask"], [50, "confirm"], [90, "confirm"], [91, "apply"], [100, "apply"]])(
    "maps %i to %s",
    (score, outcome) => expect(outcomeFor(score)).toBe(outcome),
  );
});

describe("proposalOf", () => {
  const suspect = (status: SuspectStatus, change = "PR #48"): PendingProposal => ({
    tool: "mark_suspect", input: { change, status, url: "https://github.com/acme/checkout/pull/48" },
  });

  it.each<{ change: PendingProposal; expected: Proposal }>([
    {
      change: { tool: "set_severity", input: { severity: "SEV2" } },
      expected: { kind: "severity", name: "severity", target: "SEV2", rivals: ["SEV1", "SEV3"] },
    },
    {
      change: { tool: "set_status", input: { status: "identified", at: null } },
      expected: { kind: "status", name: "status", target: "identified", rivals: [] },
    },
    {
      change: { tool: "set_status", input: { status: "monitoring", at: null } },
      expected: { kind: "status", name: "status", target: "monitoring", rivals: [] },
    },
    {
      change: { tool: "resolve_incident", input: { at: null } },
      expected: { kind: "status", name: "status", target: "resolved", rivals: [] },
    },
    {
      change: { tool: "add_action_item", input: { text: "Add a regression test", owner: null } },
      expected: { kind: "follow-up work", name: 'the item "Add a regression test"', target: "follow_up", rivals: [] },
    },
    {
      change: { tool: "add_action_item", input: { text: "Add a regression test", owner: "Sam Lee" } },
      expected: { kind: "follow-up work", name: 'the item "Add a regression test"', target: "follow_up", rivals: [] },
    },
    {
      change: suspect("confirmed"),
      expected: { kind: "change", name: "PR #48", target: "cause", rivals: ["not_cause", "suspect_again"] },
    },
    {
      change: suspect("ruled_out", "PR #48 in acme/checkout"),
      expected: { kind: "change", name: "PR #48 in acme/checkout", target: "not_cause", rivals: ["cause", "suspect_again"] },
    },
    {
      change: suspect("suspected"),
      expected: { kind: "change", name: "PR #48", target: "suspect_again", rivals: ["cause", "not_cause"] },
    },
  ])("reads a pending summary for $change.tool with target $expected.target", ({ change, expected }) => {
    expect(proposalOf(change.tool, pendingSummary(change))).toEqual(expected);
  });

  it("reads an incident commander assignment", () => {
    expect(proposalOf("assign_role", "Give the incident commander role to Sam Lee")).toEqual({
      kind: "role", name: "incident commander", target: "Sam Lee", rivals: [],
    });
  });

  it("throws on an unreadable status change", () => {
    expect(() => proposalOf("set_status", "Move the status to investigating")).toThrow("The judge can't read the change for set_status");
  });
});

const severityRequest: JudgeRequest = {
  tool: "set_severity", change: "Set the severity to SEV2", message: "This is SEV2.", previousReply: "", context: [],
};

const ruleOutRequest: JudgeRequest = {
  tool: "mark_suspect", change: "Rule out PR #48", message: "PR #48 caused the outage.", previousReply: "", context: [],
};

describe("judgePrompt", () => {
  it("sends the same subject and data for confirming and ruling out the same change", () => {
    const prompt = judgePrompt(ruleOutRequest);
    expect(prompt).toBe(judgePrompt({ ...ruleOutRequest, change: "Confirm PR #48 as a cause" }));
    expect(JSON.parse(prompt)).toEqual({
      subject: { kind: "change", name: "PR #48" },
      values: ["cause", "not_cause", "suspect_again", "shipped"],
      record: [],
      guideReplyBefore: null,
      writer: "the reporter",
      message: ruleOutRequest.message,
    });
  });

  it("clips a long message and keeps only the first 12 record lines in valid JSON", () => {
    const message = 'Checkout says "timeout".\n'.repeat(100);
    const context = Array.from({ length: 15 }, (_, index) => `Record line ${index + 1}`);
    const prompt = judgePrompt({
      ...severityRequest, message, author: "Sam", previousReply: "Was this SEV2?", context,
    });

    expect(JSON.parse(prompt)).toEqual({
      subject: { kind: "severity", name: "severity" },
      values: ["SEV1", "SEV2", "SEV3"],
      record: context.slice(0, 12),
      guideReplyBefore: "Was this SEV2?",
      writer: "Sam",
      message: `${message.slice(0, 2000)}…`,
    });
  });
});

function statement(value: string, options: Partial<Omit<JudgeStatement, "about" | "value">> = {}): JudgeStatement {
  return { about: "this incident", value, form: "says", limit: "none", negated: false, ...options };
}

function answer(...statements: JudgeStatement[]): JudgeAnswer {
  return { reason: "  Based on\n the reply.  ", statements, confidence: 95 };
}

describe("verdictOf", () => {
  it.each([
    { form: "says", score: 95, outcome: "apply" },
    { form: "requests", score: 95, outcome: "apply" },
    { form: "yes", score: 90, outcome: "confirm" },
    { form: "implies", score: 90, outcome: "confirm" },
  ] as const)("scores $form at $score ($outcome)", ({ form, score, outcome }) => {
    const verdict = verdictOf(answer(statement("SEV2", { form })), {
      ...severityRequest, previousReply: "Should I set SEV2?",
    });
    expect(verdict).toEqual({ stated: true, confidence: score, score, reason: `[SEV2 ${form} none] Based on the reply.` });
    expect(outcomeFor(verdict.score)).toBe(outcome);
  });

  it("reads yes with no previous Guide reply as implies", () => {
    const verdict = verdictOf(answer(statement("SEV2", { form: "yes" })), severityRequest);
    expect(verdict).toMatchObject({ stated: true, score: 90, reason: "[SEV2 implies none] Based on the reply." });
  });

  it.each(["elsewhere", "unsure", "ambiguous"] as const)("asks when the statement's limit is %s", (limit) => {
    const verdict = verdictOf(answer(statement("SEV2", { limit })), severityRequest);
    expect(verdict).toMatchObject({ stated: false, score: 5 });
  });

  it("asks when the proposed severity is negated", () => {
    const verdict = verdictOf(answer(statement("SEV2", { negated: true })), severityRequest);
    expect(verdict).toMatchObject({ stated: false, score: 5 });
  });

  it("asks when another stated severity contradicts the proposed one", () => {
    const verdict = verdictOf(answer(statement("SEV2"), statement("SEV1")), severityRequest);
    expect(verdict).toMatchObject({ stated: false, score: 5 });
  });

  it("asks when the proposed rule-out is read as a cause", () => {
    const verdict = verdictOf(answer(statement("cause")), ruleOutRequest);
    expect(verdict).toMatchObject({ stated: false, score: 5 });
  });

  it.each(["cause", "not_cause"])("applies a rule-out when it reads a negated %s", (value) => {
    const verdict = verdictOf(answer(statement(value, { negated: true })), ruleOutRequest);
    expect(verdict).toMatchObject({ stated: true, score: 95, reason: "[not_cause says none] Based on the reply." });
  });

  const roleRequest: JudgeRequest = {
    tool: "assign_role", change: "Give the incident commander role to Sam Lee",
    message: "I'm IC.", previousReply: "", context: [], author: "Sam Lee",
  };

  it("asks when the person is given a different role", () => {
    const verdict = verdictOf(answer(statement("Sam Lee", { role: "ops" })), roleRequest);
    expect(verdict).toMatchObject({ stated: false, score: 5 });
  });

  it("matches writer to the author", () => {
    const verdict = verdictOf(answer(statement("writer", { role: "incident commander" })), roleRequest);
    expect(verdict).toMatchObject({ stated: true, score: 95 });
  });

  it("matches writer to the reporter when there is no author", () => {
    const verdict = verdictOf(answer(statement("writer", { role: "incident commander" })), {
      tool: "assign_role", change: "Give the incident commander role to the reporter", previousReply: "",
    });
    expect(verdict).toMatchObject({ stated: true, score: 95 });
  });

  it("matches Sam to Sam Lee", () => {
    const verdict = verdictOf(answer(statement("Sam", { role: "incident commander" })), roleRequest);
    expect(verdict).toMatchObject({ stated: true, score: 95 });
  });

  it("caps the score below confirmation when a mismatch has low confidence", () => {
    const verdict = verdictOf({ ...answer(statement("SEV1")), confidence: 20 }, severityRequest);
    expect(verdict).toMatchObject({ stated: false, score: 49 });
  });

  it("scores an empty reading at full confidence as zero", () => {
    expect(verdictOf({ ...answer(), confidence: 100 }, severityRequest)).toEqual({
      stated: false, confidence: 100, score: 0, reason: "[nothing] Based on the reply.",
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
