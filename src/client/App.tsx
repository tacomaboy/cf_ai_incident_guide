import { useEffect, useState } from "react";
import { authorName, incidentPath, setAuthorName } from "./api";
import { IncidentPage } from "./IncidentPage";
import { WorkspacePage } from "./WorkspacePage";

/** Two pages, chosen by path: the workspace's incidents, and one incident. */
export function App() {
  const [name, setName] = useState(authorName);
  const id = /^\/incidents\/([A-Za-z0-9_-]{1,64})\/?$/.exec(window.location.pathname)?.[1];
  const requested = new URLSearchParams(window.location.search).get("incident");
  const returnTo = requested && /^[A-Za-z0-9_-]{1,64}$/.test(requested) ? requested : null;

  let redirect: string | undefined;
  if (id && !name) redirect = `/?incident=${encodeURIComponent(id)}`;
  else if (!id && name && returnTo) redirect = incidentPath(returnTo);

  useEffect(() => {
    if (redirect) window.location.replace(redirect);
  }, [redirect]);

  if (redirect) return null;
  if (id && name) return <IncidentPage key={id} id={id} name={name} />;
  return (
    <WorkspacePage
      name={name}
      returningToIncident={Boolean(returnTo)}
      onSaveName={(value) => {
        const saved = setAuthorName(value);
        if (saved) setName(saved);
        return saved;
      }}
    />
  );
}
