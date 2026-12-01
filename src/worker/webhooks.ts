/**
 * Inbound webhooks from Slack and Jira.
 *
 * Stubs for now. The real handlers verify the signature (Slack signing secret, Jira
 * webhook secret), acknowledge at once and route each event to its incident's agent:
 * see "Channels" in docs/DESIGN.md and issues #14, #15 and #16.
 */

export function handleSlackWebhook(request: Request): Response {
  return notImplemented(request, "Slack", 15);
}

export function handleJiraWebhook(request: Request): Response {
  return notImplemented(request, "Jira", 16);
}

function notImplemented(request: Request, channel: string, issue: number): Response {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  }
  return Response.json(
    {
      ok: false,
      error: `${channel} webhooks are not handled yet`,
      issue: `https://github.com/tacomaboy/cf_ai_incident_guide/issues/${issue}`,
    },
    { status: 501 },
  );
}
