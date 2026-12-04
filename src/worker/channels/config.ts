/**
 * Channel settings. The secrets aren't in wrangler.jsonc, so `wrangler types` doesn't list them:
 * they are read here, each optional (see .dev.vars.example). A channel whose secrets are missing
 * isn't connected.
 */
export type ChannelSettings = {
  /** Comma-separated channels whose simulated stand-ins are on, e.g. "slack,jira" (wrangler.jsonc). */
  SIMULATED_CHANNELS?: string;
  /**
   * The one workspace whose incidents get real Slack and Jira when configured; every
   * other workspace gets the simulated ones. A secret, because a workspace id also authorizes
   * deleting that workspace.
   */
  CHANNELS_WORKSPACE?: string;
  SLACK_BOT_TOKEN?: string;
  SLACK_SIGNING_SECRET?: string;
  /** Comma-separated emails for existing Slack members to invite to each incident. */
  SLACK_RESPONDER_EMAILS?: string;
  JIRA_BASE_URL?: string;
  JIRA_PROJECT_KEY?: string;
  JIRA_EMAIL?: string;
  JIRA_API_TOKEN?: string;
  JIRA_WEBHOOK_SECRET?: string;
  /** The Jira integration user's account id, so its own changes aren't taken as news. */
  JIRA_ACCOUNT_ID?: string;
};

export function channelSettings(env: Env): ChannelSettings {
  return env as unknown as ChannelSettings;
}

/** Whether a channel's simulated stand-in is turned on. */
export function simulates(env: Env, id: string): boolean {
  return (channelSettings(env).SIMULATED_CHANNELS ?? "")
    .split(",")
    .map((name) => name.trim())
    .includes(id);
}
