import { describe, expect, it } from "vitest";
import { blankIncident, type Incident, type SuspectedChange } from "./incident";
import { simulatedSlackTs } from "./slack-time";
import {
  addPending,
  heldEffectiveAt,
  keepNewerHolds,
  livePending,
  MAX_PENDING,
  pendingBasis,
  pendingInThread,
  pendingKey,
  pendingSummary,
  pruneHeldAnnouncements,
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
const deployUrl = "https://dash.cloudflare.com/workers/deployments/checkout";
const deployDecision = { ...decision, input: { ...decision.input, url: deployUrl } };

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

  it("finds a suspect by the hold's URL after it becomes an alias", () => {
    const current = { ...incident, suspectedChanges: [{ ...suspect, aliases: [deployUrl] }] };
    expect(pendingBasis(current, deployDecision)).toBe("suspected");
    const hold = held(deployDecision, "deployment", "suspected");
    expect(livePending({ ...current, pendingChanges: [hold] })).toEqual([hold]);
  });
});

type HeldFields = Omit<PendingChange, "tool" | "input">;

function held(proposal: PendingProposal, id: string, basis: string | null, fields: Partial<HeldFields> = {}): PendingChange {
  return { ...proposal, id, basis, at: AT, source: "web", summary: pendingSummary(proposal), ...fields };
}

describe("heldEffectiveAt", () => {
  const stated = "2026-12-05T10:02:00.000Z";

  it("uses the stated time for status and resolution", () => {
    expect(heldEffectiveAt(held({ ...status, input: { ...status.input, at: stated } }, "status", "investigating"))).toBe(stated);
    expect(heldEffectiveAt(held({ ...resolve, input: { at: stated } }, "resolve", "investigating"))).toBe(stated);
  });

  it("uses the message time for changes without a stated time", () => {
    for (const proposal of [severity, status, action, decision, resolve]) {
      expect(heldEffectiveAt(held(proposal, "waiting", null))).toBe(AT);
    }
  });
});

