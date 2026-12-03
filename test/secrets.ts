/**
 * Made-up channel secrets for the Workers tests: vitest.config.ts binds them, and the tests sign
 * webhooks with them. Not real credentials.
 */
export const TEST_CHANNEL_SECRETS = {
  CHANNELS_WORKSPACE: "test-channels-workspace",
  SLACK_SIGNING_SECRET: "test-slack-signing-secret",
  JIRA_WEBHOOK_SECRET: "test-jira-webhook-secret",
  JIRA_ACCOUNT_ID: "test-guide-account",
};
