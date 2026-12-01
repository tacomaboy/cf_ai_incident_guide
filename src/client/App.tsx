import { useEffect, useState } from "react";

type Health = "checking" | "ok" | "unreachable";

const healthClassMap: Record<Health, string> = {
  checking: "status",
  ok: "status status-ok",
  unreachable: "status status-unreachable",
};

export function App() {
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
      <p>
        The chat and live incident panel arrive with issue{" "}
        <a
          href="https://github.com/tacomaboy/cf_ai_incident_guide/issues/5"
          target="_blank"
          rel="noreferrer"
        >
          #5
        </a>
        .
      </p>
    </main>
  );
}
