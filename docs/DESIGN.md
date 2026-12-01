# Incident Guide: design

## The problem

During an outage, the incident commander is doing three jobs at once: fixing the problem, coordinating people, and keeping a record. Responders are spread across Slack, the ticket tracker and dashboards, and the record suffers first. Timelines get rebuilt from chat scrollback afterwards, the Jira ticket goes stale, status updates go out late, and the postmortem is written days later from memory.

## What it does

Incident Guide is an AI teammate for whoever is running the incident, and it works where responders already are. Opening an incident sets up the room: a Jira ticket and a dedicated Slack channel, linked to each other and to a live web view. From then on the Guide listens to the incident channel and the web chat, and keeps one structured record: severity, status, roles, impact, a timestamped timeline, suspected changes and action items. Every change to that record flows back out to Slack, Jira and the web view, so nobody has to update three places by hand.

It behaves like an experienced incident commander at your shoulder. It asks what's missing ("Has a customer update gone out?"), reminds the channel when a status update is due, checks the affected service's GitHub repository for recent changes that line up with the start of the incident, and points out when this looks like an incident the team has had before. When the incident is resolved, a durable Workflow drafts a blameless postmortem from the record and posts it to Jira, Slack and the web view.

## Demo (about three minutes)

1. **Open.** In the web app, describe the symptom: "Checkout API returning 502s in Frankfurt since about 14:02. I'm IC." Within seconds, Jira ticket INC-42 and Slack channel `#inc-42-checkout-502s` exist, the kickoff message is pinned in Slack, and the web panel links both.
2. **Root-cause help.** The Guide scans the checkout repository's last 24 hours and flags a merged PR and a deploy four minutes before the first errors, in the web panel, in Slack and as a Jira comment, labelled as something to look at, not as the cause.
3. **Slack conversation.** A responder writes in the Slack channel: "Rolled back 4812, error rate dropping." The web panel's timeline and status update live, and the Jira ticket moves to Monitoring.
4. **Jira edit.** Someone reassigns the Jira ticket. The new owner shows up in the web panel and in Slack.
5. **Reminder.** A "status update due" nudge lands in Slack and the web view (shortened in demo mode).
6. **Resolve.** Resolve from the web app or with `@Incident Guide resolve` in Slack. The postmortem Workflow's steps tick by, and the draft is attached to Jira, posted to Slack and shown on the web.
7. **Memory.** Open a new incident with a similar symptom: the Guide links the earlier incident and its open action items.

## Architecture

```mermaid
flowchart LR
  WEB["Web app: chat + live incident panel"] -->|HTTP POST + SSE| W[Worker]
  SL[Slack incident channel] -->|Events API webhook| W
  JI[Jira ticket] -->|webhook| W
  W -->|routes by incident| IA["IncidentAgent (Durable Object)<br/>one per incident: record, activity, outbox"]
  IA -->|on open| OW[IncidentOpenWorkflow]
  IA -->|on resolve| PW[PostmortemWorkflow]
  IA <-->|routing table, past incidents| TA["TeamAgent (Durable Object)<br/>one per workspace"]
  IA -->|Llama 3.3| AI[Workers AI]
  PW -->|Llama 3.3| AI
  IA -->|channel adapters| MCP["Slack, Jira and GitHub<br/>(MCP servers)"]
  OW -->|create ticket + channel| MCP
  PW -->|publish postmortem| MCP
```

