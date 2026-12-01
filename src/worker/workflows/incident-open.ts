import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import type { IncidentAgent } from "../agents/incident-agent";

export type IncidentOpenParams = {
  incidentId: string;
};

/**
 * Provisions a new incident across systems. Planned steps, each idempotent and retried on
 * its own: record, jira, slack, link, signals, changes, similar (see docs/DESIGN.md).
 *
 * Scaffold only: the steps arrive with #4 and the channel issues.
 */
export class IncidentOpenWorkflow extends AgentWorkflow<IncidentAgent, IncidentOpenParams> {
  async run(event: AgentWorkflowEvent<IncidentOpenParams>, step: AgentWorkflowStep) {
    const { incidentId } = event.payload;
    await step.do("record", async () => ({ incidentId }));
    return { incidentId };
  }
}
