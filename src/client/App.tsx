import { useEffect, useState } from "react";
import { authorName, dashboardToken, incidentPath, setAuthorName, setDashboardToken } from "./api";
import { IncidentPage } from "./IncidentPage";
import { WorkspacePage } from "./WorkspacePage";

/** Two pages, chosen by path: the workspace's incidents, and one incident. */
export function App() {
  const [name, setName] = useState(authorName);
  const [sharedDashboard, setSharedDashboard] = useState(dashboardToken);
  const id = /^\/incidents\/([A-Za-z0-9_-]{1,64})\/?$/.exec(window.location.pathname)?.[1];
  const requested = new URLSearchParams(window.location.search).get("incident");
  const returnTo = requested && /^[A-Za-z0-9_-]{1,64}$/.test(requested) ? requested : null;

  let redirect: string | undefined;
  if (id && !name) redirect = `/?incident=${encodeURIComponent(id)}`;
  else if (!id && name && returnTo) redirect = incidentPath(returnTo);

  useEffect(() => {
    setDashboardToken(sharedDashboard);
    if (window.location.pathname !== "/") return;
    const url = new URL(window.location.href);
    if (url.searchParams.has("workspace")) {
      url.searchParams.delete("workspace");
      window.history.replaceState(window.history.state, "", url);
    }
  }, [sharedDashboard]);

  useEffect(() => {
    if (redirect) window.location.replace(redirect);
  }, [redirect]);

  if (redirect) return null;
  if (id && name) return <IncidentPage key={id} id={id} name={name} />;
  return (
    <WorkspacePage
      name={name}
      returningToIncident={Boolean(returnTo)}
      sharedDashboard={sharedDashboard}
      onLeaveDashboard={() => setSharedDashboard(null)}
      onSaveName={(value) => {
        const saved = setAuthorName(value);
        if (saved) setName(saved);
        return saved;
      }}
    />
  );
}
