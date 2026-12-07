import type { ActionItem, ImpactMetrics, Incident, SuspectedChange } from "../../shared/incident";
import { escapeMarkdown, LANDED_VERB, orderForDisplay } from "../../shared/suspects";
import { signalMarkdown } from "../signals/findings";

/**
 * Response times from the record's own times, never from the model. A figure is left undefined
 * (shown as "not recorded") whenever the record can't support it, rather than clamped to 0.
 */
export type ResponseTimes = {
  onset: string;
  onsetSource: "metrics" | "reported";
  /** False when the report time is the only evidence of when the problem started. */
  onsetKnown: boolean;
  detected: string;
  mitigated?: string;
  mitigatedSource: "metrics" | "stated" | "resolved";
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
  const onsetSource = onset === incident.metrics?.onset ? "metrics" : "reported";
  const detected = incident.detectedAt ?? incident.startedAt;
  const recovery = incident.metrics?.recoveredAt;
  const mitigated = recovery ?? incident.mitigatedAt ?? incident.resolvedAt;
  const mitigatedSource = recovery ? "metrics" : incident.mitigatedAt ? "stated" : "resolved";
  const resolved = incident.resolvedAt;
  const onsetKnown = Boolean(incident.metrics?.onset) || Date.parse(detected) - Date.parse(onset) >= 60_000;

  return {
    onset,
    onsetSource,
    onsetKnown,
    detected,
    mitigated,
    mitigatedSource,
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

/** Text inside a table cell: pipes, brackets and line breaks made harmless. */
function tableText(text: string): string {
  return escapeMarkdown(text).replace(/\s+/g, " ").trim();
}

/** Link GitHub (including fixtures) and Cloudflare dashboard changes. */
function changeCell(change: SuspectedChange): string {
  const text = tableText(`${change.ref} ${change.title}`);
  if (!change.url.startsWith("https://github.com/") && !change.url.startsWith("https://dash.cloudflare.com/")) return text;
  return `[${text}](${change.url.replace(/[()|\s]/g, urlCharacter)})`;
}

/** encodeURIComponent leaves parentheses alone, and an unbalanced one ends a Markdown link. */
function urlCharacter(character: string): string {
  return character === "(" ? "%28" : character === ")" ? "%29" : encodeURIComponent(character);
}

function verdictCell(change: SuspectedChange): string {
  const by = change.decidedBy ? ` (${tableText(change.decidedBy)})` : "";
  const verdict = change.status === "confirmed" ? `Confirmed cause${by}` : change.status === "ruled_out" ? `Ruled out${by}` : "Not checked";
  return change.simulated ? `${verdict} · simulated` : verdict;
}

function impactLines(impact: ImpactMetrics | undefined, zone: string): string[] {
  if (!impact) return ["Not measured"];
  const failed = impact.failedRequests.toLocaleString("en-US");
  const requests = impact.requests.toLocaleString("en-US");
  const source = impact.source === "logs" ? "Workers Logs" : "Workers metrics";
  const flags = [impact.simulated && "simulated", impact.sampled && "sampled"].filter(Boolean);
  const partial = impact.partial ? " Only this much of the window could be read." : "";
  return [
    `${failed} of ${requests} requests failed (${impact.percentAffected.toFixed(1)}%) over ${impact.minutes} min.${partial}`,
    "",
    `Worker ${escapeMarkdown(impact.worker)} · ${formatTime(impact.from, zone)} to ${formatTime(impact.to, zone)} · ${[source, ...flags].join(" · ")}`,
  ];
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
  // A skipped check read nothing (Cloudflare isn't connected, or no Worker is mapped to the
  // service), so that draft reads as it did before #19.
  const { metrics } = incident;
  const hasMetrics = Boolean(
    incident.impactMetrics || metrics?.onset || metrics?.recoveredAt || (metrics && metrics.status !== "skipped"),
  );
  const simulatedRead = metrics?.simulated ? "simulated " : "";
  const metricsSource = `from ${simulatedRead}${metrics?.source === "logs" ? "Workers Logs" : "Cloudflare metrics"}`;
  const onsetSource = times.onsetSource === "metrics" ? metricsSource : "reported";
  const onsetNote = !times.onsetKnown ? ` (when reported; ${noStart})` : hasMetrics ? ` (${onsetSource})` : "";
  lines.push(
    `| Onset | ${formatTime(times.onset, zone)}${onsetNote} | |`,
  );
  lines.push(
    `| Detected | ${formatTime(times.detected, zone)} | ${sinceOnset(times.minutesToDetect, noStart)} |`,
  );
  if (times.mitigated) {
    const sources = { metrics: metricsSource, stated: "stated", resolved: "when resolved" };
    const mitigationNote = hasMetrics && times.mitigatedSource ? ` (${sources[times.mitigatedSource]})` : "";
    lines.push(
      `| Mitigated | ${formatTime(times.mitigated, zone)}${mitigationNote} | ${sinceOnset(times.minutesToMitigate, earlier)} |`,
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
  if (hasMetrics) {
    lines.push("", "## Impact (from Cloudflare metrics)", "", ...impactLines(incident.impactMetrics, zone));
  }
  lines.push("");
  lines.push(analysisMarkdown.trim());

  // 7. Changes looked at
  const looked = orderForDisplay(incident.suspectedChanges).filter((change) => !(change.status === "suspected" && change.outdated));
  if (looked.length > 0) {
    lines.push("");
    lines.push("## Changes looked at");
    lines.push("");
    lines.push("| Change | Where | Landed | Verdict |");
    lines.push("|---|---|---|---|");
    for (const change of looked) {
      lines.push(`| ${changeCell(change)} | ${tableText(change.where)} | ${formatTime(change.at, zone)} | ${verdictCell(change)} |`);
    }
  }

  // 8. Timeline: the record's entries, plus a row for when each confirmed cause landed.
  lines.push("");
  lines.push("## Timeline");
  lines.push("");
  // A change's ref and title are untrusted, so its row is escaped like the table above.
  const landed = incident.suspectedChanges.filter((change) => change.status === "confirmed").map((change) => ({
    at: change.at,
    kind: "finding",
    cell: `${tableText(change.ref)} ${LANDED_VERB[change.kind]}: ${tableText(change.title)} (confirmed as a cause)`,
    source: change.source,
  }));
  const rows = [...incident.timeline, ...landed];
  if (rows.length === 0) {
    lines.push("No timeline entries were recorded.");
  } else {
    const sortedTimeline = rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    lines.push("| Time | Kind | Event | Source |");
    lines.push("|---|---|---|---|");
    for (const entry of sortedTimeline) {
      const author = "author" in entry ? entry.author : undefined;
      const source = author ? `${entry.source} (${author})` : entry.source;
      // A Cloudflare finding quotes request paths and exception messages from Workers Logs, which
      // anyone sending a request can shape, so it is escaped as the feed escapes it: no link or image.
      const escapedText = "cell" in entry
        ? entry.cell
        : entry.source === "cloudflare"
          ? signalMarkdown(entry.text).replace(/(?<!\\)\|/g, "\\|")
          : entry.text.replace(/\|/g, "\\|");
      lines.push(`| ${formatTime(entry.at, zone)} | ${entry.kind} | ${escapedText} | ${source} |`);
    }
  }

  // 9. Action items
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