| Piece | Cloudflare product | Responsibility |
|---|---|---|
| Worker | Workers + static assets | Serves the web app and routes its HTTP and SSE requests to agents. Verifies inbound webhooks (Slack signing secret, Jira webhook secret), acknowledges them at once, and routes each to its incident's agent. |
| `IncidentAgent` | Agents SDK (Durable Object) | One per incident, and the single source of truth for it. Owns the record, the activity feed (web chat, Slack and Jira in one stream), reminders and the outbox that keeps every channel in step. Streams changes to every open browser over SSE. |
| `TeamAgent` | Agents SDK (Durable Object) | One per workspace. Routing table (Slack channel id or Jira key to incident), index of past incidents and their learnings, and the workspace's channel configuration. |
| `IncidentOpenWorkflow` | Workflows | Provisions a new incident across systems: Jira ticket, Slack channel, kickoff message, cross-links, first GitHub scan. |
| `PostmortemWorkflow` | Workflows | Turns a resolved incident into a postmortem and publishes it to every channel. |
| LLM | Workers AI, `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Chat replies, turning conversation into record updates, explaining suspected changes, writing the postmortem. |

**Why this split.** The record needs one consistent owner with live connections: that's a Durable Object, through the Agents SDK. Provisioning and the postmortem are multi-step jobs that call outside systems; each step must be retried on its own and survive a redeploy, which is what Workflows are for. Workspace routing and memory outlive any single incident, so they get their own agent.

## Channels

A **channel** is any place people work on the incident. The `IncidentAgent`'s record is the single source of truth; each channel is a view onto it, and most are also a source of input.

| Channel | When an incident opens | What the Guide hears | What the Guide updates |
|---|---|---|---|
| Web app | Incident page with a shareable link | Chat messages, buttons (resolve, confirm a suspect) | Live record and activity feed, streamed over SSE |
| Slack | Creates `#inc-<n>-<slug>`, invites the responders, posts and pins a kickoff message with the Jira link | Every message in the channel (Events API); `@Incident Guide` mentions get a reply | Status and severity changes, suspected changes, reminders, the postmortem |
| Jira | Creates a ticket in the INC project with summary, severity as priority, and the Slack and web links | Status, assignee and priority changes and comments (webhooks) | Status transitions, milestone comments, suspected changes, the postmortem, action items as linked issues |
| GitHub | First scan of the affected service's repositories | Reads recent merged PRs, commits, releases and deployments | Nothing by default. Optional: a comment on a confirmed-cause PR linking the incident |
| Email (later) | Notifies a stakeholder list | Replies to incident updates | Periodic stakeholder summaries |

### One interface per channel

```ts
type ChannelId = "web" | "slack" | "jira" | "github" | "email";

interface ChannelAdapter {
  id: ChannelId;
  /** Events this channel wants delivered, e.g. Jira skips routine timeline entries. */
  subscribes: IncidentEvent["type"][];
  /** Called by IncidentOpenWorkflow. Idempotent: finds an existing ticket or channel before creating one. */
  provision?(incident: Incident): Promise<Partial<Incident["links"]>>;
  /** Delivers one outbox event in this channel's own format. */
  deliver?(incident: Incident, event: IncidentEvent): Promise<void>;
  /** Turns a verified webhook into normalized inbound events, or null if it isn't ours. */
  receive?(request: Request): Promise<InboundEvent[] | null>;
}
```

The agent core only knows `Incident`, `IncidentEvent` (opened, severity or status changed, role assigned, timeline entry, suspect found, reminder, resolved, postmortem ready) and `InboundEvent` (a message or a field change, with author and source). Adding email later means writing one adapter and registering it; the agent, the Workflows and the UI don't change.

### MCP for actions, webhooks for events

Adapters call Slack, Jira and GitHub through their MCP servers, connected with the Agents SDK's MCP client, so most of an adapter is configuration and formatting rather than API code. MCP is request and response, though, so it can't tell the Guide that someone just wrote in Slack; inbound events arrive as webhooks (Slack Events API, Jira webhooks) at the Worker. If an MCP server lacks something the design needs (for example, creating a Slack channel), that adapter calls the vendor's REST API directly; the adapter boundary hides the difference.

### Code does what must happen; the model gets a small tool set

Creating the ticket and channel, and posting status changes, are code paths in the Workflows and the outbox, not choices left to the model. The model gets a short, curated tool list for the record and for investigation (below), not the dozens of raw tools an MCP server exposes, which would overwhelm Llama 3.3 and make side effects unpredictable.

### Keeping channels in step: the outbox

When the agent changes the record, it writes the change and one outbox row per subscribed channel in the same SQLite transaction. A delivery loop sends each channel's rows in order and retries failures with backoff through the agent's scheduler. A row that keeps failing is parked, and the web panel shows a warning such as "Jira out of sync" instead of failing silently. The web app needs no outbox: its SSE stream replays anything it missed when it reconnects (see the next section).

- **No echo loops.** Inbound events written by the Guide's own Slack bot or Jira integration user are ignored.
- **No duplicates.** Slack retries a webhook that isn't acknowledged within 3 seconds, so the Worker acknowledges immediately and the agent drops event ids it has already seen.
- **Conflicts.** The record wins, but changes made in Jira (status, assignee, priority) are applied to it when they are newer, noted on the timeline with author and source, and fanned out to the other channels (not back to Jira).

## Web app transport: HTTP in, SSE out

The web app only needs the server to push to it; everything the user does is an ordinary request. So it uses plain HTTP and Server-Sent Events rather than WebSockets:

