import { useEffect, useState, type FormEvent } from "react";
import type { PortalMembership as Membership } from "../shared/incident";
import { joinIncident, setWorkEmail, workEmail } from "./api";

type JoinRequest = { email: string; retry: boolean };

const STATUS_LABELS: Record<Membership["status"], string> = {
  pending: "Adding you…",
  joined: "Added",
  account_not_found: "No matching account",
  failed: "Couldn't add you",
};

export function PortalMembership({ incidentId, destinations }: { incidentId: string; destinations: string[] }) {
  const [request, setRequest] = useState<JoinRequest | null>(() => {
    const email = workEmail();
    return email ? { email, retry: false } : null;
  });
  const [draft, setDraft] = useState(request?.email ?? "");
  const [editing, setEditing] = useState(!request);
  const [channels, setChannels] = useState<Membership[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(Boolean(request));

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 5000;

    const check = async (retry: boolean) => {
      const result = await joinIncident(incidentId, request.email, retry, controller.signal);
      if (controller.signal.aborted) return;
      setBusy(false);
      if ("error" in result) {
        setProblem(result.error);
        return;
      }
      setChannels(result.channels);
      if (result.channels.some(({ status }) => status === "pending")) {
        timer = setTimeout(() => void check(false), delay);
        delay = Math.min(delay * 2, 30_000);
      }
    };

    void check(request.retry);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [incidentId, request]);

  const start = (email: string, retry: boolean) => {
    setProblem(null);
    setChannels([]);
    setBusy(true);
    setRequest({ email, retry });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const email = draft.trim();
    if (!email) return;
    setWorkEmail(email);
    setEditing(false);
    start(email, false);
  };

  const canRetry = Boolean(problem) || channels.some(({ status }) => status === "failed" || status === "account_not_found");

  return (
    <section className="alert-item" aria-label="Incident membership">
      {editing ? (
        <form className="role-decision" onSubmit={submit}>
          <label className="name-field">
            Work email
            <input
              type="email"
              autoComplete="email"
              autoFocus={Boolean(request)}
              maxLength={254}
              required
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
          <button type="submit" className="primary small">Join incident</button>
          {request && <button type="button" className="link-button" onClick={() => setEditing(false)}>Cancel</button>}
          <span className="muted">Get updates in {destinations.join(" and ")} for incidents you open.</span>
        </form>
      ) : (
        <>
          <span role="status">
            {busy && "Joining incident…"}
            {!busy && !problem && channels.length === 0 && "No incident channels are connected."}
            {!busy && channels.map(({ label, id, status }, index) => (
              <span key={id}>
                {index > 0 && " · "}{label}: {id === "jira" && status === "joined" ? "Watching" : STATUS_LABELS[status]}
              </span>
            ))}
          </span>
          {canRetry && request && !busy && (
            <button type="button" className="secondary small" onClick={() => start(request.email, true)}>Retry</button>
          )}
          <button
            type="button"
            className="link-button"
            onClick={() => {
              setDraft(request?.email ?? "");
              setEditing(true);
            }}
          >
            Change email
          </button>
          {problem && <span className="role-problem" role="alert">{problem}</span>}
        </>
      )}
    </section>
  );
}
