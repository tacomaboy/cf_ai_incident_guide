import { useEffect, useState, type FormEvent } from "react";
import { isNamed } from "../shared/roles";
import { dashboardPath, deleteWorkspace, formatDateTime, workspaceId, newIncidentId, incidentPath, teamPath, workspaceShareUrl } from "./api";
import type { IncidentSummary, TeamSnapshot } from "./api";

const DASHBOARD_POLL_MS = 5000;
const DASHBOARD_TIMEOUT_MS = 10000;

function ShareWorkspace() {
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [fallback, setFallback] = useState<string>();
  const [error, setError] = useState(false);

  const copy = async () => {
    setBusy(true);
    setError(false);
    setCopied(false);
    try {
      const url = await workspaceShareUrl();
      try {
        await navigator.clipboard.writeText(url);
        setCopied(true);
        setFallback(undefined);
      } catch {
        setFallback(url);
      }
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="workspace-share">
      <button type="button" className="secondary" disabled={busy} onClick={() => void copy()}>
        {busy ? "Creating link…" : copied ? "Workspace link copied" : "Copy workspace link"}
      </button>
      {fallback && (
        <input aria-label="Workspace link" readOnly value={fallback} onFocus={(event) => event.currentTarget.select()} />
      )}
      {error && <p className="job-error" role="alert">Couldn't create a workspace link. Try again.</p>}
    </div>
  );
}

function DeleteWorkspace() {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <div className="danger-zone">
      <button
        type="button"
        className="danger"
        disabled={busy}
        onClick={async () => {
          if (!window.confirm("Delete this workspace? Every incident in it, with its conversation and postmortem, is removed, and this can't be undone.")) return;
          setBusy(true);
          const failure = await deleteWorkspace();
          if (failure) {
            setProblem(failure);
            setBusy(false);
          } else {
            window.location.reload();
          }
        }}
      >
        {busy ? "Deleting…" : "Delete workspace and all its incidents"}
      </button>
      {problem && <p className="job-error">{problem}</p>}
    </div>
  );
}

type WorkspaceProfile = {
  name: string;
  email: string;
  onSaveProfile: (name: string, email: string) => boolean;
};

type WorkspaceSelection = {
  sharedDashboard: string | null;
  onLeaveDashboard: () => void;
};

function WorkspaceProfileForm({
  name,
  email,
  onSaveProfile,
  onClose,
  returningToIncident,
}: WorkspaceProfile & { onClose?: () => void; returningToIncident?: boolean }) {
  const [draftName, setDraftName] = useState(name);
  const [draftEmail, setDraftEmail] = useState(email);
  const [problem, setProblem] = useState<string | null>(null);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!onSaveProfile(draftName, draftEmail)) {
      setProblem("Enter a name to continue.");
      return;
    }
    onClose?.();
  };

  return (
    <form className="workspace-profile-form" onSubmit={submit}>
      {returningToIncident && <p className="muted">Set your profile to open the shared incident.</p>}
      <label htmlFor="workspace-name">Display name</label>
      <input
        id="workspace-name"
        autoComplete="name"
        autoFocus
        maxLength={40}
        required
        value={draftName}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? "workspace-name-error" : undefined}
        onChange={(event) => {
          setDraftName(event.target.value);
          setProblem(null);
        }}
      />
      {problem && <p id="workspace-name-error" className="job-error" role="alert">{problem}</p>}
      <label htmlFor="workspace-email">Work email <span className="muted">(optional)</span></label>
      <input
        id="workspace-email"
        type="email"
        autoComplete="email"
        maxLength={254}
        pattern={String.raw`[^@\s]+@[^@\s]+\.[^@\s]+`}
        aria-describedby="workspace-email-help"
        value={draftEmail}
        onChange={(event) => setDraftEmail(event.target.value)}
      />
      <p id="workspace-email-help" className="muted">Use your work email to join Slack channels and watch Jira issues for incidents you open.</p>
      <div className="workspace-profile-actions">
        <button type="submit" className="primary">{onClose ? "Save profile" : "Continue"}</button>
        {onClose && <button type="button" className="secondary" onClick={onClose}>Cancel</button>}
      </div>
    </form>
  );
}

