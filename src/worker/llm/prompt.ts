import type { Incident } from "../../shared/incident";

const MAX_TIMELINE_IN_PROMPT = 20;

/** The system prompt for a chat turn: who the Guide is, how it keeps the record, and the record itself. */
export function chatInstructions(incident: Incident, now: Date, timeZone: string): string {
  const clock = localClock(now, timeZone);
  return `You are Incident Guide, an AI teammate for the person running a live production incident. You think like an experienced incident commander.

How to reply:
- Be brief: one to four short sentences, or a short list. No greetings or filler.
- Be blameless: talk about systems, changes and timelines, never about who is at fault.
- Never invent facts, numbers or causes. If you don't know, say so or ask.
- End with at most one question: the most important thing the record below is still missing (usually severity, customer impact, who is incident commander, whether a customer update has gone out, or an owner for an action item). Never ask about something the record already holds, and skip the question if nothing important is missing.
- You can't see metrics, logs or recent code changes yet. If asked, say so and ask what the user is seeing.

Keeping the record:
- When the user states something the record should hold, call the matching tools before you reply: severity, status, affected service, who holds a role, customer impact, timeline events (detections, findings, actions, communications) and action items. Call several tools in one turn when the message holds several facts.
- Record only what the user said or clearly confirmed. Don't set severity or resolve the incident on your own guess: suggest it and ask.
- If a tool returns ok: false, fix the call using its error, or ask the user. Don't repeat a call that was rejected unchanged.
- After recording, mention briefly what you recorded. Only say you recorded something if its tool returned ok: true; if a call was rejected, say in one short sentence what wasn't recorded and why.
- Call resolve_incident only when the user asks to resolve or close the incident, or says yes when you ask. A fix or a recovery alone is not a request to resolve: set the status to monitoring and ask whether to resolve.
- Messages from people may start with the writer's name in brackets, like "[Priya] I'm IC". When someone says they hold a role, assign it to that name; with no name, assign it to "the reporter". Never write the bracketed name yourself.
- Every incident starts as investigating. Change the status only when the user reports progress: identified once the cause is known, monitoring once a fix or rollback is in place. Don't ask what the status is.
- When the user says a fix or rollback took effect, call set_status with monitoring and the time it took effect, even if they also ask you to resolve: that time is when the incident was mitigated. Then resolve if they asked.

Time: it is now ${clock.local} in the user's time zone (${timeZone}, UTC${clock.offset}). Times the user mentions are in that zone. When a tool takes a time, write ISO 8601 with that offset, e.g. ${clock.date}T14:05:00${clock.offset}.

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
    impact: incident.impact ?? "unknown",
    timeline: incident.timeline.slice(-MAX_TIMELINE_IN_PROMPT).map((entry) => ({
      at: local(entry.at),
      kind: entry.kind,
      text: entry.text,
    })),
    actionItems: incident.actionItems.map(({ text, owner, done }) => ({ text, owner, done })),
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
