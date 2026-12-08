import type { Incident, Severity, Source, SuspectStatus } from "./incident";
import { slackMicroseconds } from "./slack-time";
import { suspectIndex } from "./suspects";

/**
 * Changes waiting for a person to confirm them (#57). When the wording rules don't find a change
 * in the person's message, a judge model rates how sure it is that the message states it. From 50
 * to 90 the change isn't applied: it waits here until someone presses Confirm in the web app, or
 * replies `@Incident Guide confirm` in its Slack thread, and then exactly this change is applied,
 * once. Roles don't wait here: a proposed role already waits for the person it names (#37).
 */

/** The tools whose changes can wait for confirmation. */
export const PENDING_TOOLS = ["set_severity", "set_status", "add_action_item", "mark_suspect", "resolve_incident"] as const;
export type PendingTool = (typeof PENDING_TOOLS)[number];

/** Each tool's arguments, exactly as they will be applied. */
export type PendingInput = {
  set_severity: { severity: Severity };
  /** `at` is the validated ISO time, or null for the time the person said it. */
  set_status: { status: "identified" | "monitoring"; at: string | null };
  add_action_item: { text: string; owner: string | null };
  /** `change` is the suspect's ref; `url` identifies it. */
  mark_suspect: { change: string; url: string; status: SuspectStatus };
  resolve_incident: { at: string | null };
};

/** A tool and its arguments, kept together so each tool has its own input. */
export type PendingProposal = { [T in PendingTool]: { tool: T; input: PendingInput[T] } }[PendingTool];

export type PendingChange = {
  [T in PendingTool]: {
    id: string;
    tool: T;
    input: PendingInput[T];
    /** What confirming does, for people: "Move the status to monitoring". */
    summary: string;
    /** When the person said it, used if they didn't state when the change takes effect. */
    at: string;
    /** Where it was said, and by whom. */
    source: Source;
    author?: string;
    /** The Slack thread it was said in, where `@Incident Guide confirm` applies it. */
    threadTs?: string;
    /**
     * What it changes, as it was when proposed (pendingBasis). A late older write can update this
     * basis. A newer write that moves it makes the hold stale.
     */
    basis: string | null;
  };
}[PendingTool];

/** At most this many wait at once; a new one past it drops the oldest. */
export const MAX_PENDING = 10;

/** What a pending change changes: a newer proposal for the same thing replaces it. */
export function pendingKey(change: PendingProposal, incident?: Incident): string {
  switch (change.tool) {
    case "set_severity":
      return "severity";
    case "set_status":
    case "resolve_incident":
      return "status";
    case "mark_suspect": {
      const changes = incident?.suspectedChanges ?? [];
      const index = suspectIndex(changes, change.input.url);
      return `suspect:${changes[index]?.url ?? change.input.url}`;
    }
    case "add_action_item":
      return `action:${sameTextKey(change.input.text)}`;
  }
}

/** The current value of what a change would change, so a proposal can tell when it is out of date. */
export function pendingBasis(incident: Pick<Incident, "severity" | "status" | "suspectedChanges">, change: PendingProposal): string | null {
  switch (change.tool) {
    case "set_severity":
      return incident.severity ?? "none";
    case "set_status":
    case "resolve_incident":
      return incident.status;
    case "mark_suspect": {
      const index = suspectIndex(incident.suspectedChanges, change.input.url);
      return incident.suspectedChanges[index]?.status ?? "gone";
    }
    case "add_action_item":
      return null;
  }
}

/** When the held change would take effect. */
export function heldEffectiveAt(change: PendingChange): string {
  return change.tool === "set_status" || change.tool === "resolve_incident" ? change.input.at ?? change.at : change.at;
}

/** A late write can move the basis of a newer hold without making the hold stale. */
export function keepNewerHolds(before: Incident, next: Incident, at: string): Incident {
  if (before.status === "resolved") return next;
  let changed = false;
  const pendingChanges = (next.pendingChanges ?? []).flatMap((hold) => {
    if (hold.tool === "add_action_item" || !newerThan(heldEffectiveAt(hold), at) || pendingBasis(before, hold) !== hold.basis) return [hold];
    const basis = pendingBasis(next, hold);
    if (basis === hold.basis) return [hold];
    const proposed = hold.tool === "set_severity" ? hold.input.severity : hold.tool === "resolve_incident" ? "resolved" : hold.input.status;
    changed = true;
    return basis === "gone" || basis === proposed ? [] : [{ ...hold, basis }];
  });
  return changed ? { ...next, pendingChanges } : next;
}

/**
 * The proposals still worth confirming: none once the incident is resolved, and none whose target
 * changed since (a newer severity or status, a decision on the change, the same action item added).
 */