export function WorkspacePage({
  name,
  email,
  onSaveProfile,
  sharedDashboard,
  onLeaveDashboard,
  returningToIncident,
}: WorkspaceProfile & WorkspaceSelection & { returningToIncident?: boolean }) {
  return (
    <main className="workspace">
      <header className="workspace-header">
        <h1>Incident Guide</h1>
        <p className="tagline">An AI teammate for whoever is running the incident.</p>
        {name && !sharedDashboard && (
          <button type="button" className="primary" onClick={() => window.location.assign(incidentPath(newIncidentId()))}>
            New incident
          </button>
        )}
      </header>

      {name ? (
        <WorkspaceDashboard
          key={sharedDashboard ?? "personal"}
          name={name}
          email={email}
          onSaveProfile={onSaveProfile}
          sharedDashboard={sharedDashboard}
          onLeaveDashboard={onLeaveDashboard}
        />
      ) : (
        <section className="workspace-identity" aria-label="Set your profile">
          <WorkspaceProfileForm name="" email={email} onSaveProfile={onSaveProfile} returningToIncident={returningToIncident} />
        </section>
      )}
    </main>
  );
}

function WorkspaceDashboard({ name, email, onSaveProfile, sharedDashboard, onLeaveDashboard }: WorkspaceProfile & WorkspaceSelection) {
  const [incidents, setIncidents] = useState<IncidentSummary[] | null>(null);
  const [error, setError] = useState<string>();
  const [editingProfile, setEditingProfile] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    const path = sharedDashboard ? dashboardPath(sharedDashboard) : teamPath(workspaceId());
    let loading = false;

    const refresh = async () => {
      if (loading) return;
      loading = true;
      try {
        const res = await fetch(path, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(DASHBOARD_TIMEOUT_MS)]),
          cache: "no-store",
        });
        if (signal.aborted) return;
        if (res.status === 404 && sharedDashboard) {
          setIncidents(null);
          setError("This shared workspace link is unavailable.");
          window.clearInterval(timer);
          return;
        }
        if (!res.ok) throw new Error("Failed to fetch incidents");
        const data = (await res.json()) as TeamSnapshot;
        if (signal.aborted) return;
        setIncidents(data.incidents);
        setError(undefined);
      } catch {
        if (!signal.aborted) setError("Couldn't refresh this workspace's incidents. Retrying…");
      } finally {
        loading = false;
      }
    };

    const timer = window.setInterval(refresh, DASHBOARD_POLL_MS);
    void refresh();
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [sharedDashboard]);

  const loading = incidents === null && !error;
  const empty = incidents !== null && incidents.length === 0;
  const callouts = incidents?.filter((incident) =>
    !incident.resolvedAt && incident.requestedResponders?.some((person) => isNamed(person, name)),
  ) ?? [];

  return (
    <>
      <section className="workspace-identity" aria-label="Your profile">
        {editingProfile ? (
          <WorkspaceProfileForm name={name} email={email} onSaveProfile={onSaveProfile} onClose={() => setEditingProfile(false)} />
        ) : (
          <div className="workspace-identity-summary">
            <div className="workspace-profile-details">
              <span><span className="muted">Posting as </span><strong>{name}</strong></span>
              {email && <span><span className="muted">Work email </span>{email}</span>}
            </div>
            <button type="button" className="link-button" onClick={() => setEditingProfile(true)}>Edit profile</button>
          </div>
        )}
      </section>

      <div className="workspace-callouts" aria-live="assertive">
        {callouts.map((incident) => (
          <div className="workspace-callout" key={incident.id}>
            <p><strong>You've been called to join INC-{incident.number}.</strong> {incident.title}</p>
            <a href={incidentPath(incident.id)}>Join incident</a>
          </div>
        ))}
      </div>

      <section className="incident-list">
        <h2 className="section-title">{sharedDashboard ? "Shared workspace incidents" : "Incidents"}</h2>
        {loading && <p className="muted">Loading…</p>}
        {error && <p className="empty" role="status">{error}</p>}
        {empty && <p className="empty">{sharedDashboard ? "No incidents yet." : "No incidents yet. Start one, describe what's happening, and the Guide opens it."}</p>}
        {incidents && incidents.length > 0 && (
          <ul>
            {incidents.map((i) => (
              <li key={i.id}>
                <a className="incident-row" href={incidentPath(i.id)}>
                  <span className="key">INC-{i.number}</span>
                  <span className="title">{i.title || "Untitled incident"}</span>
                  <span className={"badge sev-" + (i.severity ? i.severity.toLowerCase() : "none")}>
                    {i.severity ?? "–"}
                  </span>
                  <span className={i.resolvedAt ? "badge status-resolved" : "badge status-open"}>
                    {i.resolvedAt ? "Resolved" : "Open"}
                  </span>
                  <time className="when" dateTime={i.openedAt}>{formatDateTime(i.openedAt)}</time>
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>

      <footer className="workspace-footer muted">
        {sharedDashboard ? (
          <button type="button" className="secondary" onClick={onLeaveDashboard}>Back to my workspace</button>
        ) : (
          <>
            <ShareWorkspace />
            <DeleteWorkspace />
          </>
        )}
      </footer>
    </>
  );
}
