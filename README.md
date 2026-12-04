# Incident Guide

> An AI teammate for whoever is running an outage, working across Slack, Jira, GitHub, Cloudflare dashboards and the web. Built on Cloudflare Workers AI, Agents and Workflows for Cloudflare's AI application assignment.

**Try it: https://cf-ai-incident-guide.jmdiaz.workers.dev** (choose **New incident** and describe an outage). It runs on a free Cloudflare account, so if the day's Workers AI allowance is used up the Guide says so and replies again after midnight UTC.

Opening an incident sets up the room: a Jira ticket and a dedicated Slack channel, linked to each other and to a live web view. The Guide listens to the Slack channel and the web chat and keeps one structured record (severity, status, roles, impact, timeline, action items), then keeps Slack, Jira and the web view in step as the incident moves. It reads the service's Cloudflare analytics and logs to pin down what is failing and exactly when it started, checks GitHub and the Cloudflare audit log for changes that line up with that moment, reminds the channel when a status update is due, and, once the incident is resolved, a durable Workflow drafts a blameless postmortem. It also remembers past incidents, so it can tell you when this one looks familiar.

**Status:** deployed on workers.dev: a workspace page and a live incident page where the chat with Llama 3.3 keeps the incident record, both Workflows show their progress, and a bar at the top flags a status update that is due. The conversation is saved, so a reload, a restart or a second browser picks it up, and the Guide remembers past incidents in the workspace and brings up the similar ones. Slack and Jira are simulated for now: what they would receive shows in the chat, badged by channel, sent through the same outbox the real ones will use. GitHub and the Cloudflare dashboards are still to be connected. See the [design doc](docs/DESIGN.md); work is tracked in [GitHub Issues](https://github.com/tacomaboy/cf_ai_incident_guide/issues).

## How it meets the assignment

| Component | How Incident Guide covers it | Status |
|---|---|---|
| LLM | Llama 3.3 70B on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`): chat, turning conversation into record updates, explaining suspected changes, writing the postmortem | Working: chat replies stream from Llama 3.3 and update the record through eight validated tools ([#3](https://github.com/tacomaboy/cf_ai_incident_guide/issues/3)); a role it records waits for the person named to confirm or reject it ([#37](https://github.com/tacomaboy/cf_ai_incident_guide/issues/37)); it also titles each incident and writes the postmortem's analysis and action items ([#4](https://github.com/tacomaboy/cf_ai_incident_guide/issues/4)). Suspected-change reasons come with [#17](https://github.com/tacomaboy/cf_ai_incident_guide/issues/17) |
| Workflow / coordination | An `IncidentAgent` Durable Object per incident (Agents SDK) with an outbox that keeps every channel in step; `IncidentOpenWorkflow` and `PostmortemWorkflow` (Workflows) for multi-step work across Slack, Jira and GitHub | Working: the first chat message starts `IncidentOpenWorkflow` and resolving starts `PostmortemWorkflow`, with each step's progress live in the web view; status-update and commander alerts run on the agent's scheduler and show in one bar at the top of the page while they hold. Every record change reaches each channel through an outbox, in order and once, retried with backoff; a channel that keeps failing shows as out of sync with a Retry button ([#14](https://github.com/tacomaboy/cf_ai_incident_guide/issues/14)). Slack and Jira are simulated until [#15](https://github.com/tacomaboy/cf_ai_incident_guide/issues/15) and [#16](https://github.com/tacomaboy/cf_ai_incident_guide/issues/16); the metrics and GitHub steps wait for [#19](https://github.com/tacomaboy/cf_ai_incident_guide/issues/19) and [#17](https://github.com/tacomaboy/cf_ai_incident_guide/issues/17) |
| User input (chat or voice) | Web chat beside a live incident panel (HTTP in, SSE streaming out), and the incident's own Slack channel | Working on the web: chat beside the live record, one activity feed with each entry badged by source, shareable incident links, and phone layout; a reconnect replays what was missed ([#5](https://github.com/tacomaboy/cf_ai_incident_guide/issues/5)). Slack comes with [#15](https://github.com/tacomaboy/cf_ai_incident_guide/issues/15) |
| Memory or state | Incident record, activity feed and outbox per incident in the agent's SQLite storage; a `TeamAgent` per workspace holds routing, past incidents and their learnings | Working: each incident's record lives in its agent's state and its conversation in the agent's SQLite activity feed, surviving reloads and restarts. Across incidents, the `TeamAgent` keeps each resolved incident's postmortem summary, open action items and an embedding of its meaning; a new incident that resembles one is linked, and the Guide brings it up in the chat ("This incident resembles INC-1 … an open action item from INC-1 is …"). Incidents and whole workspaces can be deleted ([#6](https://github.com/tacomaboy/cf_ai_incident_guide/issues/6)) |

## How it's built

```mermaid
flowchart LR
  B[Browser] -->|"POST /chat"| W[Worker]
  B -.->|"GET /events (SSE)"| W
  W --> IA["IncidentAgent<br/>one per incident"]
  IA -->|"first message"| OW[IncidentOpenWorkflow]
  IA -->|"resolved"| PW[PostmortemWorkflow]
  OW -->|"step progress (RPC)"| IA
  PW -->|"step progress (RPC)"| IA
  OW --> TA["TeamAgent<br/>one per workspace"]
  PW --> TA
  IA -->|Llama 3.3| AI[Workers AI]
  PW -->|Llama 3.3| AI
```

Every piece is one of three kinds, chosen by what it has to guarantee:

| Piece | Kind | Why that kind |
|---|---|---|
| Routing, webhooks, the React app's files | Plain Worker code | Holds no state, so it needs no coordination: it checks a request, then hands it to the right agent or serves a file. |
| `IncidentAgent` | Agent (Durable Object) | An incident's record needs exactly one owner. The web chat, Workflow progress and scheduled reminders all change it, and a single Durable Object applies those changes one at a time, keeps the record in its own storage, and holds the open SSE streams that push each change to every browser. Reminders use the agent's scheduler, because they depend on the record (severity, the last status update) and are moved or cancelled as it changes. |
| `TeamAgent` | Agent (Durable Object) | Incident numbers must never repeat, and the index of past incidents outlives any one incident, so the workspace gets its own single owner. It is the workspace's memory: what each resolved incident taught, searched by meaning when a new one opens. |
| Deleting data | Plain Worker code | `Agent.destroy()` wipes an agent and ends its isolate, so it can't answer the request that asked for it. The Worker checks who is asking, has the agent stop its runs and reminders, then destroys it. |
| `IncidentOpenWorkflow`, `PostmortemWorkflow` | Workflows | Multi-step jobs that call the model and outside systems and take tens of seconds. Each step's result is saved, and a failed step is retried on its own (three times, with backoff), so a timeout or a redeploy resumes the job from the last finished step instead of starting over or losing it. The agent starts them and only records their progress; it never holds a long job in memory. When it restarts, it asks the engine how its runs stand, so a callback missed during a redeploy doesn't leave a job showing "running". |

**How a run flows.** The first chat message on a new incident makes the agent start `IncidentOpenWorkflow` (code decides this, not the model). Each step reports `running` and then `done`, `skipped` or `failed` back to the agent over RPC. The agent writes that into the record, and its SSE stream pushes the record to every open browser, so the web view ticks through the steps live. Resolving the incident from the chat starts `PostmortemWorkflow` the same way, and its last step saves the draft to the record and files the incident's learnings with the `TeamAgent`, which later incidents use to find similar ones.

## Running it

**Deployed app:** https://cf-ai-incident-guide.jmdiaz.workers.dev, deployed from `main` by CI (see [Deploying](#deploying)).

**Locally.** You need Node.js 20 or newer and a Cloudflare account. Workers AI always runs on Cloudflare, even in local development, so sign Wrangler in once; model calls are billed to that account.

```sh
npm install
npx wrangler login
npm run dev
```

Then open http://localhost:5173 and choose **New incident**. Tell the Guide what's happening ("Checkout API is throwing 5xx since 14:05. I'm IC.") and watch the record fill in and the opening steps tick by. Open the same link in a second browser to see both stay in step. Say it's resolved to watch the postmortem being written. For a SEV1 or SEV2 incident, a bar at the top of the page shows when a status update is due and goes away once one is posted; in demo mode (`DEMO_MODE` in `wrangler.jsonc`) one is due every minute. The Worker, both agents and both Workflows run locally in `workerd` through the Cloudflare Vite plugin.

The Slack, Jira, GitHub and Cloudflare integrations are optional. Their secrets are listed by name in [`.dev.vars.example`](.dev.vars.example): copy it to `.dev.vars` for local development, and use `npx wrangler secret put NAME` in production. Without them, Slack and Jira are simulated and their posts show in the chat. `CHANNELS_WORKSPACE` names the one workspace whose incidents get the real ones once they are connected. Setting up the demo Slack workspace and Jira site, and letting their webhooks reach `npm run dev` through a Cloudflare quick tunnel (`cloudflared tunnel --url http://localhost:5173`), is written up in [docs/demo-setup.md](docs/demo-setup.md); `npm run check:channels` checks the result.

| Script | Does |
|---|---|
| `npm run dev` | Vite dev server with the Worker running in `workerd` |
| `npm run build` | Builds the React app and the Worker into `dist/` |
| `npm run typecheck` | Type-checks the app, the Worker, the tests and the Vite config |
| `npm test` | All the tests (Vitest): unit tests in Node, then the Worker, agents and Workflows inside the Workers runtime (see [Testing](#testing)) |
| `npm run types` | Regenerates `worker-configuration.d.ts` after a binding changes in `wrangler.jsonc` |
| `npm run deploy` | Builds and deploys to Cloudflare |
| `npm run dev:channels` | Runs the dev server with a Cloudflare quick tunnel for Slack and Jira webhooks. Asks for the local workspace id and optional dev Slack signing secret, both hidden. The dev Jira secret comes from the workspace id, so only the webhook URL changes each run. A different workspace id, such as after clearing the local app's storage, gives a different secret. [Setup instructions](docs/demo-setup.md#4-webhooks-during-local-development) |
| `npm run setup:channels -- --url <app>` | Sets the deployed Worker's Slack and Jira secrets: asks for each value (secrets hidden), checks it with Slack or Jira, makes the Jira webhook's secret, then uploads them all with `wrangler secret bulk`, nothing saved to disk ([docs/demo-setup.md](docs/demo-setup.md)) |
| `npm run check:channels` | Checks the Slack and Jira settings in `.dev.vars`, or with `-- --ask` the ones you paste in (secrets hidden, nothing saved): the tokens, scopes, the `INC` project's statuses and priorities; with `-- --url <app>`, that the deployment's webhook routes are live ([docs/demo-setup.md](docs/demo-setup.md)) |

### Testing

`npm test` needs no Cloudflare login or network, and runs two projects ([#8](https://github.com/tacomaboy/cf_ai_incident_guide/issues/8)):

| Project | Runs | Covers |
|---|---|---|
| `unit` | `src/**/*.test.ts`, in Node | The pure logic: what a message states (severity, roles, asking to resolve), role matching, recovering tool calls written as text, the chat middleware, the Slack and Jira signature checks, and which channel events a record change makes |
| `workers` | `test/*.test.ts`, in `workerd` through [`@cloudflare/vitest-plugin`](https://developers.cloudflare.com/workers/testing/vitest-integration/) | The Worker's routes, both agents' state through chat turns and role decisions, reminders, rate limits, deletion, the live event stream, both Workflows run by the local Workflows engine, and the channel layer: delivery in order through failures and Retry, signed webhooks taken once and never echoed, and a channel added through the registry alone |

The `workers` tests replace Workers AI with a scripted fake ([`test/fake-ai.ts`](test/fake-ai.ts)): each test lists the model's replies, tool calls included, so the tests are fast and free and check what the code does with an answer, including the wrong ones the guards must refuse. See [Testing](docs/DESIGN.md#testing-8) in the design doc for what the test runtime can't do.

### Deploying

`npm run deploy` builds the app and deploys it to your account's `workers.dev` subdomain with the Wrangler login above. The first deploy creates both agents' Durable Objects, both Workflows and the rate limiters from `wrangler.jsonc`; no secrets are needed until Slack, Jira or GitHub are connected.

CI (`.github/workflows/ci.yml`) type-checks, tests and builds every pull request and every push to `main`, then deploys each push to `main`. Deploying from CI needs two repository secrets (Settings → Secrets and variables → Actions); until they exist, the deploy job skips with a warning:

| Secret | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | An API token made from Cloudflare's **Edit Cloudflare Workers** template (My Profile → API Tokens), limited to this account |
| `CLOUDFLARE_ACCOUNT_ID` | The account id, from `npx wrangler whoami` or the dashboard's Workers overview |

### Rate limits

The deployed app is public and every chat turn spends the account's Workers AI allowance, so it is guarded in three layers:

| Limit | What it stops |
|---|---|
| 6 model requests a minute per client IP (`AI_LIMITER`): chat turns, postmortem reruns and similarity searches | One visitor using up the day's allowance. Cloudflare's rate limiting counts per location and syncs eventually, so a fast burst can get a few extra requests through before the limit holds. |
| 3 new incidents a minute per client IP (`OPEN_LIMITER`) | Flooding the workspace index and starting Workflows in bulk |
| One chat turn at a time per incident | Bursts on one incident; exact, because an incident's agent handles its requests one at a time |

On top of these, messages are capped at 4,000 characters, a turn makes at most ten model calls, and when the free daily allowance (10,000 neurons) runs out the Guide says so plainly instead of failing. Requests over a limit get a 429 whose message shows in the chat.

### Project layout

The project is hand-built on the Agents SDK rather than generated from Cloudflare's `agents-starter` template: the starter's chat runs over WebSockets (`useAgentChat`), while this app uses plain HTTP in and Server-Sent Events out (see [Web app transport](docs/DESIGN.md#web-app-transport-http-in-sse-out)).

The React app is served by the same Worker as [static assets](https://developers.cloudflare.com/workers/static-assets/), not by Cloudflare Pages: Cloudflare now points new projects to Workers static assets, and one Worker serving both the app and its API means one deploy, one domain and no cross-origin requests. `run_worker_first` in `wrangler.jsonc` sends `/api/*`, `/agents/*` and `/webhooks/*` to the Worker; every other path is a file or, failing that, the app's `index.html`.

| Path | What it is |
|---|---|
| `src/worker/index.ts` | Worker entry: health check, webhook routes, and `routeAgentRequest` for the agents |
| `src/worker/agents/` | `IncidentAgent` (one per incident) and `TeamAgent` (one per workspace) |
| `src/worker/workflows/` | `IncidentOpenWorkflow` and `PostmortemWorkflow`, the base class that reports each step's progress, and the postmortem's Markdown template |
| `src/worker/llm/` | The chat model (defined once, in `model.ts`), the system prompt, the record tools with their validation, and the Workflows' prompts |
| `src/worker/events.ts` | Server-Sent Events from an agent to every open browser |
| `src/shared/` | The incident record type, shared by the Worker and the React app |
| `src/worker/webhooks.ts` | `/webhooks/<channel>`: checks the signature, answers at once, then routes the events to their incident |
| `src/worker/channels/` | The channel layer: the adapter interface and registry, the outbox, the simulated Slack and Jira, and the Slack and Jira webhook receivers |
| `src/client/` | The React app: the workspace page, the incident page (feed, composer, record panel), and the hook that keeps the live record and feed |
| `src/worker/activity.ts` | An incident's activity feed in SQLite: chat messages, the Guide's replies and notices |
| `src/worker/deletion.ts` | Deleting an incident or a whole workspace |
| `src/worker/limits.ts` | Rate limits for the routes that spend Workers AI and for opening incidents |
| `.github/workflows/ci.yml` | CI: typecheck, tests and build on every PR, deploy on every push to `main` |
| `docs/demo-setup.md`, `docs/slack-app-manifest.yaml` | Setting up the demo Slack workspace and Jira site, and the Slack app's manifest |
| `scripts/check-channels.mjs` | `npm run check:channels`: checks the Slack and Jira setup |
| `scripts/dev-channels.mjs` | `npm run dev:channels`: the dev server plus a quick tunnel for Slack and Jira's webhooks |
| `scripts/setup-channels.mjs` | `npm run setup:channels`: sets the deployed Worker's Slack and Jira secrets, checking each value |
| `test/` | Tests in the Workers runtime, the Workers AI fake they share, and the web app's requests as helpers |
| `vitest.config.ts` | The two test projects: `unit` in Node, `workers` in `workerd` |
| `src/worker/llm/embeddings.ts` | Text embeddings (Workers AI, `@cf/baai/bge-base-en-v1.5`) for finding similar past incidents |
| `wrangler.jsonc` | Bindings: Workers AI, the two agents' Durable Objects, the two Workflows, static assets |

| Route | Handled by |
|---|---|
| `/api/health` | The Worker |
| `GET /agents/incident-agent/:id` | That incident's `IncidentAgent`: the record |
| `GET /agents/incident-agent/:id/events` | Live record and activity, as Server-Sent Events; replays what a reconnecting browser missed |
| `POST /agents/incident-agent/:id/chat` | A chat turn: the new message only; the reply streams back as Server-Sent Events |
| `POST /agents/incident-agent/:id/postmortem` | Runs the postmortem again after a failure |
| `POST /agents/incident-agent/:id/channels` | Retry on a channel that is out of sync: sends what was waiting, in order |
| `GET /agents/incident-agent/:id/jobs` | How the Workflows engine sees this incident's runs; also settles any run whose callback was missed |
| `GET /agents/team-agent/:id` | That workspace's `TeamAgent`: its incidents |
| `GET /agents/team-agent/:id/similar?text=…` | How each resolved incident in the workspace scores against a description: a window into its memory |
| `DELETE /api/incidents/:id` | Deletes an incident; only from the workspace that opened it (`X-Workspace` header) |
| `DELETE /api/workspaces/:id` | Deletes a workspace and every incident in it (`X-Workspace` must match) |
| `POST /webhooks/slack`, `POST /webhooks/jira` | The Worker: Slack's Events API and Jira's webhooks, live once their secrets and `CHANNELS_WORKSPACE` are set (404 until then) |
| anything else | The React app |

## Prompt history

[PROMPTS.md](PROMPTS.md) holds every prompt given to the AI coding agent, verbatim. A Claude Code hook appends each one as it is submitted.
