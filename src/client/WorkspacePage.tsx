import { useEffect, useState, type FormEvent } from "react";
import { deleteWorkspace, formatDateTime, workspaceId, newIncidentId, incidentPath, teamPath } from "./api";
import type { IncidentSummary, TeamSnapshot } from "./api";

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
  onSaveName: (name: string) => string | undefined;
};

function WorkspaceNameForm({
  name,
  onSaveName,
  onClose,
  returningToIncident,
}: WorkspaceProfile & { onClose?: () => void; returningToIncident?: boolean }) {
  const [draft, setDraft] = useState(name);
  const [problem, setProblem] = useState<string | null>(null);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!onSaveName(draft)) {
      setProblem("Enter a name to continue.");
      return;
    }
    onClose?.();
  };

  return (
    <form className="workspace-name-form" onSubmit={submit}>
      {returningToIncident && <p className="muted">Enter your name to open the shared incident.</p>}
      <label htmlFor="workspace-name">Display name</label>
      <div className="workspace-name-actions">
        <input
          id="workspace-name"
          autoComplete="name"
          autoFocus
          maxLength={40}
          required
          value={draft}
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? "workspace-name-error" : undefined}
          onChange={(event) => {
            setDraft(event.target.value);
            setProblem(null);
          }}
        />
        <button type="submit" className="primary">{onClose ? "Save name" : "Continue"}</button>
        {onClose && <button type="button" className="secondary" onClick={onClose}>Cancel</button>}
      </div>
      {problem && <p id="workspace-name-error" className="job-error" role="alert">{problem}</p>}
    </form>
  );
}

export function WorkspacePage({ name, onSaveName, returningToIncident }: WorkspaceProfile & { returningToIncident?: boolean }) {
  return (
    <main className="workspace">
      <header className="workspace-header">
        <h1>Incident Guide</h1>
        <p className="tagline">An AI teammate for whoever is running the incident.</p>
        {name && (
          <button type="button" className="primary" onClick={() => window.location.assign(incidentPath(newIncidentId()))}>
            New incident
          </button>
        )}
      </header>

      {name ? (
        <WorkspaceDashboard name={name} onSaveName={onSaveName} />
      ) : (
        <section className="workspace-identity" aria-label="Set your display name">
          <WorkspaceNameForm name="" onSaveName={onSaveName} returningToIncident={returningToIncident} />
        </section>
      )}
    </main>
  );
}

function WorkspaceDashboard({ name, onSaveName }: WorkspaceProfile) {
  const [incidents, setIncidents] = useState<IncidentSummary[] | null>(null);
  const [error, setError] = useState<boolean>(false);
  const [editingName, setEditingName] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;

    (async () => {
      try {
        const res = await fetch(teamPath(workspaceId()), { signal });
        if (!res.ok) throw new Error("Failed to fetch incidents");
        const data = (await res.json()) as TeamSnapshot;
        setIncidents(data.incidents);
      } catch (e) {
        if (e instanceof Error && e.name === "AbortError") return;
        setError(true);
      }
    })();

    return () => controller.abort();
  }, []);

  const loading = incidents === null && !error;
  const empty = incidents !== null && incidents.length === 0;

  return (
    <>
      <section className="workspace-identity" aria-label="Your display name">
        {editingName ? (
          <WorkspaceNameForm name={name} onSaveName={onSaveName} onClose={() => setEditingName(false)} />
        ) : (
          <div className="workspace-identity-summary">
            <span><span className="muted">Posting as </span><strong>{name}</strong></span>
            <button type="button" className="link-button" onClick={() => setEditingName(true)}>Change name</button>
          </div>
        )}
      </section>

      <section className="incident-list">
        <h2 className="section-title">Incidents</h2>
        {loading && <p className="muted">Loading…</p>}
        {error && <p className="empty">Couldn't load this workspace's incidents.</p>}
        {empty && <p className="empty">No incidents yet. Start one, describe what's happening, and the Guide opens it.</p>}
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
        <p>Incidents are kept for this browser's workspace. Share an incident's link to bring others in.</p>
        <DeleteWorkspace />
      </footer>
    </>
  );
}