- **Browser to Guide:** `POST` requests for chat messages and actions (resolve, confirm a suspect), handled by the `IncidentAgent`'s HTTP request handler.
- **Chat replies** stream back as SSE on the response to the chat `POST`, in the AI SDK's UI message stream format, so the React client can use the standard chat hook.
- **Live updates:** each open incident page holds one `EventSource` on the agent's `/events` endpoint. It carries record changes, activity (including Slack messages and Jira changes), Workflow progress and reminders.
- **Nothing lost on reconnect:** each event's SSE `id` is its activity-feed sequence number. `EventSource` reconnects by itself and sends `Last-Event-ID`; the agent replays everything after that id, then carries on live.

**Why SSE:** it is plain HTTP, so it passes through corporate proxies, can be inspected with `curl`, and reconnects without client code.

**The cost:** a Durable Object can hibernate while holding WebSockets, but not while holding an SSE stream, so an incident's agent stays in memory (and is billed for duration) while someone has its page open. That is fine at demo scale and modest for a live incident. To keep it bounded, hidden tabs close their stream (Page Visibility API) and reopen it when shown, and the agent ends idle streams after a few minutes so the browser reconnects.

So the Agents SDK's built-in WebSocket state sync (`useAgent`, `useAgentChat`) is not used. Voice, a stretch goal, may need WebSockets or WebRTC through Cloudflare Realtime; that gets decided if and when voice is built.

## Opening an incident: `IncidentOpenWorkflow`

| Step | Does |
|---|---|
| `record` | Creates the incident record and registers it in the `TeamAgent` |
| `jira` | Creates the Jira ticket (or finds it on retry) |
| `slack` | Creates the channel, invites responders, posts and pins the kickoff message |
| `link` | Adds the Slack and web links to Jira, sets the Slack channel topic to the Jira link, and saves the routing entries |
| `changes` | First GitHub scan for the affected service (below) |
| `similar` | Asks the `TeamAgent` for similar past incidents and posts any matches |

Each step is idempotent and retried on its own, so a Slack outage during provisioning doesn't leave a half-open incident.

## Listening to Slack

The Guide reads every message in the incident channel but only replies when it is @mentioned or has something important (a reminder, a new suspect). To keep LLM calls down, channel messages are processed in batches (after 15 seconds of quiet, or every 10 messages): one extraction call turns the batch into record updates (timeline entries, status, roles, action items), validated in code. Slack messages appear in the web activity feed as they arrive, with the author and a Slack badge, so the web view stays current even before the batch is processed.

## Root-cause help from GitHub

- **Config:** each workspace maps services to repositories, for example `checkout-api` to `acme/checkout-api`.
- **When:** at open (once the affected service is known), when the service changes, and on request ("what changed recently?").
- **What:** merged PRs, commits to the default branch, releases and deployments from 24 hours before the start (configurable) up to now.
- **Ranking:** code scores each change on time proximity to detection and on service match; the model reads the top few (title, description, files changed) and writes a one-line reason for each.
- **Output:** suspected changes on the record, each with a score, a reason, a link and a status (`suspected`, `confirmed`, `ruled_out`). They are posted to Slack and Jira as "changes worth a look," never as "the cause." A human confirms or rules each one out, from the web app or by saying so in Slack, and confirmed causes feed the postmortem.
- **Read-only by design:** the Guide never reverts, merges or pushes. Rolling back is a human decision.

## Data model (incident record)

```ts
type Source = "web" | "slack" | "jira" | "github" | "guide";

type Incident = {
  id: string;
  number: number;                 // per-workspace sequence: INC-42, #inc-42-...
  title: string;
  service?: string;               // drives the GitHub scan
  severity: "SEV1" | "SEV2" | "SEV3" | null;
  status: "investigating" | "identified" | "monitoring" | "resolved";
  startedAt: string;              // ISO time
  resolvedAt?: string;
  roles: { commander?: string; comms?: string; ops?: string };
  impact?: string;
  links: { slackChannelId?: string; slackUrl?: string; jiraKey?: string; jiraUrl?: string };
  timeline: { at: string; kind: "detection" | "finding" | "action" | "comms" | "status"; text: string; source: Source; author?: string }[];
  suspectedChanges: { repo: string; kind: "pr" | "commit" | "release" | "deploy"; title: string; url: string; at: string; score: number; reason: string; status: "suspected" | "confirmed" | "ruled_out" }[];
  actionItems: { id: string; text: string; owner?: string; done: boolean; jiraKey?: string }[];
  nextUpdateDue?: string;
  postmortem: { status: "none" | "drafting" | "ready" | "failed"; step?: string; markdown?: string };
};
```

