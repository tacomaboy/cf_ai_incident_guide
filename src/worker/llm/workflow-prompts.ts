import { generateText } from "ai";
import type { ActionItem, Incident } from "../../shared/incident";
import { chatModel } from "./model";

/**
 * The model calls the Workflows make. Each returns plain text that code checks and shapes;
 * numbers and times never come from the model.
 */

const MAX_TITLE = 80;
const MAX_ANALYSIS = 8000;
const MAX_NEW_ACTIONS = 3;

/** A short title for a new incident, from the first thing the reporter said. */
export async function writeTitle(env: Env, description: string): Promise<string> {
  const fallback = shorten(description.replace(/\s+/g, " ").trim(), MAX_TITLE) || "Untitled incident";
  const { text } = await generateText({
    model: chatModel(env),
    instructions:
      "You name production incidents. Reply with a title of at most eight words naming the affected service and the symptom, e.g. 'Checkout API returning 5xx errors'. Describe what broke, never the fix or the outcome. No quotes, no ending punctuation, nothing else.",
    prompt: description,
    temperature: 0,
    maxOutputTokens: 40,
  });
  const title = text.split("\n")[0]?.replace(/^["'*#\s]+|["'*.\s]+$/g, "").trim() ?? "";
  return title ? shorten(title, MAX_TITLE) : fallback;
}

/** The postmortem's narrative sections, from the frozen record and the computed response times. */
export async function writeAnalysis(
  env: Env,
  incident: Incident,
  times: { minutesToDetect: number; minutesToMitigate?: number; minutesTotal?: number },
): Promise<string> {
  const { text } = await generateText({
    model: chatModel(env),
    instructions: `You write blameless incident postmortems for engineering teams. Use only facts in the record you are given: every sentence and every list item must be supported by it. Where something isn't known, say it isn't recorded rather than guessing, and if a section has nothing the record supports, write "Not recorded." Never blame people; describe systems, changes and decisions. Don't restate times or durations: they are shown elsewhere in the document.

Reply in Markdown with exactly these five sections and nothing before or after them:
## Summary
Two or three sentences: what broke, who was affected, how it was fixed.
## Impact
Who and what was affected, and how much, from the record.
## Root cause and contributing factors
The cause if the record establishes one (a confirmed change, a finding), otherwise the leading hypothesis, clearly labelled as such. Then contributing factors as a short list.
## What went well
A short list.
## What could be better
A short list.`,
    prompt: `Incident record:\n${JSON.stringify(promptRecord(incident, times))}`,
    temperature: 0.2,
    maxOutputTokens: 1200,
  });
  const markdown = text.trim();
  // Keep from the first section on, in case the model added a preamble or a title.
  const start = markdown.indexOf("## ");
  const body = start >= 0 ? markdown.slice(start) : markdown;
  if (!body) throw new Error("The model returned an empty analysis.");
  return shorten(body, MAX_ANALYSIS);
}

/** The incident's action items plus any the analysis suggests, without duplicates. */
export async function proposeActions(env: Env, incident: Incident, analysis: string): Promise<ActionItem[]> {
  const existing = incident.actionItems;
  const { text } = await generateText({
    model: chatModel(env),
    instructions: `You turn a postmortem into follow-up work. Reply with at most ${MAX_NEW_ACTIONS} NEW action items that follow directly from what the postmortem found and would prevent a repeat or speed up detection and recovery. Skip generic advice. One per line, each starting with "- ", as a short imperative sentence. Add an owner in square brackets only if the postmortem itself names that person for that work, e.g. "- Add a canary stage to checkout deploys [Sam]"; never invent a name. Don't repeat the existing items. If nothing new is worth doing, reply with "- none".`,
    prompt: `Existing action items:\n${existing.map((item) => `- ${item.text}`).join("\n") || "(none)"}\n\nPostmortem analysis:\n${analysis}`,
    temperature: 0.2,
    maxOutputTokens: 500,
  });

  const seen = new Set(existing.map((item) => normalize(item.text)));
  // An owner must be someone the record names; the model is not allowed to make one up.
  const people = knownPeople(incident);
  const added: ActionItem[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(?:[-*•]|\d+[.)])\s+(.+?)\s*(?:\[([^\]]{1,80})\])?\s*$/.exec(line);
    if (!match?.[1]) continue;
    const itemText = shorten(match[1].replace(/\*\*/g, "").trim(), 300);
    const key = normalize(itemText);
    if (!key || key === "none" || seen.has(key)) continue;
    seen.add(key);
    const owner = match[2]?.trim();
    const known = owner && people.has(owner.toLowerCase()) ? owner : undefined;
    added.push({ id: crypto.randomUUID().slice(0, 8), text: itemText, done: false, ...(known ? { owner: known } : {}) });
    if (added.length >= MAX_NEW_ACTIONS) break;
  }
  return [...existing, ...added];
}

function promptRecord(incident: Incident, times: object) {
  return {
    title: incident.title,
    service: incident.service,
    severity: incident.severity,
    roles: incident.roles,
    impact: incident.impact ?? "not recorded",
    responseTimesInMinutes: times,
    timeline: incident.timeline.map(({ at, kind, text, source }) => ({ at, kind, text, source })),
    suspectedChanges: incident.suspectedChanges.map(({ title, kind, status, reason }) => ({ title, kind, status, reason })),
    actionItems: incident.actionItems.map(({ text, owner, done }) => ({ text, owner, done })),
  };
}

/** Everyone the record names: role holders, action item owners, timeline authors, and capitalized names in timeline text. */
function knownPeople(incident: Incident): Set<string> {
  const names = [
    ...Object.values(incident.roles),
    ...incident.actionItems.map((item) => item.owner),
    ...incident.timeline.map((entry) => entry.author),
    ...incident.timeline.flatMap((entry) => entry.text.match(/\b[A-Z][a-z]+\b/g) ?? []),
  ];
  return new Set(names.filter((name): name is string => Boolean(name)).map((name) => name.toLowerCase()));
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function shorten(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}
