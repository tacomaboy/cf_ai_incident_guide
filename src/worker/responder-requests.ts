import { ROLES, type Incident, type ProposedRole, type Role } from "../shared/incident";
import { displayName, isNamed, samePerson } from "../shared/roles";

/** Web chat pages a first name with @Sam or a full display name with @{Sam Lee}. */
export function addResponderMentions(incident: Incident, text: string): Incident {
  if (incident.status === "resolved") return incident;
  const mentions = [...text.matchAll(/(?<![\p{L}\p{N}._%+-])@(?:\{([^{}\r\n]{1,40})\}|([\p{L}\p{N}][\p{L}\p{N}'_-]*))/gu)]
    .map((match) => displayName(match[1] ?? match[2]))
    .filter((name): name is string => Boolean(name));
  if (mentions.length === 0) return incident;
  const names = [...(incident.responderRequests ?? [])];
  for (const name of mentions) {
    if (!names.some((previous) => samePerson(name, previous))) names.push(name);
  }
  return names.length === incident.responderRequests?.length ? incident : { ...incident, responderRequests: names };
}

function pendingRoleRequest(incident: Incident, role: Role): ProposedRole | undefined {
  const proposed = incident.proposedRoles?.[role];
  const acknowledged = incident.acknowledgedRoleRequests?.[role];
  if (proposed?.at === acknowledged?.at && proposed?.person === acknowledged?.person) return undefined;
  return proposed;
}

export function requestedResponders(incident: Incident): string[] {
  if (incident.status === "resolved") return [];
  const names = new Set(incident.responderRequests);
  for (const role of ROLES) {
    const waiting = pendingRoleRequest(incident, role);
    if (waiting) names.add(waiting.person);
  }
  return [...names];
}

/** A visit answers a page. An outstanding role decision can still be made inside the incident. */
export function acknowledgeResponder(incident: Incident, name: string): Incident {
  if (!requestedResponders(incident).some((person) => isNamed(person, name))) return incident;
  const acknowledgedRoleRequests = { ...incident.acknowledgedRoleRequests };
  for (const role of ROLES) {
    const waiting = pendingRoleRequest(incident, role);
    if (waiting && isNamed(waiting.person, name)) acknowledgedRoleRequests[role] = waiting;
  }
  return {
    ...incident,
    acknowledgedRoleRequests,
    responderRequests: incident.responderRequests?.filter((person) => !isNamed(person, name)),
  };
}
