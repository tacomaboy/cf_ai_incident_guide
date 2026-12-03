import { useEffect, useState, type ReactNode } from "react";
import { ROLES, type Alerts, type Incident } from "../shared/incident";
import { ROLE_PHRASES, isNamed } from "../shared/roles";
import { RoleDecisionButtons, type RoleDecider } from "./RoleConfirm";

/**
 * One bar at the top of the incident page for whatever needs attention right now: a status
 * update that is due, nobody running the incident, or a role this page's person was named for and
 * hasn't confirmed (#37). It shows while the alert holds and is gone the moment it doesn't (the
 * record clears it for every open browser); nothing goes to the feed.
 */
export function AlertBar({
  alerts,
  proposedRoles = {},
  decider,
}: {
  alerts: Alerts;
  proposedRoles?: Incident["proposedRoles"];
  decider?: RoleDecider;
}) {
  const now = useNow(15_000);
  const items: {
    key: string;
    title: string;
    since: string;
    elapsed: string;
    hint: string;
    urgent: boolean;
    actions?: ReactNode;
  }[] = [];

  for (const role of ROLES) {
    const proposal = proposedRoles[role];
    if (!proposal || !decider || !isNamed(proposal.person, decider.name)) continue;
    const minutes = minutesSince(proposal.at, now);
    items.push({
      key: `role-${role}`,
      title: `Are you ${ROLE_PHRASES[role]}?`,
      since: proposal.at,
      elapsed: minutes < 1 ? "just now" : `asked ${formatMinutes(minutes)} ago`,
      hint: "The Guide was told you are. Confirm it, or reject it if that's wrong.",
      urgent: false,
      actions: <RoleDecisionButtons role={role} decider={decider} />,
    });
  }

  if (alerts.statusUpdateDueSince) {
    const minutes = minutesSince(alerts.statusUpdateDueSince, now);
    items.push({
      key: "status-update",
      title: "Status update due",
      since: alerts.statusUpdateDueSince,
      elapsed: minutes < 1 ? "due now" : `${formatMinutes(minutes)} overdue`,
      hint: "Post an update for stakeholders, then tell the Guide it's out.",
      urgent: minutes >= 5,
    });
  }
  if (alerts.noCommanderSince) {
    const minutes = minutesSince(alerts.noCommanderSince, now);
    items.push({
      key: "no-commander",
      title: "No incident commander",
      since: alerts.noCommanderSince,
      elapsed: minutes < 1 ? "just now" : `for ${formatMinutes(minutes)}`,
      hint: proposedRoles.commander
        ? `Waiting for ${proposedRoles.commander.person} to confirm they're running it.`
        : "Tell the Guide who is running this incident.",
      urgent: minutes >= 5,
    });
  }
  if (items.length === 0) return null;

  return (
    <div className="alert-bar" aria-label="Needs attention">
      {items.map((item) => (
        // role="alert" announces each alert once when it appears; the ticking time is left out
        // of what screen readers hear, so it doesn't re-announce every minute.
        <div key={item.key} className={`alert-item${item.urgent ? " urgent" : ""}`} role="alert">
          <span className="alert-dot" aria-hidden="true" />
          <strong className="alert-title">{item.title}</strong>
          <time className="alert-elapsed" dateTime={item.since} aria-hidden="true">
            {item.elapsed}
          </time>
          <span className="alert-hint">{item.hint}</span>
          {item.actions}
        </div>
      ))}
    </div>
  );
}

/** The current time, refreshed every `intervalMs`, so elapsed times keep counting. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function minutesSince(iso: string, now: number): number {
  return Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
}

function formatMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}
