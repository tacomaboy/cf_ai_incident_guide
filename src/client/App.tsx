import { useEffect, useState } from "react";
import { IncidentPage } from "./IncidentPage";

type Health = "checking" | "ok" | "unreachable";

const healthClassMap: Record<Health, string> = {
  checking: "status",
  ok: "status status-ok",
  unreachable: "status status-unreachable",
};

function HomePage() {
  const [health, setHealth] = useState<Health>("checking");

  useEffect(() => {
    const controller = new AbortController();

    fetch("/api/health", { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) {
          setHealth("unreachable");
          return;
        }
        const body: { ok: boolean; service: string } = await res.json();
        setHealth(body.ok ? "ok" : "unreachable");
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") {
          return;
        }
        setHealth("unreachable");
      });

    return () => {
      controller.abort();
    };
  }, []);

  return (
    <main>
      <h1>Incident Guide</h1>
      <p>An AI teammate for whoever is running the incident.</p>
      <p className={healthClassMap[health]}>
        {health === "checking" && "Checking the Worker…"}
        {health === "ok" && "Worker: ok"}
        {health === "unreachable" && "Worker: unreachable"}
      </p>
      <button
        type="button"
        onClick={() => window.location.assign("/incidents/" + crypto.randomUUID().slice(0, 8))}
      >
        Open a test incident
      </button>
    </main>
  );
}

export function App() {
  const match = /^\/incidents\/([A-Za-z0-9_-]{1,64})$/.exec(window.location.pathname);

  if (match) {
    return <IncidentPage id={match[1]} />;
  }

  return <HomePage />;
}
