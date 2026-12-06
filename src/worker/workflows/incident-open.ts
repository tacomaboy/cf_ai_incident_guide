import { getAgentByName } from "agents";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import type { Incident } from "../../shared/incident";
import { channelsFor } from "../channels/registry";
import { writeTitle } from "../llm/workflow-prompts";
import { errorMessage, TrackedWorkflow } from "./tracked";

export type IncidentOpenParams = {
  incidentId: string;
  workspace: string;
  /** What the reporter first said. */
  description: string;
  /** Absolute link to the web incident, when supplied by the request that opened it. */
  webUrl?: string;
};

/**
 * Provisions a new incident across systems. Each step is idempotent (finds before it creates)
 * and retried on its own, so an outage in one system doesn't leave a half-open incident.
 * See "Opening an incident" in docs/DESIGN.md.
 */
export class IncidentOpenWorkflow extends TrackedWorkflow<IncidentOpenParams> {
  async run(event: AgentWorkflowEvent<IncidentOpenParams>, step: AgentWorkflowStep) {
    const { incidentId, workspace, description, webUrl } = event.payload;

    const { title } = await this.track(step, "record", async () => {
      const record = await this.agent.recordForWorkflow();
      if (record.number > 0) {
        return { value: { number: record.number, title: record.title }, detail: `INC-${record.number}: ${record.title}` };
      }
      const title = await writeTitle(this.env, description);
      const team = await getAgentByName(this.env.TeamAgent, workspace);
      const { number } = await team.registerIncident({ id: incidentId, title, openedAt: record.startedAt });
      await this.agent.incidentRegistered({ number, title });
      return { value: { number, title }, detail: `INC-${number}: ${title}` };
    });

    // One step per channel that provisions something (a Jira ticket, a Slack channel), named by the
    // channel, from the registry: adding a channel adds its step here.
    const opened = await this.agent.recordForWorkflow();
    const provisioned: { links: Partial<Incident["links"]>; routes: string[] }[] = [];
    const registerRoutes = async (routes: string[]) => {
      const team = await getAgentByName(this.env.TeamAgent, workspace);
      await team.addRoutes(incidentId, routes);
    };
    for (const channel of channelsFor(this.env, opened)) {
      const provision = channel.provision;
      if (!provision) continue;
      provisioned.push(
        await this.track(step, channel.id, async () => {
          const record = await this.agent.recordForWorkflow();
          const links = Object.assign({}, record.links, ...provisioned.map((made) => made.links)) as Incident["links"];
          const made = await provision.run({ ...record, links }, {
            description,
            ...(webUrl ? { webUrl } : {}),
            registerRoutes,
            recordLinks: (links) => this.agent.channelsLinked(links),
          });
          // A working destination can receive its queued updates while the next one provisions.
          if (made.links && Object.keys(made.links).length > 0) await this.agent.channelsLinked(made.links);
          return {
            value: { links: made.links ?? {}, routes: made.routes ?? [] },
            detail: made.detail,
            ...(made.skipped ? { skipped: true } : {}),
          };
        }),
      );
    }

    // Links go into the record (each channel then hears about the others through the outbox), and
    // routing keys into the workspace's table, so the channels' webhooks find this incident.
    await this.track(step, "link", async () => {
      const links = Object.assign({}, ...provisioned.map((made) => made.links)) as Partial<Incident["links"]>;
      const routes = provisioned.flatMap((made) => made.routes);
      if (Object.keys(links).length === 0 && routes.length === 0) {
        return { value: null, skipped: true, detail: "Nothing to link: no channel is connected" };
      }
      if (routes.length > 0) await registerRoutes(routes);
      await this.agent.channelsLinked(links);
      const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
      return {
        value: null,
        detail: `${count(Object.keys(links).length, "link")} in the record; ${count(routes.length, "channel")} routed here`,
      };
    });

    // A first look at the Cloudflare metrics (#19), before `changes`, so the scan is anchored at
    // the onset it finds. The agent runs the check (it waits for the first turn to record the
    // service), like the scan below. Cloudflare trouble never fails the opening; a later check
    // turns a skipped step to done.
    await this.track(step, "signals", async () => {
      try {
        const opening = await this.agent.signalsForOpening();
        return { value: opening.found, detail: opening.detail, skipped: opening.skipped };
      } catch (error) {
        console.warn("metrics check failed", errorMessage(error));
        return { value: 0, skipped: true, detail: "Couldn't read the Cloudflare metrics; ask the Guide to check again" };
      }
    });

    // Recent changes (#17). The agent runs the scan (it waits for the first turn to record the
    // service), so this step does almost no work of its own: Workers Free gives a step 10 ms of
    // CPU. GitHub trouble never fails the opening, so `similar` always runs.
    await this.track(step, "changes", async () => {
      try {
        const opening = await this.agent.changesForOpening();
        return { value: opening.found, detail: opening.detail, skipped: opening.skipped };
      } catch (error) {
        console.warn("change check failed", errorMessage(error));
        return { value: 0, skipped: true, detail: "Couldn't check recent changes; ask the Guide to check again" };
      }
    });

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
