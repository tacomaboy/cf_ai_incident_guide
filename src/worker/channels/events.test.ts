import { describe, expect, it } from "vitest";
import { eventsBetween } from "./events";
import { mergeSuspects } from "../../shared/suspects";
import {
  blankIncident,
  type Incident,
  type SuspectedChange,
  type TimelineEntry,
} from "../../shared/incident";

const base = blankIncident("inc-1", new Date("2026-12-03T10:00:00Z"));

/** A copy of a record with some fields changed; typed so literal values are checked against Incident. */
function edit(record: Incident, changes: Partial<Incident>): Incident {
  return { ...record, ...changes };
}

function entry(at: string, kind: TimelineEntry["kind"], text: string): TimelineEntry {
  return { at, kind, text, source: "web" };
}

const suspect: SuspectedChange = {
  source: "github",
  where: "src/index.ts",
  kind: "pr",
  ref: "PR #123",
  title: "Fix bug",
  url: "https://github.com/org/repo/pull/123",
  at: "2026-12-03T10:05:00Z",
  score: 0.9,
  reason: "Timing",
  status: "suspected",
};

describe("eventsBetween", () => {
  it("returns no events when nothing changed", () => {
    expect(eventsBetween(base, base)).toEqual([]);
    expect(eventsBetween(base, structuredClone(base))).toEqual([]);
  });

  it("emits opened when the number goes from 0 to 1", () => {
    const next = edit(base, { number: 1, title: "API errors" });
    expect(eventsBetween(base, next)).toEqual([
      { type: "opened", number: 1, title: "API errors", severity: null },
    ]);
  });

  it("emits severity_changed from null to SEV2", () => {
    const next = edit(base, { severity: "SEV2" });
    expect(eventsBetween(base, next)).toEqual([{ type: "severity_changed", from: null, to: "SEV2" }]);
  });

  it("emits severity_changed from SEV2 to SEV1", () => {
    const prev = edit(base, { severity: "SEV2" });
    const next = edit(prev, { severity: "SEV1" });
    expect(eventsBetween(prev, next)).toEqual([{ type: "severity_changed", from: "SEV2", to: "SEV1" }]);
  });

  it("emits status_changed for investigating to identified", () => {
    const next = edit(base, { status: "identified" });
    expect(eventsBetween(base, next)).toEqual([
      { type: "status_changed", from: "investigating", to: "identified" },
    ]);
  });

  it("emits resolved instead of status_changed, using resolvedAt", () => {
    const next = edit(base, { status: "resolved", resolvedAt: "2026-12-03T11:00:00Z" });
    expect(eventsBetween(base, next)).toEqual([{ type: "resolved", at: "2026-12-03T11:00:00Z" }]);
  });

  it("falls back to the newest timeline entry when resolvedAt is missing", () => {
    const next = edit(base, {
      status: "resolved",
      timeline: [
        entry("2026-12-03T10:30:00Z", "detection", "Detected"),
        entry("2026-12-03T10:45:00Z", "action", "Mitigated"),
      ],
    });
    const resolved = eventsBetween(base, next).filter((e) => e.type === "resolved");
    expect(resolved).toEqual([{ type: "resolved", at: "2026-12-03T10:45:00Z" }]);
  });

  it("falls back to now when the timeline is empty and resolvedAt is missing", () => {
    const next = edit(base, { status: "resolved" });
    expect(eventsBetween(base, next)).toEqual([{ type: "resolved", at: expect.any(String) }]);
  });

  it("emits role_confirmed for each changed role", () => {
    const next = edit(base, { roles: { commander: "alice", comms: "bob" } });
    expect(eventsBetween(base, next)).toEqual([
      { type: "role_confirmed", role: "commander", person: "alice" },
      { type: "role_confirmed", role: "comms", person: "bob" },
    ]);
  });

  it("emits no role event when the role is unchanged", () => {
    const prev = edit(base, { roles: { commander: "alice" } });
    const next = edit(prev, { roles: { commander: "alice" } });
    expect(eventsBetween(prev, next)).toEqual([]);
  });

  it("emits timeline_entry for a new non-status entry", () => {
    const e = entry("2026-12-03T10:05:00Z", "detection", "Detected");
    const next = edit(base, { timeline: [e] });
    expect(eventsBetween(base, next)).toEqual([{ type: "timeline_entry", entry: e }]);
  });

  it("emits no timeline_entry for a status entry", () => {
    const next = edit(base, { timeline: [entry("2026-12-03T10:05:00Z", "status", "Status update")] });
    expect(eventsBetween(base, next)).toEqual([]);
  });

  it("finds a new timeline entry inserted in the middle", () => {
    const later = entry("2026-12-03T10:10:00Z", "detection", "Later");
    const earlier = entry("2026-12-03T10:05:00Z", "finding", "Earlier");
    const prev = edit(base, { timeline: [later] });
    const next = edit(prev, { timeline: [entry("2026-12-03T10:00:30Z", "detection", "First"), earlier, later] });
    expect(eventsBetween(prev, next)).toEqual([
      { type: "timeline_entry", entry: entry("2026-12-03T10:00:30Z", "detection", "First") },
      { type: "timeline_entry", entry: earlier },
    ]);
  });

  it("emits action_item_added for a new id only", () => {
    const item = { id: "1", text: "Fix it", done: false };
    const next = edit(base, { actionItems: [item] });
    expect(eventsBetween(base, next)).toEqual([{ type: "action_item_added", item }]);

    const prev = edit(base, { actionItems: [item] });
    const toggled = edit(prev, { actionItems: [{ ...item, done: true }] });
    expect(eventsBetween(prev, toggled)).toEqual([]);
  });

  it("emits suspect_found for a new url and suspect_updated for a status change", () => {
    const found = edit(base, { suspectedChanges: [suspect] });
    expect(eventsBetween(base, found)).toEqual([{ type: "suspect_found", change: suspect }]);

    const updated = { ...suspect, status: "confirmed" as const };
    const next = edit(found, { suspectedChanges: [updated] });
    expect(eventsBetween(found, next)).toEqual([{ type: "suspect_updated", change: updated }]);
  });

  it("announces no new suspect when a deployment entry takes on the url of the PR it shipped", () => {
    const deployUrl = "https://dash.cloudflare.com/acct/workers/deployments#d42";
    const deployment: SuspectedChange = { ...suspect, source: "cloudflare", kind: "deploy", ref: "deploy 7f3a9c1", url: deployUrl, status: "confirmed" };
    const prev = edit(base, { suspectedChanges: [deployment] });
    const folded: SuspectedChange = { ...suspect, kind: "deploy", aliases: [deployUrl] };
    const next = edit(prev, { suspectedChanges: mergeSuspects(prev.suspectedChanges, [folded], { complete: true }).list });
    expect(next.suspectedChanges).toMatchObject([{ url: suspect.url, status: "confirmed", aliases: [deployUrl] }]);
    expect(eventsBetween(prev, next)).toEqual([]);
  });

  it("emits no suspect event when the suspect is unchanged", () => {
    const prev = edit(base, { suspectedChanges: [suspect] });
    expect(eventsBetween(prev, structuredClone(prev))).toEqual([]);
  });

  it("announces each change once across rescans, and never re-announces a score, reason or outdated change", () => {
    const other: SuspectedChange = { ...suspect, ref: "commit 3f9a2c1", url: "https://github.com/org/repo/commit/3f9a2c1", score: 0.5 };
    const scans: [SuspectedChange[], boolean][] = [
      [[suspect], true],
      [[{ ...suspect, score: 0.4, reason: "" }, other], true],
      [[{ ...other, score: 0.2, reason: "Changed again" }], true],
    ];
    let record = base;
    const events: ReturnType<typeof eventsBetween> = [];
    for (const [found, complete] of scans) {
      const next = edit(record, { suspectedChanges: mergeSuspects(record.suspectedChanges, found, { complete }).list });
      events.push(...eventsBetween(record, next));
      record = next;
    }
    expect(events.map((event) => [event.type, "change" in event ? event.change.url : ""])).toEqual([
      ["suspect_found", suspect.url],
      ["suspect_found", other.url],
    ]);
    expect(record.suspectedChanges.map((change) => [change.url, change.outdated ?? false, change.reason])).toEqual([
      [suspect.url, true, "Timing"],
      [other.url, false, "Timing"],
    ]);
  });

  it("emits reminder status_update_due when it is set", () => {
    const next = edit(base, { alerts: { statusUpdateDueSince: "2026-12-03T10:30:00Z" } });
    expect(eventsBetween(base, next)).toEqual([
      { type: "reminder", kind: "status_update_due", since: "2026-12-03T10:30:00Z" },
    ]);
  });

  it("emits reminder no_commander when it is set", () => {
    const next = edit(base, { alerts: { noCommanderSince: "2026-12-03T10:30:00Z" } });
    expect(eventsBetween(base, next)).toEqual([
      { type: "reminder", kind: "no_commander", since: "2026-12-03T10:30:00Z" },
    ]);
  });

  it("emits links_changed when a link is set", () => {
    const next = edit(base, { links: { slackChannelId: "C123" } });
    expect(eventsBetween(base, next)).toEqual([{ type: "links_changed", links: { slackChannelId: "C123" } }]);
  });

  it("emits no links event when the links are cleared", () => {
    const prev = edit(base, { links: { slackChannelId: "C123" } });
    const next = edit(prev, { links: {} });
    expect(eventsBetween(prev, next)).toEqual([]);
  });

  it("emits postmortem_ready when the markdown is set", () => {
    const next = edit(base, { postmortem: { ...base.postmortem, markdown: "# Postmortem" } });
    expect(eventsBetween(base, next)).toEqual([{ type: "postmortem_ready", markdown: "# Postmortem" }]);
  });

  it("ignores job progress, similar incidents, proposed and declined roles, and plain fields", () => {
    const next = edit(base, {
      opening: {
        status: "running",
        steps: [{ name: "record", label: "Register the incident", status: "done" }],
      },
      postmortem: {
        status: "running",
        steps: [{ name: "snapshot", label: "Freeze the record", status: "running" }],
      },
      similarIncidents: [{ id: "inc-2", number: 2, title: "Similar", openActionItems: [] }],
      proposedRoles: { commander: { person: "alice", at: "2026-12-03T10:01:00Z" } },
      declinedRoles: { comms: ["bob"] },
      nextUpdateDue: "2026-12-03T10:30:00Z",
      title: "Changed title",
      service: "api",
      impact: "Users affected",
    });
    expect(eventsBetween(base, next)).toEqual([]);
  });

  it("emits several changes in the documented order", () => {
    const next = edit(base, {
      number: 1,
      title: "API errors",
      severity: "SEV2",
      status: "resolved",
      resolvedAt: "2026-12-03T10:30:00Z",
      roles: { commander: "alice" },
      timeline: [entry("2026-12-03T10:05:00Z", "detection", "Detected")],
      actionItems: [{ id: "1", text: "Fix it", done: false }],
      suspectedChanges: [suspect],
      alerts: { statusUpdateDueSince: "2026-12-03T10:30:00Z" },
      links: { slackChannelId: "C123" },
      postmortem: { ...base.postmortem, markdown: "# Postmortem" },
    });
    const types = eventsBetween(base, next).map((e) => e.type);
    expect(types).toEqual([
      "opened",
      "severity_changed",
      "resolved",
      "role_confirmed",
      "timeline_entry",
      "action_item_added",
      "suspect_found",
      "reminder",
      "links_changed",
      "postmortem_ready",
    ]);
  });

  it("does not mutate its inputs", () => {
    const prev = edit(base, { status: "investigating" });
    const next = edit(prev, { status: "identified", timeline: [entry("2026-12-03T10:05:00Z", "finding", "Cause")] });
    const beforePrev = structuredClone(prev);
    const beforeNext = structuredClone(next);
    eventsBetween(prev, next);
    expect(prev).toEqual(beforePrev);
    expect(next).toEqual(beforeNext);
  });
});
