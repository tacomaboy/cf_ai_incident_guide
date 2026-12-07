import { describe, expect, it } from "vitest";
import { blankIncident, type Incident, type SuspectedChange } from "./incident";
import {
  addPending,
  livePending,
  MAX_PENDING,
  pendingBasis,
  pendingInThread,
  pendingKey,
  pendingSummary,
  withoutPending,
  type PendingChange,
  type PendingProposal,
} from "./pending";

const AT = "2026-12-05T10:05:00.000Z";
const incident = blankIncident("inc", new Date("2026-12-05T10:00:00Z"));
const suspect: SuspectedChange = {
  source: "github", where: "acme/checkout", kind: "pr", ref: "PR #48", title: "Lower the timeout",
  url: "https://github.com/acme/checkout/pull/48", at: "2026-12-05T09:58:00.000Z",
  score: 0.5, reason: "Landed before the outage", status: "suspected",
};

const severity = { tool: "set_severity", input: { severity: "SEV2" } } as const;
const status = { tool: "set_status", input: { status: "monitoring", at: null } } as const;
const action = { tool: "add_action_item", input: { text: "Add  Checkout Alert", owner: "Priya" } } as const;
const decision = { tool: "mark_suspect", input: { change: suspect.ref, url: suspect.url, status: "confirmed" } } as const;
const resolve = { tool: "resolve_incident", input: { at: null } } as const;

describe("pendingKey", () => {
  it.each<[PendingProposal, string]>([
    [severity, "severity"],
    [status, "status"],
    [action, "action:add checkout alert"],
    [decision, `suspect:${suspect.url}`],
    [resolve, "status"],
  ])("uses the target for %j", (proposal, key) => {
    expect(pendingKey(proposal)).toBe(key);
  });
});

describe("pendingBasis", () => {
  it("reads the current field, even when the proposed value differs", () => {
    const current: Incident = { ...incident, severity: "SEV1", status: "identified", suspectedChanges: [suspect] };
    expect(pendingBasis(current, severity)).toBe("SEV1");
    expect(pendingBasis(current, status)).toBe("identified");
    expect(pendingBasis(current, resolve)).toBe("identified");
    expect(pendingBasis(current, decision)).toBe("suspected");
    expect(pendingBasis(current, action)).toBeNull();
  });

  it("distinguishes a missing severity and a missing suspect", () => {
    expect(pendingBasis(incident, severity)).toBe("none");
    expect(pendingBasis(incident, decision)).toBe("gone");
  });
});

type HeldFields = Omit<PendingChange, "tool" | "input">;

function held(proposal: PendingProposal, id: string, basis: string | null, fields: Partial<HeldFields> = {}): PendingChange {
  return { ...proposal, id, basis, at: AT, source: "web", summary: pendingSummary(proposal), ...fields };
}

const updateDocs = held({ tool: "add_action_item", input: { text: "更新文档", owner: null } }, "docs", null);
const addTests = held({ tool: "add_action_item", input: { text: "添加测试", owner: null } }, "tests", null);

describe("livePending", () => {
  const waitingSeverity = held(severity, "severity", "none");
  const waitingAction = held(action, "action", null);

  it("drops changes whose basis moved and keeps the other changes", () => {
    const pendingChanges = [waitingSeverity, waitingAction, held(decision, "decision", "suspected")];
    const record = { ...incident, severity: "SEV1", pendingChanges } as const;
    expect(livePending(record)).toEqual([waitingAction]);
  });

  it("drops all changes once the incident is resolved", () => {
    expect(livePending({ ...incident, status: "resolved", pendingChanges: [waitingSeverity, waitingAction] })).toEqual([]);
  });

  it("drops an action item when its text is on the record with different case and spacing", () => {
    const actionItems = [{ id: "existing", text: "  ADD checkout   alert ", done: true }];
    expect(livePending({ ...incident, actionItems, pendingChanges: [waitingAction, waitingSeverity] })).toEqual([waitingSeverity]);
  });

  it("drops only the non-Latin hold whose text is already on the record", () => {
    const actionItems = [{ id: "existing", text: "更新文档。", done: false }];
    expect(livePending({ ...incident, actionItems, pendingChanges: [updateDocs, addTests] })).toEqual([addTests]);
  });

  it("returns the same array when every change is live", () => {
    const pendingChanges = [waitingSeverity, waitingAction];
    expect(livePending({ ...incident, pendingChanges })).toBe(pendingChanges);
  });
});

