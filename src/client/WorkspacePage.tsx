import { useEffect, useState } from "react";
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

export function WorkspacePage() {
  const [incidents, setIncidents] = useState<IncidentSummary[] | null>(null);
  const [error, setError] = useState<boolean>(false);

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
    <main className="workspace">
      <header className="workspace-header">
        <h1>Incident Guide</h1>
        <p className="tagline">An AI teammate for whoever is running the incident.</p>
        <button type="button" className="primary" onClick={() => window.location.assign(incidentPath(newIncidentId()))}>
          New incident
        </button>
      </header>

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
    </main>
  );
}
