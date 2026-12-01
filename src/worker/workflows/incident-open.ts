import { getAgentByName } from "agents";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import { writeTitle } from "../llm/workflow-prompts";
import { TrackedWorkflow } from "./tracked";

export type IncidentOpenParams = {
  incidentId: string;
  workspace: string;
  /** What the reporter first said. */
  description: string;
};

/** Steps whose channel isn't built yet, and the issue that builds it. */
const NOT_CONNECTED = [
  { name: "jira", issue: 16 },
  { name: "slack", issue: 15 },
  { name: "link", issue: 14 },
  { name: "signals", issue: 19 },
  { name: "changes", issue: 17 },
] as const;

/**
 * Provisions a new incident across systems. Each step is idempotent (finds before it creates)
 * and retried on its own, so an outage in one system doesn't leave a half-open incident.
 * See "Opening an incident" in docs/DESIGN.md.
 */
export class IncidentOpenWorkflow extends TrackedWorkflow<IncidentOpenParams> {
  async run(event: AgentWorkflowEvent<IncidentOpenParams>, step: AgentWorkflowStep) {
    const { incidentId, workspace, description } = event.payload;

    const { title } = await this.track(step, "record", async () => {
      const record = await this.agent.recordForWorkflow();
      const title = await writeTitle(this.env, description);
      const team = await getAgentByName(this.env.TeamAgent, workspace);
      const { number } = await team.registerIncident({ id: incidentId, title, openedAt: record.startedAt });
      await this.agent.incidentRegistered({ number, title });
      return { value: { number, title }, detail: `INC-${number}: ${title}` };
    });

    for (const { name, issue } of NOT_CONNECTED) {
      await this.track(step, name, async () => ({
        value: null,
        skipped: true,
        detail: `Not connected yet (#${issue})`,
      }));
    }

    const found = await this.track(step, "similar", async () => {
      const record = await this.agent.recordForWorkflow();
      const team = await getAgentByName(this.env.TeamAgent, workspace);
      const matches = await team.findSimilar({
        id: incidentId,
        text: `${title} ${description}`,
        ...(record.service ? { service: record.service } : {}),
      });
      await this.agent.similarIncidentsFound(matches);
      return {
        value: matches.length,
        detail: matches.length === 0 ? "None found" : matches.map((m) => `INC-${m.number}`).join(", "),
      };
    });

    await step.reportComplete({ similar: found });
  }
}