export function livePending(incident: Pick<Incident, "pendingChanges" | "status" | "severity" | "suspectedChanges" | "actionItems">): PendingChange[] {
  const pending = incident.pendingChanges ?? [];
  if (incident.status === "resolved") return pending.length === 0 ? pending : [];
  const live = pending.filter((change) => {
    if (change.tool === "add_action_item") {
      const key = sameTextKey(change.input.text);
      return !incident.actionItems.some((item) => sameTextKey(item.text) === key);
    }
    return pendingBasis(incident, change) === change.basis;
  });
  return live.length === pending.length ? pending : live;
}

/**
 * Adds a proposal, replacing one for the same thing and keeping at most MAX_PENDING. A message read
 * late (a delayed Slack batch) doesn't replace a proposal from a newer message: the record stays as it was.
 */
export function addPending(incident: Incident, change: PendingChange): Incident {
  const key = pendingKey(change, incident);
  const pending = incident.pendingChanges ?? [];
  if (pending.some((waiting) => pendingKey(waiting, incident) === key && newerThan(waiting.at, change.at))) return incident;
  const others = pending.filter((waiting) => pendingKey(waiting, incident) !== key);
  return { ...incident, pendingChanges: [...others, change].slice(-MAX_PENDING) };
}

function newerThan(at: string, than: string): boolean {
  return Date.parse(at) > Date.parse(than);
}

export function withoutPending(incident: Incident, id: string): Incident {
  const pending = incident.pendingChanges ?? [];
  return pending.some((change) => change.id === id)
    ? { ...incident, pendingChanges: pending.filter((change) => change.id !== id) }
    : incident;
}

/**
 * What `@Incident Guide confirm` (or `dismiss`) settles: the live holds from the last
 * announcement posted in the thread by the time the command was sent.
 */
export function pendingInThread(incident: Incident, threadTs: string, before: string): PendingChange[] {
  const cutoff = slackMicroseconds(before);
  if (cutoff === undefined) return [];
  let latest: Incident["heldAnnouncements"][number] | undefined;
  let latestTime = 0n;
  for (const announcement of incident.heldAnnouncements ?? []) {
    if (announcement.threadTs !== threadTs || !announcement.postedTs) continue;
    const posted = slackMicroseconds(announcement.postedTs);
    if (posted === undefined || posted > cutoff) continue;
    if (!latest || posted > latestTime || (posted === latestTime && announcement.rowId > latest.rowId)) {
      latest = announcement;
      latestTime = posted;
    }
  }
  const holdIds = latest?.holdIds;
  return holdIds ? livePending(incident).filter((change) => holdIds.includes(change.id)) : [];
}

const MAX_ANNOUNCEMENTS_PER_THREAD = 20;

/** Keep up to 20 announcements per thread from its oldest still-pending hold onward. */
export function pruneHeldAnnouncements(incident: Incident): Incident {
  const announcements = incident.heldAnnouncements ?? [];
  if (!announcements.length) return incident;
  const pendingIds = new Set((incident.pendingChanges ?? []).map(({ id }) => id));
  const retainedThreads = new Set<string>();
  const retained = announcements.filter(({ threadTs, holdIds }) => {
    if (retainedThreads.has(threadTs)) return true;
    if (!holdIds.some((id) => pendingIds.has(id))) return false;
    retainedThreads.add(threadTs);
    return true;
  });
  const threadCounts = new Map<string, number>();
  const heldAnnouncements = retained.reverse().filter(({ threadTs }) => {
    const count = threadCounts.get(threadTs) ?? 0;
    if (count >= MAX_ANNOUNCEMENTS_PER_THREAD) return false;
    threadCounts.set(threadTs, count + 1);
    return true;
  }).reverse();
  return heldAnnouncements.length === announcements.length ? incident : { ...incident, heldAnnouncements };
}

/** What a change does, in words, for the button and the Slack prompt. */
export function pendingSummary(change: PendingProposal): string {
  switch (change.tool) {
    case "set_severity":
      return `Set the severity to ${change.input.severity}`;
    case "set_status":
      return `Move the status to ${change.input.status}`;
    case "resolve_incident":
      return "Resolve the incident";
    case "add_action_item":
      return `Add the action item "${change.input.text}"${change.input.owner ? ` for ${change.input.owner}` : ""}`;
    case "mark_suspect":
      return {
        confirmed: `Confirm ${change.input.change} as a cause`,
        ruled_out: `Rule out ${change.input.change}`,
        suspected: `Put ${change.input.change} back on the list`,
      }[change.input.status];
  }
}

function sameTextKey(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
