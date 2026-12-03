import { ROLES, SEVERITIES, type Role, type Severity } from "../../shared/incident";

/**
 * What a person actually stated, read from their latest message (and, for a short answer, the
 * Guide's question just before it). Llama 3.3 sets severity and roles nobody gave despite the
 * prompt (#31), so code decides what the record tools may set, as it does for resolving.
 */

const NUMBER_WORDS: Record<string, string> = { one: "1", two: "2", three: "3" };

/** "SEV2", "sev 1", "sev-two", "severity three". */
const SEV_MENTION = /\bsev(?:erity)?[\s-]*([1-3]|one|two|three)\b/gi;
/** "P1" as an alias for SEV1. */
const P_MENTION = /\bp([1-3])\b/gi;

/** Severities the text gives. */
function severitiesIn(text: string): Severity[] {
  const found = new Set<Severity>();
  for (const match of text.matchAll(SEV_MENTION)) {
    const level = NUMBER_WORDS[match[1]!.toLowerCase()] ?? match[1];
    found.add(`SEV${level}` as Severity);
  }
  for (const match of text.matchAll(P_MENTION)) found.add(`SEV${match[1]}` as Severity);
  return SEVERITIES.filter((severity) => found.has(severity));
}

// "Right" and "correct" count only on their own ("Right.", "that's correct"), not as the first
// word of a new report ("Right now checkout is down").
const AGREES =
  /^\s*(?:(?:yes|yep|yeah|yup|sure|ok(?:ay)?|agreed?|go ahead|go with (?:it|that)|do it|set it|sounds (?:right|good))\b|(?:that'?s )?(?:right|correct)\s*(?:[.,!]|$))/i;

/**
 * The severities the record may be set to: those the message states, or, when the message only
 * agrees ("yes") right after the Guide suggested one, the one it suggested.
 */
export function severitiesStated(message: string, previousGuideReply: string): Severity[] {
  const stated = severitiesIn(message);
  if (stated.length > 0) return stated;
  return AGREES.test(message) ? severitiesIn(previousGuideReply) : [];
}

const ROLE_WORDS: Record<Role, RegExp> = {
  commander:
    /\b(ic|incident commander|commander|in charge|(run|running) (this|it|the (incident|response|show))|(taking|take|took) (point|command|the lead)|leading (this|the (incident|response)))\b/i,
  comms: /\b(comms?|communications?)\b/i,
  ops: /\b(ops|operations|hands[- ]on)\b/i,
};

/** Words that agree or confirm without naming anyone: "Yes, SEV1" isn't an answer to "who is IC?". */
const NOT_A_NAME =
  /\b(?:yes|yep|yeah|yup|sure|ok(?:ay)?|agreed?|please|thanks|go ahead|do it|set (?:it|that)|sounds (?:right|good)|that'?s (?:right|correct)|right|correct|confirmed?)\b/gi;

/** At most this many words is a short answer to the Guide's question rather than a new report. */
const SHORT_ANSWER_WORDS = 8;

/** True when the message is a short reply that names someone, such as "Priya is" or "me". */
function answersWithAName(message: string): boolean {
  const left = message.replace(SEV_MENTION, " ").replace(P_MENTION, " ").replace(NOT_A_NAME, " ");
  const words = left.match(/[\p{L}\p{N}']+/gu) ?? [];
  return words.length > 0 && words.length <= SHORT_ANSWER_WORDS;
}

/**
 * The roles the record may assign: those the message mentions ("I'm IC", "Ana is on comms"),
 * plus, for a short answer that names someone ("Priya is", "me"), any the Guide just asked about.
 */
export function rolesStated(message: string, previousGuideReply: string): Role[] {
  const answer = answersWithAName(message);
  return ROLES.filter(
    (role) => ROLE_WORDS[role].test(message) || (answer && ROLE_WORDS[role].test(previousGuideReply)),
  );
}
