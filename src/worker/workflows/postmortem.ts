import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import type { IncidentAgent } from "../agents/incident-agent";

export type PostmortemParams = {
  incidentId: string;
};

/**
 * Turns a resolved incident into a blameless postmortem and publishes it to every channel.
 * Planned steps: snapshot, timeline, analysis, actions, assemble, publish (see docs/DESIGN.md).
 *
 * Scaffold only: the steps arrive with #4.
 */
export class PostmortemWorkflow extends AgentWorkflow<IncidentAgent, PostmortemParams> {
  async run(event: AgentWorkflowEvent<PostmortemParams>, step: AgentWorkflowStep) {
    const { incidentId } = event.payload;
    await step.do("snapshot", async () => ({ incidentId }));
    return { incidentId };
  }
}
