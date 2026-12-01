# Incident Guide

> An AI teammate for whoever is running an outage, working across Slack, Jira, GitHub, Cloudflare dashboards and the web. Built on Cloudflare Workers AI, Agents and Workflows for Cloudflare's AI application assignment.

Opening an incident sets up the room: a Jira ticket and a dedicated Slack channel, linked to each other and to a live web view. The Guide listens to the Slack channel and the web chat and keeps one structured record (severity, status, roles, impact, timeline, action items), then keeps Slack, Jira and the web view in step as the incident moves. It reads the service's Cloudflare analytics and logs to pin down what is failing and exactly when it started, checks GitHub and the Cloudflare audit log for changes that line up with that moment, reminds the channel when a status update is due, and, once the incident is resolved, a durable Workflow drafts a blameless postmortem. It also remembers past incidents, so it can tell you when this one looks familiar.

**Status:** the Worker, both agents and both Workflows are scaffolded and run locally; the features are being built. See the [design doc](docs/DESIGN.md); work is tracked in [GitHub Issues](https://github.com/tacomaboy/cf_ai_incident_guide/issues).

## How it meets the assignment

| Component | How Incident Guide covers it | Status |
|---|---|---|
| LLM | Llama 3.3 70B on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`): chat, turning conversation into record updates, explaining suspected changes, writing the postmortem | In progress: chat replies stream from Llama 3.3 and update the record through eight validated tools; suspected changes and the postmortem come later ([#3](https://github.com/tacomaboy/cf_ai_incident_guide/issues/3)) |
| Workflow / coordination | An `IncidentAgent` Durable Object per incident (Agents SDK) with an outbox that keeps every channel in step; `IncidentOpenWorkflow` and `PostmortemWorkflow` (Workflows) for multi-step work across Slack, Jira and GitHub | Scaffolded: agent and Workflow classes and bindings exist, no behavior yet ([#4](https://github.com/tacomaboy/cf_ai_incident_guide/issues/4)) |
| User input (chat or voice) | Web chat beside a live incident panel (HTTP in, SSE streaming out), and the incident's own Slack channel | In progress: a temporary test page chats with an incident over HTTP and SSE; the real UI is next ([#5](https://github.com/tacomaboy/cf_ai_incident_guide/issues/5)) |
| Memory or state | Incident record, activity feed and outbox per incident in the agent's SQLite storage; a `TeamAgent` per workspace holds routing, past incidents and their learnings | Scaffolded: both agents keep their state in SQLite-backed Durable Objects ([#6](https://github.com/tacomaboy/cf_ai_incident_guide/issues/6)) |

## Running it

**Deployed app:** not deployed yet ([#7](https://github.com/tacomaboy/cf_ai_incident_guide/issues/7)).

**Locally.** You need Node.js 20 or newer and a Cloudflare account. Workers AI always runs on Cloudflare, even in local development, so sign Wrangler in once; model calls are billed to that account.

```sh
npm install
npx wrangler login
npm run dev
```

Then open http://localhost:5173 and choose **Open a test incident** to chat with the Guide: tell it what's happening ("Checkout API is throwing 5xx since 14:05. I'm IC.") and watch the record beside the chat fill in. The Worker, both agents and both Workflows run locally in `workerd` through the Cloudflare Vite plugin.

The Slack, Jira, GitHub and Cloudflare integrations are optional. Their secrets are listed by name in [`.dev.vars.example`](.dev.vars.example): copy it to `.dev.vars` for local development, and use `npx wrangler secret put NAME` in production.

| Script | Does |
|---|---|
| `npm run dev` | Vite dev server with the Worker running in `workerd` |
| `npm run build` | Builds the React app and the Worker into `dist/` |
| `npm run typecheck` | Type-checks the app, the Worker and the Vite config |
| `npm run types` | Regenerates `worker-configuration.d.ts` after a binding changes in `wrangler.jsonc` |
| `npm run deploy` | Builds and deploys to Cloudflare |

### Project layout

The project is hand-built on the Agents SDK rather than generated from Cloudflare's `agents-starter` template: the starter's chat runs over WebSockets (`useAgentChat`), while this app uses plain HTTP in and Server-Sent Events out (see [Web app transport](docs/DESIGN.md#web-app-transport-http-in-sse-out)).

| Path | What it is |
|---|---|
| `src/worker/index.ts` | Worker entry: health check, webhook routes, and `routeAgentRequest` for the agents |
| `src/worker/agents/` | `IncidentAgent` (one per incident) and `TeamAgent` (one per workspace) |
| `src/worker/workflows/` | `IncidentOpenWorkflow` and `PostmortemWorkflow` |
| `src/worker/llm/` | The chat model (defined once, in `model.ts`), the system prompt, and the record tools with their validation |
| `src/shared/` | The incident record type, shared by the Worker and the React app |
| `src/worker/webhooks.ts` | `/webhooks/slack` and `/webhooks/jira` (stubs for now) |
| `src/client/` | The React app |
| `wrangler.jsonc` | Bindings: Workers AI, the two agents' Durable Objects, the two Workflows, static assets |

| Route | Handled by |
|---|---|
| `/api/health` | The Worker |
| `/agents/incident-agent/:id/*` | That incident's `IncidentAgent` |
| `/agents/team-agent/:id/*` | That workspace's `TeamAgent` |
| `/webhooks/slack`, `/webhooks/jira` | The Worker (stubs that answer 501 until [#15](https://github.com/tacomaboy/cf_ai_incident_guide/issues/15) and [#16](https://github.com/tacomaboy/cf_ai_incident_guide/issues/16)) |
| anything else | The React app |

## Prompt history

[PROMPTS.md](PROMPTS.md) holds every prompt given to the AI coding agent, verbatim. A Claude Code hook appends each one as it is submitted.
