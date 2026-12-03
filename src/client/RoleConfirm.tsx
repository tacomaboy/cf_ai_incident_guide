import { useCallback, useState } from "react";
import type { Role } from "../shared/incident";
import { settleRole } from "./api";

/**
 * Confirm and Reject for a role the Guide proposed (#37). Only the person it names gets the
 * buttons: the page whose "Posting as" name matches (see isNamed in src/shared/roles.ts).
 */
export type RoleDecider = {
  /** This page's "Posting as" name. */
  name: string;
  /** The role whose decision is on its way to the agent. */
  busy: Role | null;
  /** Why the last decision didn't go through, for that role. */
  problem: { role: Role; text: string } | null;
  settle: (role: Role, accept: boolean) => void;
};

export function useRoleDecider(id: string, name: string): RoleDecider {
  const [busy, setBusy] = useState<Role | null>(null);
  const [problem, setProblem] = useState<RoleDecider["problem"]>(null);
  const settle = useCallback(
    (role: Role, accept: boolean) => {
      setBusy(role);
      setProblem(null);
      // The record arrives over the stream once the agent has applied the decision.
      void settleRole(id, role, accept ? "confirm" : "reject", name.trim())
        .then((failure) => {
          if (failure) setProblem({ role, text: failure });
        })
        .finally(() => setBusy(null));
    },
    [id, name],
  );
  return { name, busy, problem, settle };
}

export function RoleDecisionButtons({ role, decider }: { role: Role; decider: RoleDecider }) {
  const busy = decider.busy !== null;
  return (
    <span className="role-decision">
      <button type="button" className="primary small" disabled={busy} onClick={() => decider.settle(role, true)}>
        Confirm
      </button>
      <button type="button" className="secondary small" disabled={busy} onClick={() => decider.settle(role, false)}>
        Reject
      </button>
      {decider.problem?.role === role && (
        <span className="role-problem" role="alert">
          {decider.problem.text}
        </span>
      )}
    </span>
  );
}
