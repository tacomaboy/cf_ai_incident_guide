import type { Incident } from "../../shared/incident";
import { jira } from "./jira";
import { slack } from "./slack";
import type { ChannelAdapter, ChannelDefinition, ChannelServices, InboundAdapter } from "./types";

/**
 * Every channel the Guide knows (#14). Adding one, such as email, means writing its adapter and
 * listing it here: the agent, the Workflows and the web app pick it up from this list. The order
 * is the order of IncidentOpenWorkflow's provisioning steps.
 */
const definitions: ChannelDefinition[] = [jira, slack];

/** Adds a channel at run time; returns a function that removes it. For tests. */
export function registerChannel(definition: ChannelDefinition): () => void {
  definitions.push(definition);
  return () => {
    const index = definitions.indexOf(definition);
    if (index >= 0) definitions.splice(index, 1);
  };
}

/** The channels this incident gets, each with the services the agent gives it. */
export function channelsFor(
  env: Env,
  incident: Incident,
  servicesFor: (channel: string) => ChannelServices = () => NO_SERVICES,
): ChannelAdapter[] {
  return definitions.flatMap((definition) => {
    const adapter = definition.outbound(env, incident, servicesFor(definition.id));
    return adapter ? [adapter] : [];
  });
}

/** The webhook receiver at /webhooks/<id>, or null if there is no such channel or it isn't connected. */
export function inboundFor(env: Env, id: string): InboundAdapter | null {
  return definitions.find((definition) => definition.id === id)?.inbound?.(env) ?? null;
}

const NO_SERVICES: ChannelServices = { post: () => {} };