describe("keepNewerHolds", () => {
  const earlier = "2026-12-05T10:03:00.000Z";
  const waiting = held(severity, "severity", "SEV1");
  const before: Incident = { ...incident, severity: "SEV1", pendingChanges: [waiting] };

  it("rebases a live newer hold onto a late value", () => {
    const next: Incident = { ...before, severity: "SEV3" };
    expect(keepNewerHolds(before, next, earlier)).toEqual({ ...next, pendingChanges: [{ ...waiting, basis: "SEV3" }] });
  });

  it.each<[PendingProposal, Partial<Incident>, string]>([
    [severity, { severity: "SEV2" }, "none"],
    [status, { status: "monitoring" }, "investigating"],
    [resolve, { status: "resolved" }, "investigating"],
    [decision, { suspectedChanges: [{ ...suspect, status: "confirmed" }] }, "suspected"],
    [decision, { suspectedChanges: [] }, "suspected"],
  ])("drops %j when the late write satisfies it or removes its target", (proposal, update, basis) => {
    const before = { ...incident, suspectedChanges: [suspect], pendingChanges: [held(proposal, "waiting", basis)] };
    const next = { ...before, ...update };
    expect(keepNewerHolds(before, next, earlier)).toEqual({ ...next, pendingChanges: [] });
  });

  it.each([AT, "2026-12-05T10:06:00.000Z", "invalid"])("leaves the basis alone when the write at %s is not older", (at) => {
    const next: Incident = { ...before, severity: "SEV3" };
    expect(keepNewerHolds(before, next, at)).toBe(next);
  });

  it("compares the stated time, even if the held message was sent later", () => {
    const proposal = { ...status, input: { ...status.input, at: incident.startedAt } };
    const before = { ...incident, pendingChanges: [held(proposal, "status", "investigating")] };
    const next: Incident = { ...before, status: "identified" };
    expect(keepNewerHolds(before, next, earlier)).toBe(next);
  });

  it("does not rebase a hold that was already stale", () => {
    const stale = { ...before, severity: "SEV3" } as const;
    const next: Incident = { ...stale, severity: "SEV2" };
    expect(keepNewerHolds(stale, next, earlier)).toBe(next);
  });

  it("returns the same incident when the bases are unchanged", () => {
    const next = { ...before, status: "identified" as const, pendingChanges: [waiting, held(action, "action", null)] };
    expect(keepNewerHolds(before, next, earlier)).toBe(next);
  });

  it("rebases a suspect hold whose deployment URL is now a PR alias", () => {
    const hold = held(deployDecision, "deployment", "suspected");
    const before = { ...incident, suspectedChanges: [{ ...suspect, url: deployUrl }], pendingChanges: [hold] };
    const next: Incident = { ...before, suspectedChanges: [{ ...suspect, aliases: [deployUrl], status: "ruled_out" }] };
    expect(keepNewerHolds(before, next, earlier)).toEqual({ ...next, pendingChanges: [{ ...hold, basis: "ruled_out" }] });
  });
});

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

  it("replaces a deployment hold with a newer hold for the PR it folded into", () => {
    const deployment = held(deployDecision, "deployment", "suspected");
    const record = { ...incident, suspectedChanges: [{ ...suspect, aliases: [deployUrl] }], pendingChanges: [deployment] };
    const proposal = { ...decision, input: { ...decision.input, status: "ruled_out" } } as const;
    const replacement = held(proposal, "pr", "suspected", { at: "2026-12-05T10:06:00.000Z" });

    expect(addPending(record, replacement).pendingChanges).toEqual([replacement]);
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

const thread = { source: "slack", threadTs: "1764770000.000001", author: "Sam" } as const;
type HeldAnnouncement = Incident["heldAnnouncements"][number];

function announcement(rowId: number, ...holdIds: string[]): HeldAnnouncement {
  return { threadTs: thread.threadTs, holdIds, rowId, postedTs: simulatedSlackTs(Date.parse(AT)) };
}

describe("pendingInThread", () => {
  it("returns the exact live holds from the latest announcement without falling back", () => {
    const earlier = held({ ...action, input: { text: "Check retries", owner: null } }, "earlier", null, {
      ...thread, at: "2026-12-05T10:04:00.000Z",
    });
    const latest = held(status, "latest", "investigating", thread);
    const alsoLatest = held(decision, "also-latest", "suspected", thread);
    const stale = held(severity, "stale", "SEV1", { ...thread, at: "2026-12-05T10:06:00.000Z" });
    const otherThread = held({ ...action, input: { text: "Add a runbook", owner: null } }, "other-thread", null, {
      ...thread, threadTs: "1764770000.000002",
    });
    const record = {
      ...incident,
      suspectedChanges: [suspect],
      pendingChanges: [earlier, latest, alsoLatest, stale, otherThread],
      heldAnnouncements: [
        announcement(1, earlier.id),
        announcement(2, latest.id, alsoLatest.id),
        { ...announcement(3, otherThread.id), threadTs: otherThread.threadTs! },
      ],
    };
    expect(pendingInThread(record, thread.threadTs, AT)).toEqual([latest, alsoLatest]);
    expect(pendingInThread({
      ...record,
      heldAnnouncements: [...record.heldAnnouncements, announcement(4, stale.id)],
    }, thread.threadTs, AT)).toEqual([]);
  });

  it("returns an empty list when the thread has no live changes", () => {
    const stale = held(severity, "stale", "SEV1", thread);
    const web = held(action, "web", null);
    expect(pendingInThread({
      ...incident, pendingChanges: [stale, web], heldAnnouncements: [announcement(1, stale.id)],
    }, thread.threadTs, AT)).toEqual([]);
  });

  it("picks the latest delivered announcement even when it announces an older message", () => {
    const earlier = held(action, "earlier", null, { ...thread, at: "2026-12-05T10:04:00.000Z" });
    const latest = held(status, "latest", "investigating", thread);
    const later = held(severity, "later", "none", { ...thread, at: "2026-12-05T10:05:30.000Z" });
    const cutoff = "2026-12-05T10:06:00.000Z";
    const record = {
      ...incident,
      pendingChanges: [latest, later, earlier],
      heldAnnouncements: [
        { ...announcement(1, latest.id), postedTs: simulatedSlackTs(Date.parse(cutoff)) },
        { ...announcement(2, later.id), postedTs: simulatedSlackTs(Date.parse("2026-12-05T10:07:00.000Z")) },
        { ...announcement(3, earlier.id), postedTs: simulatedSlackTs(Date.parse("2026-12-05T10:08:00.000Z")) },
      ],
    };

    expect(pendingInThread(record, thread.threadTs, "2026-12-05T10:08:00.000Z")).toEqual([earlier]);
    expect(pendingInThread(record, thread.threadTs, cutoff)).toEqual([latest]);
    expect(pendingInThread(record, thread.threadTs, later.at)).toEqual([]);
  });

  it("includes an announcement at the command timestamp and excludes one a microsecond later", () => {
    const first = held(action, "first", null, thread);
    const second = held(status, "second", "investigating", thread);
    const record = {
      ...incident,
      pendingChanges: [first, second],
      heldAnnouncements: [
        { ...announcement(1, first.id), postedTs: "1764770000.000100" },
        { ...announcement(2, second.id), postedTs: "1764770000.000101" },
      ],
    };
    expect(pendingInThread(record, thread.threadTs, "1764770000.000099")).toEqual([]);
    expect(pendingInThread(record, thread.threadTs, "1764770000.000100")).toEqual([first]);
    expect(pendingInThread(record, thread.threadTs, "1764770000.000101")).toEqual([second]);
  });

  it("ignores an announcement still waiting to be delivered", () => {
    const waiting = held(status, "waiting", "investigating", thread);
    const queued = held(severity, "queued", "none", thread);
    const pendingChanges = [waiting, queued];
    const undelivered = { threadTs: thread.threadTs, rowId: 2, holdIds: [queued.id] };
    expect(pendingInThread({ ...incident, pendingChanges, heldAnnouncements: [undelivered] }, thread.threadTs, AT)).toEqual([]);
    expect(pendingInThread({
      ...incident, pendingChanges, heldAnnouncements: [announcement(1, waiting.id), undelivered],
    }, thread.threadTs, AT)).toEqual([waiting]);
  });

  it("excludes unannounced holds from the same author, thread and millisecond", () => {
    const announced = held(action, "announced", null, thread);
    const unannounced = held(severity, "unannounced", "none", thread);
    const record = {
      ...incident,
      pendingChanges: [announced, unannounced],
      heldAnnouncements: [announcement(1, announced.id)],
    };
    expect(pendingInThread(record, thread.threadTs, AT)).toEqual([announced]);
  });

  it("returns no holds when none were announced in the thread", () => {
    const waiting = held(status, "waiting", "investigating", thread);
    const elsewhere = { ...announcement(1, waiting.id), threadTs: "another-thread" };
    expect(pendingInThread({ ...incident, pendingChanges: [waiting], heldAnnouncements: [elsewhere] }, thread.threadTs, AT)).toEqual([]);
  });
});

describe("pruneHeldAnnouncements", () => {
  const waiting = held(action, "waiting", null, thread);
  const keep = announcement(2, waiting.id);

  it("keeps a quiet thread's live action-item announcement while other threads churn", () => {
    let record: Incident = { ...incident, pendingChanges: [waiting], heldAnnouncements: [keep] };
    for (let rowId = 3; rowId < 60; rowId++) {
      const nextThread = { ...thread, threadTs: `other-${rowId}` };
      const next = held(severity, `hold-${rowId}`, "none", nextThread);
      const nextAnnouncement = { ...announcement(rowId, next.id), threadTs: nextThread.threadTs };
      record = pruneHeldAnnouncements({
        ...record, pendingChanges: [waiting, next], heldAnnouncements: [...record.heldAnnouncements, nextAnnouncement],
      });
      record = pruneHeldAnnouncements(withoutPending(record, next.id));
    }
    expect(record.heldAnnouncements).toEqual([keep]);
    expect(pendingInThread(record, thread.threadTs, AT)).toEqual([waiting]);
  });

  it("keeps later announcements that block falling back to an older live hold", () => {
    const before = announcement(1, "already-gone");
    const later = announcement(3, "settled");
    const record = pruneHeldAnnouncements({
      ...incident,
      pendingChanges: [waiting],
      heldAnnouncements: [before, keep, later],
    });
    expect(record.heldAnnouncements).toEqual([keep, later]);
    expect(pendingInThread(record, thread.threadTs, AT)).toEqual([]);
  });

  it("keeps at most the last 20 of the remaining announcements in a thread", () => {
    const heldAnnouncements = [keep, ...Array.from({ length: 51 }, (_, i) => announcement(i + 3, "settled"))];
    const record = { ...incident, pendingChanges: [waiting], heldAnnouncements };
    expect(pruneHeldAnnouncements(record).heldAnnouncements).toEqual(heldAnnouncements.slice(-20));
  });

  it("caps a busy thread without evicting a quiet thread's live announcement", () => {
    const busy = held(severity, "busy", "none", { ...thread, threadTs: "busy-thread" });
    const history = Array.from({ length: 52 }, (_, i) => ({
      ...announcement(i + 3, i === 0 ? busy.id : "settled"), threadTs: busy.threadTs!,
    }));
    const dropped = { ...announcement(55, "gone"), threadTs: "inactive-thread" };
    const record = pruneHeldAnnouncements({
      ...incident,
      pendingChanges: [waiting, busy],
      heldAnnouncements: [keep, ...history, dropped],
    });

    expect(record.heldAnnouncements).toEqual([keep, ...history.slice(-20)]);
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
