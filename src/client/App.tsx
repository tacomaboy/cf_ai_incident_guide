import { IncidentPage } from "./IncidentPage";
import { WorkspacePage } from "./WorkspacePage";

/** Two pages, chosen by path: the workspace's incidents, and one incident. */
export function App() {
  const match = /^\/incidents\/([A-Za-z0-9_-]{1,64})\/?$/.exec(window.location.pathname);
  if (match?.[1]) return <IncidentPage key={match[1]} id={match[1]} />;
  return <WorkspacePage />;
}
