import type { ActionItem, Incident } from "../../shared/incident";

/**
 * Response times from the record's own times, never from the model. A figure is left undefined
 * (shown as "not recorded") whenever the record can't support it, rather than clamped to 0.
 */
export type ResponseTimes = {
  onset: string;
  /** False when nobody said when the problem started, so the onset is only when it was reported. */
  onsetKnown: boolean;
  detected: string;
  mitigated?: string;
  resolved?: string;
  minutesToDetect?: number;
  minutesToMitigate?: number;
  minutesTotal?: number;
};

function formatTime(iso: string, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });
  const parts = formatter.formatToParts(new Date(iso));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const { year, month, day, hour, minute, timeZoneName } = map;
  return `${year}-${month}-${day} ${hour}:${minute} ${timeZoneName}`;
}

function formatMinutes(n: number): string {
  if (n < 60) return `${n} min`;
  const hours = Math.floor(n / 60);
  const minutes = n % 60;
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
}

/** The incident's time zone if Intl accepts it, otherwise UTC. */
function displayZone(timeZone: string | undefined): string {
  if (!timeZone) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}

export function responseTimes(incident: Incident): ResponseTimes {
  const onset = incident.startedAt;
  const detected = incident.detectedAt ?? incident.startedAt;
  const mitigated = incident.mitigatedAt ?? incident.resolvedAt;
  const resolved = incident.resolvedAt;
  // The onset is only known if someone gave a start before the report: a start within a minute
  // of the report is the report time itself, so it can't measure how long detection took.
  const onsetKnown = Date.parse(detected) - Date.parse(onset) >= 60_000;

  return {
    onset,
    onsetKnown,
    detected,
    mitigated,
    resolved,
    minutesToDetect: onsetKnown ? minutesBetween(onset, detected) : undefined,
    minutesToMitigate: mitigated ? minutesBetween(onset, mitigated) : undefined,
    minutesTotal: resolved ? minutesBetween(onset, resolved) : undefined,
  };
}

/** Whole minutes from `from` to `to`, or undefined when `to` comes first: the times contradict. */
function minutesBetween(from: string, to: string): number | undefined {
  const minutes = Math.round((Date.parse(to) - Date.parse(from)) / 60000);
  return minutes >= 0 ? minutes : undefined;
}

function sinceOnset(minutes: number | undefined, why: string): string {
  return minutes === undefined ? `not recorded (${why})` : formatMinutes(minutes);
}

export function assemblePostmortem(
  incident: Incident,
  times: ResponseTimes,
  analysisMarkdown: string,
  actionItems: ActionItem[],
): string {
  const zone = displayZone(incident.timeZone);
  const lines: string[] = [];

  // 1. Title
  const title = incident.title.trim() || "Untitled incident";
  const number = incident.number;
  lines.push(number === 0 ? `# ${title} (postmortem draft)` : `# INC-${number}: ${title} (postmortem draft)`);

  // 2. Disclaimer
  lines.push("");
  lines.push("*Blameless draft written by Incident Guide from the incident record. Review before sharing.*");

  // 3. Facts
  lines.push("");
  const facts: string[] = [`**Severity:** ${incident.severity ?? "not set"}`];
  if (incident.service) facts.push(`**Service:** ${incident.service}`);
  facts.push(`**Status:** ${incident.status}`);
  lines.push(facts.join(" · "));

  // 4. Roles
  const roles: string[] = [];
  if (incident.roles.commander) roles.push(`**Commander:** ${incident.roles.commander}`);
  if (incident.roles.comms) roles.push(`**Comms:** ${incident.roles.comms}`);
  if (incident.roles.ops) roles.push(`**Ops:** ${incident.roles.ops}`);
  if (roles.length > 0) {
    lines.push("");
    lines.push(roles.join(" · "));
  }

  // 5. Response times
  lines.push("");
  lines.push("## Response times");
  lines.push("");
  lines.push("| Moment | Time | Since onset |");
  lines.push("|---|---|---|");
  const noStart = "the start time wasn't given";
  const earlier = "recorded as before the onset";
  lines.push(
    `| Onset | ${formatTime(times.onset, zone)}${times.onsetKnown ? "" : " (when reported; the start time wasn't given)"} | |`,
  );
  lines.push(
    `| Detected | ${formatTime(times.detected, zone)} | ${sinceOnset(times.minutesToDetect, noStart)} |`,
  );
  if (times.mitigated) {
    lines.push(
      `| Mitigated | ${formatTime(times.mitigated, zone)} | ${sinceOnset(times.minutesToMitigate, earlier)} |`,
    );
  }
  if (times.resolved) {
    lines.push(`| Resolved | ${formatTime(times.resolved, zone)} | ${sinceOnset(times.minutesTotal, earlier)} |`);
  }
  lines.push("");
  const detectLine = `Time to detect: **${times.minutesToDetect === undefined ? "not recorded" : formatMinutes(times.minutesToDetect)}**`;
  const mitigateLine = times.mitigated
    ? ` · Time to mitigate: **${times.minutesToMitigate === undefined ? "not recorded" : formatMinutes(times.minutesToMitigate)}**`
    : "";
  lines.push(detectLine + mitigateLine);

  // 6. Analysis
  lines.push("");
  lines.push(analysisMarkdown.trim());

  // 7. Timeline
  lines.push("");
  lines.push("## Timeline");
  lines.push("");
  if (incident.timeline.length === 0) {
    lines.push("No timeline entries were recorded.");
  } else {
    const sortedTimeline = [...incident.timeline].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    lines.push("| Time | Kind | Event | Source |");
    lines.push("|---|---|---|---|");
    for (const entry of sortedTimeline) {
      const source = entry.author ? `${entry.source} (${entry.author})` : entry.source;
      const escapedText = entry.text.replace(/\|/g, "\\|");
      lines.push(`| ${formatTime(entry.at, zone)} | ${entry.kind} | ${escapedText} | ${source} |`);
    }
  }

  // 8. Action items
  lines.push("");
  lines.push("## Action items");
  lines.push("");
  if (actionItems.length === 0) {
    lines.push("No action items yet.");
  } else {
    for (const item of actionItems) {
      const prefix = item.done ? "- [x] " : "- [ ] ";
      const ownerPart = item.owner ? ` (owner: ${item.owner})` : "";
      lines.push(`${prefix}${item.text}${ownerPart}`);
    }
  }

  return lines.join("\n") + "\n";
}
