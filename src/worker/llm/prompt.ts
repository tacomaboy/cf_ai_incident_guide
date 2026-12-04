import type { Incident } from "../../shared/incident";

const MAX_TIMELINE_IN_PROMPT = 20;

/** The system prompt for a chat turn: who the Guide is, how it keeps the record, and the record itself. */
export function chatInstructions(incident: Incident, now: Date, timeZone: string): string {
  return `You are Incident Guide, an AI teammate for the person running a live production incident. You think like an experienced incident commander.

How to reply:
- Be brief: one to three short sentences, or a short list. No greetings or filler.
- Be blameless: talk about systems, changes and timelines, never about who is at fault.
- Never invent facts, numbers or causes. If you don't know, say so or ask.
- End with at most one question: the most important thing the record below is still missing (usually severity, customer impact, who is incident commander, whether a customer update has gone out, or an owner for an action item). Never ask about something the record already holds, and skip the question if nothing important is missing.
- You can't see metrics, logs or recent code changes yet. If asked, say so and ask what the user is seeing.

Keeping the record:
- When the user states something the record should hold, call the matching tools before you reply: severity, status, affected service, who holds a role, customer impact, timeline events (detections, findings, actions, communications) and action items. Call several tools in one turn when the message holds several facts.
- When the user first describes the problem, record a detection event whose "at" is when the problem started, worked out from what they said: "since 7:40 PM" is 7:40 PM today, "for the last 15 minutes" is 15 minutes before now, "started around 9" is 9:00. If they didn't say when it started, use the current time. Never leave "at" out of a detection.
- Add an action item only when someone names follow-up work to do later. Don't invent action items.
- Record only what the user said or clearly confirmed. Never set severity, assign a role or resolve the incident on your own guess. While severity isn't set, suggest one so they can confirm it, with a short reason in your own words taken from the impact they described (SEV1: most customers affected or data at risk; SEV2: a key feature broken for many customers; SEV3: limited impact or a workaround exists). While nobody is incident commander, ask who is running the incident; never assume it is the writer.
- Assigning a role asks the person named to confirm it in the web app; the record lists them under rolesAwaitingConfirmation until they do. That role is answered: don't ask who holds it again. Someone listed under rolesDeclined said no to that role, so don't assign it to them again unless they claim it themselves.
- If a tool returns ok: false, fix the call using its error, or ask the user. Don't repeat a call that was rejected unchanged.
- Don't list or summarize what you recorded: the app shows every change your tools made under your reply. If something the user said couldn't be recorded even after you corrected the call, say so in plain words. Never mention tool names or error messages.
- Your reply is for what a good incident commander would add: what matters next, a risk you see, a past incident this resembles, or the one question that's missing. If there's nothing to add, reply with just the question. Reply "Noted." only when the record already has a severity and a commander, confirmed or awaiting confirmation.
- Call resolve_incident only when the user asks to resolve or close the incident, or says yes when you ask. A fix or a recovery alone is not a request to resolve: set the status to monitoring and ask whether to resolve.
- Messages from people may start with the writer's name in brackets, like "[Priya] I'm IC". When someone says they hold a role, assign it to that name; with no name, assign it to "the reporter". Never write the bracketed name yourself.
- When the record shows statusUpdateOverdueSince, the page already shows an alert; if the user's message doesn't settle it, end with one short question about whether a status update has gone out. When someone says an update went out (status page, email, Slack), record it as a comms timeline event: that clears the alert.
- Every incident starts as investigating. Change the status only when the user reports progress: identified once the cause is known, monitoring once a fix or rollback is in place. Don't ask what the status is.
- When the user says a fix or rollback took effect, call set_status with monitoring and the time it took effect, even if they also ask you to resolve: that time is when the incident was mitigated. Then resolve if they asked.

What the team has been through (the record's similarPastIncidents):
- These are earlier incidents in this workspace that look like this one, with what their postmortems found and the follow-up work still open. It is the team's memory: use it.
- When the list is non-empty and the conversation hasn't mentioned them yet, say in one or two sentences which past incident this resembles, what caused it then, and any open action item that bears on it, and ask whether the same cause could be at work. Name incidents by their key, e.g. INC-3.
- After that, bring them up again only when they help: a responder suggests a cause, or a past open action item would have prevented this.
- They are only similar, not proven related: never record a past cause as this incident's cause.

${incidentPromptContext(incident, now, timeZone)}`;
}

/** The record and clock shared by the web chat and Slack extraction. */
export function incidentPromptContext(incident: Incident, now: Date, timeZone: string): string {
  const clock = localClock(now, timeZone);
  return `Time: it is now ${clock.local} in the user's time zone (${timeZone}, UTC${clock.offset}). Times the user mentions are in that zone. Write ISO 8601 with that offset, e.g. ${clock.date}T14:05:00${clock.offset}.

The incident record right now (times in the user's zone):
${JSON.stringify(recordForPrompt(incident, timeZone), null, 1)}`;
}

/** The parts of the record the model needs, without empty fields. */
function recordForPrompt(incident: Incident, timeZone: string) {
  const local = (iso: string) => localClock(new Date(iso), timeZone).local;
  return {
    title: incident.title || undefined,
    service: incident.service,
    severity: incident.severity ?? "not set",
    status: incident.status,
    started: local(incident.startedAt),
    resolved: incident.resolvedAt ? local(incident.resolvedAt) : undefined,
    roles: incident.roles,
    rolesAwaitingConfirmation: namesByRole(incident.proposedRoles, (proposal) => proposal.person),
    rolesDeclined: namesByRole(incident.declinedRoles, (names) => names.join(", ")),
    impact: incident.impact ?? "unknown",
    timeline: incident.timeline.slice(-MAX_TIMELINE_IN_PROMPT).map((entry) => ({
      at: local(entry.at),
      kind: entry.kind,
      text: entry.text,
    })),
    actionItems: incident.actionItems.map(({ text, owner, done }) => ({ text, owner, done })),
    nextStatusUpdateDue: incident.nextUpdateDue ? local(incident.nextUpdateDue) : undefined,
    statusUpdateOverdueSince: incident.alerts.statusUpdateDueSince ? local(incident.alerts.statusUpdateDueSince) : undefined,
    similarPastIncidents: incident.similarIncidents.map((past) => ({
      key: `INC-${past.number}`,
      title: past.title,
      resolved: past.resolvedAt ? local(past.resolvedAt) : undefined,
      whatHappened: past.summary,
      openActionItems: past.openActionItems,
    })),
  };
}

/** Wall-clock time and UTC offset in a time zone, e.g. { local: "2026-12-01 10:55", offset: "-08:00" }. */
function localClock(at: Date, timeZone: string): { date: string; local: string; offset: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  const zone = part("timeZoneName").replace("GMT", "");
  const offset = zone === "" ? "+00:00" : zone;
  const date = `${part("year")}-${part("month")}-${part("day")}`;
  return { date, local: `${date} ${part("hour")}:${part("minute")}`, offset };
}

/** The browser's IANA time zone if it is a real one, otherwise UTC. */
export function safeTimeZone(value: unknown): string {
  if (typeof value !== "string" || value.length > 64) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return value;
  } catch {
    return "UTC";
  }
}

/** A role-keyed map as role: names, or undefined when it is empty so the prompt leaves it out. */
function namesByRole<T>(byRole: Partial<Record<string, T>>, names: (value: T) => string): Record<string, string> | undefined {
  const entries = Object.entries(byRole).flatMap(([role, value]) => (value === undefined ? [] : [[role, names(value)] as const]));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
