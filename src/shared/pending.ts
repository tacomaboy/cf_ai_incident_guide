import type { Incident, Severity, Source, SuspectStatus } from "./incident";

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
    /** When the person said it: the change is applied as of this time. */
    at: string;
    /** Where it was said, and by whom. */
    source: Source;
    author?: string;
    /** The Slack thread it was said in, where `@Incident Guide confirm` applies it. */
    threadTs?: string;
    /**
     * What it changes, as it was when proposed (pendingBasis). Once that moves (a newer change, from
     * any channel), the proposal is out of date and is dropped.
     */
    basis: string | null;
  };
}[PendingTool];

/** At most this many wait at once; a new one past it drops the oldest. */
export const MAX_PENDING = 10;

/** What a pending change changes: a newer proposal for the same thing replaces it. */
export function pendingKey(change: PendingProposal): string {
  switch (change.tool) {
    case "set_severity":
      return "severity";
    case "set_status":
    case "resolve_incident":
      return "status";
    case "mark_suspect":
      return `suspect:${change.input.url}`;
    case "add_action_item":
      return `action:${sameTextKey(change.input.text)}`;
  }
}

/** The current value of what a change would change, so a proposal can tell when it is out of date. */
export function pendingBasis(incident: Incident, change: PendingProposal): string | null {
  switch (change.tool) {
    case "set_severity":
      return incident.severity ?? "none";
    case "set_status":
    case "resolve_incident":
      return incident.status;
    case "mark_suspect":
      return incident.suspectedChanges.find((suspect) => suspect.url === change.input.url)?.status ?? "gone";
    case "add_action_item":
      return null;
  }
}

/**
 * The proposals still worth confirming: none once the incident is resolved, and none whose target
 * changed since (a newer severity or status, a decision on the change, the same action item added).
 */
export function livePending(incident: Incident): PendingChange[] {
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
  const key = pendingKey(change);
  const pending = incident.pendingChanges ?? [];
  if (pending.some((waiting) => pendingKey(waiting) === key && newerThan(waiting.at, change.at))) return incident;
  const others = pending.filter((waiting) => pendingKey(waiting) !== key);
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
 * What `@Incident Guide confirm` (or `dismiss`) in a Slack thread settles: the changes still
 * waiting from the latest message there that had any held.
 */
export function pendingInThread(incident: Incident, threadTs: string, before?: string): PendingChange[] {
  const inThread = livePending(incident)
    .filter((change) => change.threadTs === threadTs && (before === undefined || change.at <= before))
    .sort((a, b) => a.at.localeCompare(b.at));
  const latest = inThread.at(-1);
  if (!latest) return [];
  return inThread.filter((change) => change.at === latest.at && change.author === latest.author);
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