describe("addPending", () => {
  it("replaces the earlier change with the same key and appends the replacement", () => {
    const earlier = held(status, "earlier", "investigating");
    const other = held(severity, "severity", "none");
    const replacement = held(resolve, "replacement", "investigating");
    const record = { ...incident, pendingChanges: [earlier, other] };
    expect(addPending(record, replacement).pendingChanges).toEqual([other, replacement]);
    expect(record.pendingChanges).toEqual([earlier, other]);
  });

  it("keeps a newer change for the same thing when an older one arrives late", () => {
    const newer = held({ tool: "set_severity", input: { severity: "SEV1" } }, "newer", "none", { at: "2026-12-05T10:06:00.000Z" });
    const record = { ...incident, pendingChanges: [newer] };
    expect(addPending(record, held(severity, "older", "none"))).toBe(record);
  });

  it("keeps the last MAX_PENDING changes in order", () => {
    const changes = Array.from({ length: MAX_PENDING + 2 }, (_, i) =>
      held({ tool: "add_action_item", input: { text: `Follow-up ${i}`, owner: null } }, `action-${i}`, null),
    );
    const record = changes.reduce(addPending, incident);
    expect(record.pendingChanges).toEqual(changes.slice(-MAX_PENDING));
  });

  it("keeps distinct non-Latin action items", () => {
    const record = addPending(addPending(incident, updateDocs), addTests);
    expect(record.pendingChanges).toEqual([updateDocs, addTests]);
  });
});

describe("withoutPending", () => {
  const waiting = held(severity, "severity", "none");
  const record = { ...incident, pendingChanges: [waiting, held(action, "action", null)] };

  it("returns the same incident for an unknown id", () => {
    expect(withoutPending(record, "unknown")).toBe(record);
  });

  it("removes just the matching id", () => {
    expect(withoutPending(record, "action").pendingChanges).toEqual([waiting]);
  });
});

describe("pendingInThread", () => {
  const thread = { source: "slack", threadTs: "1764770000.000001", author: "Sam" } as const;

  it("returns the live changes from the latest message by its time and author in that thread", () => {
    const earlier = held({ ...action, input: { text: "Check retries", owner: null } }, "earlier", null, {
      ...thread, at: "2026-12-05T10:04:00.000Z",
    });
    const otherAuthor = held(action, "other-author", null, { ...thread, author: "Priya" });
    const latest = held(status, "latest", "investigating", thread);
    const alsoLatest = held(decision, "also-latest", "suspected", thread);
    const stale = held(severity, "stale", "SEV1", { ...thread, at: "2026-12-05T10:06:00.000Z" });
    const otherThread = held({ ...action, input: { text: "Add a runbook", owner: null } }, "other-thread", null, {
      ...thread, threadTs: "1764770000.000002",
    });
    const record = {
      ...incident,
      suspectedChanges: [suspect],
      pendingChanges: [earlier, otherAuthor, latest, alsoLatest, stale, otherThread],
    };
    expect(pendingInThread(record, thread.threadTs)).toEqual([latest, alsoLatest]);
  });

  it("returns an empty list when the thread has no live changes", () => {
    const stale = held(severity, "stale", "SEV1", thread);
    const web = held(action, "web", null);
    expect(pendingInThread({ ...incident, pendingChanges: [stale, web] }, thread.threadTs)).toEqual([]);
  });

  it("finds the latest message at or before the command even when holds arrived out of order", () => {
    const earlier = held(action, "earlier", null, { ...thread, at: "2026-12-05T10:04:00.000Z" });
    const latest = held(status, "latest", "investigating", thread);
    const later = held(severity, "later", "none", { ...thread, at: "2026-12-05T10:06:00.000Z" });
    const record = { ...incident, pendingChanges: [latest, later, earlier] };

    expect(pendingInThread(record, thread.threadTs)).toEqual([later]);
    expect(pendingInThread(record, thread.threadTs, AT)).toEqual([latest]);
    expect(pendingInThread(record, thread.threadTs, incident.startedAt)).toEqual([]);
  });
});

describe("pendingSummary", () => {
  it.each<[PendingProposal, string]>([
    [severity, "Set the severity to SEV2"],
    [status, "Move the status to monitoring"],
    [action, 'Add the action item "Add  Checkout Alert" for Priya'],
    [{ ...action, input: { ...action.input, owner: null } }, 'Add the action item "Add  Checkout Alert"'],
    [decision, "Confirm PR #48 as a cause"],
    [{ ...decision, input: { ...decision.input, status: "ruled_out" } }, "Rule out PR #48"],
    [{ ...decision, input: { ...decision.input, status: "suspected" } }, "Put PR #48 back on the list"],
    [resolve, "Resolve the incident"],
  ])("renders %j as %s", (proposal, summary) => {
    expect(pendingSummary(proposal)).toBe(summary);
  });
});
