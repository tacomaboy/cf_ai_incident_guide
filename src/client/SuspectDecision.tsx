import { useCallback, useState } from "react";
import type { SuspectedChange } from "../shared/incident";
import type { SuspectDecision } from "../shared/suspects";
import { settleSuspect } from "./api";

/**
 * Confirm as a cause, Rule out and Undo for a change worth a look (#17). Anyone on the incident
 * may decide: the design asks only that a person does, not a particular one.
 */
export type SuspectDecider = {
  /** The change whose decision is on its way to the agent. */
  busy: string | null;
  /** Why the last decision didn't go through, for that change. */
  problem: { url: string; text: string } | null;
  settle: (url: string, decision: SuspectDecision) => void;
};

export function useSuspectDecider(id: string, name: string): SuspectDecider {
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<SuspectDecider["problem"]>(null);
  const settle = useCallback(
    (url: string, decision: SuspectDecision) => {
      setBusy(url);
      setProblem(null);
      // The record arrives over the stream once the agent has applied the decision.
      void settleSuspect(id, url, decision, name.trim())
        .then((failure) => {
          if (failure) setProblem({ url, text: failure });
        })
        .finally(() => setBusy(null));
    },
    [id, name],
  );
  return { busy, problem, settle };
}

export function SuspectDecisionButtons({ change, decider }: { change: SuspectedChange; decider: SuspectDecider }) {
  const busy = decider.busy !== null;
  return (
    <span className="role-decision">
      {change.status === "suspected" ? (
        <>
          <button
            type="button"
            className="primary small"
            disabled={busy}
            aria-label={`Confirm ${change.ref} as a cause`}
            onClick={() => decider.settle(change.url, "confirm")}
          >
            Confirm as a cause
          </button>
          <button
            type="button"
            className="secondary small"
            disabled={busy}
            aria-label={`Rule out ${change.ref}`}
            onClick={() => decider.settle(change.url, "rule_out")}
          >
            Rule out
          </button>
        </>
      ) : (
        <button
          type="button"
          className="secondary small"
          disabled={busy}
          aria-label={`Undo the decision on ${change.ref}`}
          onClick={() => decider.settle(change.url, "reopen")}
        >
          Undo
        </button>
      )}
      {decider.problem?.url === change.url && (
        <span className="role-problem" role="alert">
          {decider.problem.text}
        </span>
      )}
    </span>
  );
}
