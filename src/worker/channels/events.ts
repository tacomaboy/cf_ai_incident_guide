import type { Incident, Signal } from "../../shared/incident";
import type { IncidentEvent } from "./types";
import { ROLES } from "../../shared/incident";
import { suspectUrls } from "../../shared/suspects";

export function eventsBetween(previous: Incident, next: Incident): IncidentEvent[] {
  const events: IncidentEvent[] = [];

  // 1. opened
  if (previous.number === 0 && next.number > 0) {
    events.push({
      type: "opened",
      number: next.number,
      title: next.title,
      severity: next.severity,
    });
  }

  // 2. severity_changed
  if (next.severity !== null && next.severity !== previous.severity) {
    events.push({
      type: "severity_changed",
      from: previous.severity,
      to: next.severity,
    });
  }

  // 3. status_changed / resolved
  if (next.status !== previous.status) {
    if (next.status === "resolved") {
      const at =
        next.resolvedAt ??
        (next.timeline.length > 0
          ? next.timeline.reduce((max, e) => (e.at > max ? e.at : max), next.timeline[0].at)
          : new Date().toISOString());
      events.push({ type: "resolved", at });
    } else {
      events.push({
        type: "status_changed",
        from: previous.status,
        to: next.status,
      });
    }
  }

  // 4. roles
  for (const role of ROLES) {
    const prevPerson = previous.roles[role];
    const nextPerson = next.roles[role];
    if (nextPerson !== undefined && nextPerson !== prevPerson) {
      events.push({ type: "role_confirmed", role, person: nextPerson });
    }
  }

  const previousAssignee = previous.jiraAssignee;
  const assignee = next.jiraAssignee;
  if (
    assignee !== undefined &&
    (previousAssignee === undefined || previousAssignee?.accountId !== assignee?.accountId || previousAssignee?.name !== assignee?.name)
  ) {
    events.push({ type: "jira_assignee_changed", assignee: assignee?.name ?? null });
  }

  // 5. timeline_entry
  const prevKeys = new Set(previous.timeline.filter((entry) => entry.kind !== "status").map(timelineKey));
  for (const entry of next.timeline) {
    if (entry.kind === "status") continue;
    if (!prevKeys.has(timelineKey(entry))) {
      events.push({ type: entry.kind === "comment" && entry.source === "jira" ? "jira_comment" : "timeline_entry", entry });
    }
  }

  // 6. action_item_added
  const prevActionIds = new Set(previous.actionItems.map((i) => i.id));
  for (const item of next.actionItems) {
    if (!prevActionIds.has(item.id)) {
      events.push({ type: "action_item_added", item });
    }
  }

  // 7. suspected changes, matched by url or by another url they go by: a deployment entry that
  // took on its PR's url (mergeSuspects) is the same change, not a new one.
  const prevSuspects = new Map(previous.suspectedChanges.flatMap((c) => suspectUrls(c).map((url) => [url, c] as const)));
  for (const change of next.suspectedChanges) {
    const prev = suspectUrls(change).map((url) => prevSuspects.get(url)).find(Boolean);
    if (!prev) {
      events.push({ type: "suspect_found", change });
    } else if (change.status !== prev.status) {
      events.push({ type: "suspect_updated", change });
    }
  }

  const knownSignals = new Set(previous.signals.map(signalKey));
  for (const signal of next.signals) {
    const key = signalKey(signal);
    if (knownSignals.has(key)) continue;
    knownSignals.add(key);
    events.push({ type: "signal_found", signal });
  }

  // 8. reminders
  if (
    next.alerts.statusUpdateDueSince !== undefined &&
    next.alerts.statusUpdateDueSince !== previous.alerts.statusUpdateDueSince
  ) {
    events.push({
      type: "reminder",
      kind: "status_update_due",
      since: next.alerts.statusUpdateDueSince,
    });
  }
  if (
    next.alerts.noCommanderSince !== undefined &&
    next.alerts.noCommanderSince !== previous.alerts.noCommanderSince
  ) {
    events.push({
      type: "reminder",
      kind: "no_commander",
      since: next.alerts.noCommanderSince,
    });
  }

  // 9. links_changed
  const prevLinksStr = JSON.stringify(previous.links);
  const nextLinksStr = JSON.stringify(next.links);
  if (prevLinksStr !== nextLinksStr && Object.values(next.links).some((v) => v)) {
    events.push({ type: "links_changed", links: next.links });
  }

  // 10. postmortem_ready
  if (
    next.postmortem.markdown !== undefined &&
    next.postmortem.markdown !== previous.postmortem.markdown
  ) {
    events.push({ type: "postmortem_ready", markdown: next.postmortem.markdown });
  }

  return events;
}

function timelineKey(entry: Incident["timeline"][number]): string {
  return JSON.stringify([entry.at, entry.kind, entry.source, entry.author, entry.text]);
}

function signalKey(signal: Signal): string {
  return JSON.stringify([signal.kind, signal.at, signal.worker]);
}
