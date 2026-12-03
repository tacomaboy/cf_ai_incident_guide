import { SEVERITIES, type Role, type Severity } from "../../shared/incident";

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

/** Curly apostrophes, as phones type them, read as straight ones. */
function plain(text: string): string {
  return text.replace(/[\u2018\u2019]/g, "'");
}

const NEGATION = /\b(?:not|no|never)\b|n't\b/i;
/** Where a clause ends, so "No, SEV2" and "not SEV1 but SEV2" still give SEV2. */
const CLAUSE_BREAK = /[.,;:!?]|\b(?:but|more like|rather|instead)\b/i;
/** How many words before a severity a negation still applies to it ("don't think it's a SEV1"). */
const NEGATION_REACH = 4;

/** True when the words just before `index`, in the same clause, negate what follows. */
function negated(text: string, index: number): boolean {
  const clause = text.slice(0, index).split(CLAUSE_BREAK).pop() ?? "";
  return NEGATION.test(clause.trim().split(/\s+/).slice(-NEGATION_REACH).join(" "));
}

/** Severities the text gives, leaving out negated ones ("not a SEV1", "don't set SEV1 yet"). */
function severitiesIn(raw: string): Severity[] {
  const text = plain(raw);
  const found = new Set<Severity>();
  for (const match of text.matchAll(SEV_MENTION)) {
    if (negated(text, match.index)) continue;
    const level = NUMBER_WORDS[match[1]!.toLowerCase()] ?? match[1];
    found.add(`SEV${level}` as Severity);
  }
  for (const match of text.matchAll(P_MENTION)) {
    if (!negated(text, match.index)) found.add(`SEV${match[1]}` as Severity);
  }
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
  return AGREES.test(plain(message)) ? severitiesIn(previousGuideReply) : [];
}

const ROLE_WORDS: Record<Role, RegExp> = {
  commander:
    /\b(ic|incident commander|commander|in charge|(run|running) (this|it|the (incident|response|show))|(taking|take|took) (point|command|the lead)|leading (this|the (incident|response)))\b/i,
  comms: /\b(comms?|communications?)\b/i,
  ops: /\b(ops|operations|hands[\s-]on)\b/i,
};

/** Words that agree or confirm without naming anyone: "Yes, SEV1" isn't an answer to "who is IC?". */
const AGREEMENT_WORDS =
  /\b(?:yes|yep|yeah|yup|sure|ok(?:ay)?|agreed?|please|thanks|go ahead|do it|set (?:it|that)|sounds (?:right|good)|that'?s (?:right|correct)|right|correct|confirmed?)\b/gi;

/** Words that point at the writer, for an answer such as "me" or "I'll take it". */
const FIRST_PERSON = new Set(["me", "myself", "i", "i'm", "i'll", "i've"]);

/**
 * The only other words a short answer may hold besides the name ("Priya is", "Sam's on it",
 * "I'll take it for now"). Anything else ("still checking the logs", "not sure") means the
 * message isn't naming anyone, so the role stays unassigned.
 */
const ANSWER_FILLER = new Set(
  "is am will can has have got it this that on for now be do take the lead and think probably here".split(" "),
);

/** At most this many words is a short answer to the Guide's question rather than a new report. */
const SHORT_ANSWER_WORDS = 8;

/** Lower-case words, with "Sam's" read as "Sam is". */
function words(text: string): string[] {
  return (plain(text).toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []).flatMap((word) =>
    word.endsWith("'s") ? [word.slice(0, -2), "is"] : [word],
  );
}

/** What the prompt tells the model to call the writer when the message carries no name. */
const UNNAMED_WRITER = "the reporter";

/**
 * True when the message is a short answer naming `person`: their name ("Priya is", "priya"), or,
 * when `person` is the writer, a first-person answer ("me", "I'll take it").
 */
function answersWith(person: string, message: string, writer: string): boolean {
  const said = words(message.replace(SEV_MENTION, " ").replace(P_MENTION, " ").replace(AGREEMENT_WORDS, " "));
  if (said.length === 0 || said.length > SHORT_ANSWER_WORDS) return false;
  const name = new Set(words(person));
  const isWriter = person.trim().toLowerCase() === writer.trim().toLowerCase();
  let named = false;
  for (const word of said) {
    if (name.has(word) || (isWriter && FIRST_PERSON.has(word))) named = true;
    else if (!ANSWER_FILLER.has(word)) return false;
  }
  return named;
}

/**
 * Whether `role` may go to `person`: the message mentions the role ("I'm IC", "Ana is on comms"),
 * or the Guide just asked about it and the message is a short answer naming that person.
 */
export function roleStated(
  role: Role,
  person: string,
  message: string,
  previousGuideReply: string,
  author?: string,
): boolean {
  if (ROLE_WORDS[role].test(message)) return true;
  return ROLE_WORDS[role].test(previousGuideReply) && answersWith(person, message, author ?? UNNAMED_WRITER);
}