The record lives in the agent's state (streamed live to the web app over SSE). The activity feed, outbox and seen-event ids live in the agent's SQLite storage.

## How the LLM updates the record

Tools: `add_timeline_event`, `set_severity`, `set_status`, `set_service`, `assign_role`, `set_impact`, `add_action_item`, `find_recent_changes`, `mark_suspect` (confirm or rule out), `resolve_incident`. Every call is validated in code (known enum values, sane timestamps) before it touches state, and every accepted change goes through the outbox to the other channels. If Llama 3.3's tool calling proves unreliable in testing, the fallback is one extraction call per message or Slack batch using JSON-schema output, with the same validation.

## The postmortem: `PostmortemWorkflow`

| Step | Kind | Output |
|---|---|---|
| `snapshot` | code | Record, activity feed (web, Slack and Jira) and confirmed suspects, frozen at resolve time |
| `timeline` | LLM + code | Cleaned, ordered timeline. Time to detect and time to mitigate are computed in code, never by the model. |
| `analysis` | LLM | Impact summary, root cause and contributing factors, in blameless language, citing confirmed changes |
| `actions` | LLM | Action items merged with those raised during the incident, deduplicated, with owners where named |
| `assemble` | code | Markdown postmortem from a fixed template |
| `publish` | code | Saved to the agent (web view updates); attached to the Jira ticket with action items as linked issues; summary posted to Slack; learnings sent to the `TeamAgent` |

Each step reports progress to the agent, so every channel can show which step is running.

## Reminders

When severity is set to SEV1 or SEV2, the agent schedules recurring "status update due" reminders (every 30 or 60 minutes; 1 minute in demo mode), posted in Slack and the web view, plus a one-off nudge if nobody is commander after five minutes. Reminders are cancelled when the incident resolves.

## Requirements coverage

| Assignment asks for | Covered by |
|---|---|
| LLM | Llama 3.3 on Workers AI: chat, record updates from conversation, suspected-change reasons, postmortem steps |
| Workflow / coordination | `IncidentOpenWorkflow` and `PostmortemWorkflow` (Workflows), agents as Durable Objects, the channel outbox, scheduled reminders |
| User input via chat | Web chat (HTTP in, SSE streaming out), and the incident's Slack channel |
| Memory or state | Per incident: record, activity feed, outbox. Per workspace: routing table, past incidents and learnings |

## Demo environment

The demo runs against a dedicated Slack workspace, a Jira Cloud site with an INC project, and a small demo service repository on GitHub with a believable recent history, including the change that "causes" the sample outage. Setting these up is tracked in its own issue.

Reviewers can't join that Slack or Jira, so:

- the web activity feed mirrors Slack and Jira (each entry badged with its source),
- the README includes a short screen recording of Slack, Jira and the web app side by side,
- when a channel isn't configured, a simulated adapter stands in: outbound messages appear in the activity feed, and the "Start sample incident" button injects scripted Slack and Jira events through the same inbound path real webhooks use.

## Scope

**Out of scope for the submission**, noted as roadmap: voice input (a stretch goal, built only if time allows), the email channel, PagerDuty and monitoring alerts as inputs, opening an incident from Slack with a `/incident` command, sign-in (a workspace is an unguessable id kept in the browser), and a settings UI for channel configuration (the demo workspace is configured with Wrangler secrets).

**Guardrails for a public demo:** per-workspace rate limits on LLM calls, a size cap on messages, the GitHub integration limited to read-only access, and a "delete workspace" button that clears both agents' data.

## Open questions

- How reliable is Llama 3.3 tool calling on Workers AI for multi-tool turns? Decides between tools and the extraction fallback.
- Which operations each vendor's MCP server covers (Slack channel creation, Jira transitions), and where an adapter needs the REST API instead.
- Mapping the Guide's statuses to the demo Jira project's workflow, and severity to Jira priority.
- Similar-incident lookup: keyword match over the index for the MVP; Vectorize embeddings if it misses obvious matches.
- SSE from an agent: confirm long-lived streaming responses from the agent's request handler behave well (keepalive comments, client disconnects), and measure the duration cost of an open incident page.
- Current Agents SDK APIs for HTTP and streaming handlers, MCP connections and starting Workflows from an agent: check the docs when scaffolding.
