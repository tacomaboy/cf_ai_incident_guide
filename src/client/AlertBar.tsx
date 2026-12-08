import { useEffect, useState, type ReactNode } from "react";
import { ROLES, type Alerts, type ChannelHealth, type Incident, type Source } from "../shared/incident";
import { ROLE_PHRASES, isNamed } from "../shared/roles";
import { retryChannel } from "./api";
import { PendingDecisionButtons, type PendingDecider } from "./PendingDecision";
import { RoleDecisionButtons, type RoleDecider } from "./RoleConfirm";

const PENDING_LOCATIONS: Record<Source, string> = {
  web: "in the chat",
  slack: "in Slack",
  jira: "in Jira",
  github: "in GitHub",
  cloudflare: "in Cloudflare",
  guide: "from the Guide",
};

/**
 * One bar at the top of the incident page for whatever needs attention right now: a status
 * update that is due, nobody running the incident, a role or record change waiting for confirmation,
 * or a channel that stopped taking updates. The record clears each alert for every open browser.
 */
export function AlertBar({
  incidentId,
  alerts,
  proposedRoles = {},
  pendingChanges = [],
  channels = [],
  decider,
  pendingDecider,
}: {
  incidentId: string;
  alerts: Alerts;
  proposedRoles?: Incident["proposedRoles"];
  pendingChanges?: Incident["pendingChanges"];
  channels?: ChannelHealth[];
  decider?: RoleDecider;
  pendingDecider?: PendingDecider;
}) {
  const now = useNow(15_000);
  const items: {
    key: string;
    title: string;
    since?: string;
    elapsed?: string;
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

  for (const change of pendingChanges) {
    const minutes = minutesSince(change.at, now);
    const message = change.author ? `${change.author}'s message` : "a message";
    items.push({
      key: `pending-${change.id}`,
      title: `${change.summary}?`,
      since: change.at,
      elapsed: minutes < 1 ? "just now" : `said ${formatMinutes(minutes)} ago`,
      hint: `From ${message} ${PENDING_LOCATIONS[change.source]}. Confirm to make this change.`,
      urgent: false,
      actions: pendingDecider && <PendingDecisionButtons id={change.id} decider={pendingDecider} />,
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
  for (const channel of channels) {
    if (!channel.parked) continue;
    const waiting = channel.waiting === 1 ? "1 update is" : `${channel.waiting} updates are`;
    items.push({
      key: `channel-${channel.id}`,
      title: `${channel.label} out of sync`,
      hint: `${waiting} waiting: sending stopped after repeated failures${channel.lastError ? ` (${channel.lastError})` : ""}.`,
      urgent: false,
      actions: <RetryButton incidentId={incidentId} channel={channel} />,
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
          {item.since && (
            <time className="alert-elapsed" dateTime={item.since} aria-hidden="true">
              {item.elapsed}
            </time>
          )}
          <span className="alert-hint">{item.hint}</span>
          {item.actions}
        </div>
      ))}
    </div>
  );
}

/** Sends a parked channel's waiting updates again, oldest first. */
function RetryButton({ incidentId, channel }: { incidentId: string; channel: ChannelHealth }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const retry = async () => {
    setBusy(true);
    setProblem(null);
    // On success the bar clears itself: the agent sends the record once the channel is unparked.
    const error = await retryChannel(incidentId, channel.id);
    setBusy(false);
    setProblem(error);
  };
  return (
    <span className="role-decision">
      <button type="button" className="primary small" disabled={busy} onClick={retry}>
        {busy ? "Retrying…" : "Retry"}
      </button>
      {problem && (
        <span className="role-problem" role="alert">
          {problem}
        </span>
      )}
    </span>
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
