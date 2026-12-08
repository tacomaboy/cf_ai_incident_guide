/**
 * Role confirmation (#37). The Guide only proposes who holds a role; the person named confirms or
 * rejects it, and a confirmed holder changes only when someone else confirms. Shared by the
 * Worker, which changes the record, and the web app, which shows Confirm and Reject only to the
 * person named. See "Roles are confirmed by the person named" in docs/DESIGN.md.
 */
import type { Incident, Role } from "./incident";

/** Who a role goes to when the writer has no "Posting as" name. */
export const UNNAMED_WRITER = "the reporter";

/** How each role reads in a sentence: "Sam confirmed they're on comms." */
export const ROLE_PHRASES: Record<Role, string> = {
  commander: "incident commander",
  comms: "on comms",
  ops: "on ops",
};

/** Declines kept per role: enough to remember everyone who said no during one incident. */
const MAX_DECLINED = 10;

/**
 * A "Posting as" name as the Worker keeps it: letters, digits, spaces and simple punctuation, at
 * most 40 characters. Undefined when nothing is left (as for "🦊"), which makes the writer "the
 * reporter". The Worker and the page both use this, so they agree on whose page it is.
 */
export function displayName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.replace(/[^\p{L}\p{N} .'_-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 40).trim();
  return name || undefined;
}

/** A name without case, extra spaces or stray punctuation, for comparing. */
function nameKey(name: string): string {
  return (displayName(name) ?? "").toLowerCase();
}

/** Whether two names are the same person: case, spacing and stray punctuation don't count. */
export function samePerson(a: string, b: string): boolean {
  const key = nameKey(a);
  return key !== "" && key === nameKey(b);
}

/**
 * Whether the page posting as `postingAs` belongs to the person a role names. There is no
 * sign-in, so names are taken as given; a page with no name is "the reporter". A one-word name
 * also matches a page whose name starts with it, since chat often uses first names ("Sam" for
 * "Sam Lee").
 */
export function isNamed(person: string, postingAs: string | undefined): boolean {
  const page = displayName(postingAs) ?? UNNAMED_WRITER;
  if (samePerson(person, page)) return true;
  const named = nameKey(person);
  return named !== "" && !named.includes(" ") && nameKey(page).split(" ")[0] === named;
}

export type RoleChange =
  | { ok: true; incident: Incident; message: string }
  | { ok: false; error: string; status: 400 | 403 | 409 };

/**
 * The latest message says `person` holds `role`: ask them to confirm it. A newer statement
 * replaces a proposal that is still waiting, but never a confirmed holder. Someone who rejected
 * the role isn't proposed for it again unless they claim it themselves. Both checks match names
 * the way pages do (isNamed), so a decline from the page "Sam Lee" also covers "Sam" and "Sam Lee".
 */
export function proposeRole(
  incident: Incident,
  role: Role,
  person: string,
  writer: string | undefined,
  at: string,
): RoleChange {
  const phrase = ROLE_PHRASES[role];
  const holder = incident.roles[role];
  const waiting = incident.proposedRoles[role];
  // A message read late (a delayed Slack batch, or a slow chat turn) doesn't undo a newer proposal.
  if (waiting && !samePerson(waiting.person, person) && Date.parse(waiting.at) > Date.parse(at)) {
    return {
      ok: false,
      status: 409,
      error: `A newer message asked ${waiting.person} to confirm they're ${phrase}, and that still waits for them. Don't propose ${person} for it.`,
    };
  }
  if (holder && samePerson(holder, person)) {
    // Saying the holder holds it settles the role: a proposal for someone else is withdrawn.
    if (!waiting) return { ok: true, incident, message: `${holder} is already ${phrase}.` };
    const { [role]: _withdrawn, ...proposedRoles } = incident.proposedRoles;
    return {
      ok: true,
      incident: { ...incident, proposedRoles },
      message: `${holder} is already ${phrase}; the request for ${waiting.person} to confirm is withdrawn.`,
    };
  }
  if (waiting && samePerson(waiting.person, person)) {
    return { ok: true, incident, message: `${waiting.person} has already been asked to confirm they're ${phrase}.` };
  }
  // A decline holds against any proposal that would land on the decliner's page.
  const declined = (incident.declinedRoles[role] ?? []).some((name) => isNamed(person, name));
  if (declined && !isNamed(person, writer)) {
    return {
      ok: false,
      status: 409,
      error: `${person} already said they aren't ${phrase}. Don't propose them again; ask who is.`,
    };
  }
  return {
    ok: true,
    incident: { ...incident, proposedRoles: { ...incident.proposedRoles, [role]: { person, at } } },
    message: `Asked ${person} to confirm they're ${phrase}. The record shows them once they do${holder ? `; until then ${holder} keeps the role` : ""}.`,
  };
}

/**
 * The person a proposal names confirms or rejects it. `postingAs` is their page's "Posting as"
 * name; nobody else may settle it.
 */
export function decideRole(incident: Incident, role: Role, accept: boolean, postingAs: string | undefined): RoleChange {
  const waiting = incident.proposedRoles[role];
  if (!waiting) return { ok: false, status: 409, error: "Nobody is waiting to confirm that role." };
  if (!isNamed(waiting.person, postingAs)) {
    return { ok: false, status: 403, error: `Only ${waiting.person} can confirm or reject this.` };
  }
  const { [role]: _settled, ...proposedRoles } = incident.proposedRoles;
  // Who decided, under both names: the proposal's ("Sam") and their page's ("Sam Lee").
  const page = displayName(postingAs) ?? UNNAMED_WRITER;
  const names = samePerson(page, waiting.person) ? [waiting.person] : [waiting.person, page];
  const others = (incident.declinedRoles[role] ?? []).filter((name) => !names.some((own) => samePerson(name, own)));
  const phrase = ROLE_PHRASES[role];
  if (accept) {
    const { [role]: _cleared, ...declinedRoles } = incident.declinedRoles;
    return {
      ok: true,
      incident: {
        ...incident,
        roles: { ...incident.roles, [role]: waiting.person },
        proposedRoles,
        declinedRoles: others.length > 0 ? { ...declinedRoles, [role]: others } : declinedRoles,
      },
      message: `${waiting.person} confirmed they're ${phrase}.`,
    };
  }
  return {
    ok: true,
    incident: {
      ...incident,
      proposedRoles,
      declinedRoles: { ...incident.declinedRoles, [role]: [...others, ...names].slice(-MAX_DECLINED) },
    },
    message: `${waiting.person} said they aren't ${phrase}.`,
  };
}
