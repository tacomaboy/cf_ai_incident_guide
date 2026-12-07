import { useCallback, useState } from "react";
import { settlePending, type PendingDecision } from "./api";

export type PendingDecider = {
  /** The change whose decision is on its way to the agent. */
  busy: string | null;
  /** Why the last decision didn't go through, for that change. */
  problem: { id: string; text: string } | null;
  settle: (id: string, decision: PendingDecision) => void;
};

export function usePendingDecider(incidentId: string, name: string): PendingDecider {
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<PendingDecider["problem"]>(null);
  const settle = useCallback(
    (id: string, decision: PendingDecision) => {
      setBusy(id);
      setProblem(null);
      // The record arrives over the stream once the agent has applied the decision.
      void settlePending(incidentId, id, decision, name.trim())
        .then((failure) => {
          if (failure) setProblem({ id, text: failure });
        })
        .finally(() => setBusy(null));
    },
    [incidentId, name],
  );
  return { busy, problem, settle };
}

export function PendingDecisionButtons({ id, decider }: { id: string; decider: PendingDecider }) {
  const busy = decider.busy !== null;
  return (
    <span className="role-decision">
      <button type="button" className="primary small" disabled={busy} onClick={() => decider.settle(id, "confirm")}>
        Confirm
      </button>
      <button type="button" className="secondary small" disabled={busy} onClick={() => decider.settle(id, "dismiss")}>
        Dismiss
      </button>
      {decider.problem?.id === id && (
        <span className="role-problem" role="alert">
          {decider.problem.text}
        </span>
      )}
    </span>
  );
}
