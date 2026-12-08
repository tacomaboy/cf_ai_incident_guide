import { getAgentByName } from "agents";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import type { Incident } from "../../shared/incident";
import { proposeActions, writeAnalysis } from "../llm/workflow-prompts";
import { assemblePostmortem, responseTimes } from "./postmortem-doc";
import { errorMessage, TrackedWorkflow } from "./tracked";

export type PostmortemParams = {
  incidentId: string;
};

/**
 * Turns a resolved incident into a blameless postmortem and publishes it. Time to detect and
 * time to mitigate are computed in code, never by the model. See "The postmortem" in docs/DESIGN.md.
 */
export class PostmortemWorkflow extends TrackedWorkflow<PostmortemParams> {
  async run(_event: AgentWorkflowEvent<PostmortemParams>, step: AgentWorkflowStep) {
    // The record, after one final read of the impact from the Cloudflare metrics (#19). That read
    // never fails the postmortem: without it the draft keeps the impact the watch last measured.
    const incident = await this.track<Incident>(step, "snapshot", async () => {
      const record = await this.agent.impactForPostmortem().catch(async (error: unknown) => {
        console.warn("the final impact read failed", errorMessage(error));
        return this.agent.recordForWorkflow();
      });
      return { value: record, detail: `${record.timeline.length} timeline entries` };
    });

    const times = await this.track(step, "timeline", async () => {
      const value = responseTimes(incident);
      const minutes = (n: number | undefined) => (n === undefined ? "not recorded" : `${n} min`);
      const parts = [`time to detect ${minutes(value.minutesToDetect)}`];
      if (value.mitigated) parts.push(`time to mitigate ${minutes(value.minutesToMitigate)}`);
      return { value, detail: parts.join(", ") };
    });

    const analysis = await this.track(step, "analysis", async () => ({
      value: await writeAnalysis(this.env, incident, times),
    }));

    const actionItems = await this.track(step, "actions", async () => {
      const value = await proposeActions(this.env, incident, analysis);
      const added = value.length - incident.actionItems.length;
      return { value, detail: `${value.length} in all, ${added} suggested` };
    });

    const markdown = await this.track(step, "assemble", async () => ({
      value: assemblePostmortem(incident, times, analysis, actionItems),
    }));

    await this.track(step, "publish", async () => {
      await this.agent.postmortemReady({ markdown, actionItems });
      if (incident.workspace) {
        const team = await getAgentByName(this.env.TeamAgent, incident.workspace);
        await team.incidentResolved({
          id: incident.id,
          title: incident.title,
          ...(incident.service ? { service: incident.service } : {}),
          severity: incident.severity,
          openedAt: incident.startedAt,
          resolvedAt: incident.resolvedAt ?? new Date().toISOString(),
          summary: summaryOf(analysis),
          openActionItems: actionItems.filter((item) => !item.done).map((item) => item.text),
        });
      }
      return { value: null, detail: "Saved to the incident record" };
    });

    await step.reportComplete();
  }
}

/** The Summary section's text, for the workspace's index of past incidents. */
function summaryOf(analysis: string): string {
  const match = /##\s*Summary\s*\n([\s\S]*?)(?=\n##\s|$)/i.exec(analysis);
  return (match?.[1] ?? analysis).replace(/\s+/g, " ").trim().slice(0, 600);
}
