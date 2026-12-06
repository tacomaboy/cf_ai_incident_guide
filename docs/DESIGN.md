# Incident Guide: design

## The problem

During an outage, the incident commander is doing three jobs at once: fixing the problem, coordinating people, and keeping a record. Responders are spread across Slack, the ticket tracker and dashboards, and the record suffers first. Timelines get rebuilt from chat scrollback afterwards, the Jira ticket goes stale, status updates go out late, and the postmortem is written days later from memory.

## What it does

Incident Guide is an AI teammate for whoever is running the incident, and it works where responders already are. Opening an incident sets up the room: a Jira ticket and a dedicated Slack channel, linked to each other and to a live web view. From then on the Guide listens to the incident channel and the web chat, and keeps one structured record: severity, status, roles, impact, a timestamped timeline, suspected changes and action items. Every change to that record flows back out to Slack, Jira and the web view, so nobody has to update three places by hand.

It behaves like an experienced incident commander at your shoulder. It asks what's missing ("Has a customer update gone out?"), reminds the channel when a status update is due, reads the service's Cloudflare analytics and logs to pin down what is failing and exactly when it started, checks GitHub and the Cloudflare audit log for changes that line up with that moment, and points out when this looks like an incident the team has had before. When the incident is resolved, a durable Workflow drafts a blameless postmortem from the record and posts it to Jira, Slack and the web view.

## Demo (about four minutes)

1. **Open.** In the web app, describe the symptom: "Checkout API throwing 5xx errors since about 14:05. I'm IC." Within seconds, Jira ticket INC-42 and Slack channel `#inc-42-checkout-5xx` exist, the kickoff message is pinned in Slack, and the web panel links both.
2. **What the dashboards say.** The Guide queries the checkout Worker's Cloudflare analytics: errors on `/checkout` jumped from 0.1% to 18% at 14:01, earlier than reported. It corrects the start time and posts the finding with a link to the dashboard view.
3. **Root-cause help.** It checks GitHub and the Worker's deployment history and flags the deploy of a merged PR one minute before the onset, in the web panel, in Slack and as a Jira comment, labelled as something to look at, not as the cause.
4. **Slack conversation.** A responder writes in the Slack channel: "Rolled back to the previous version." The web panel's timeline updates live. Once the Cloudflare metrics show errors back at baseline, the Guide says so, and the Jira ticket moves to Monitoring.
5. **Jira edit.** Someone reassigns the Jira ticket. The new owner shows up in the web panel and in Slack.
6. **Reminder.** A "status update due" nudge lands in Slack and the web view (shortened in demo mode).
7. **Resolve.** Resolve from the web app or with `@Incident Guide resolve` in Slack. The postmortem Workflow's steps tick by, and the draft, with impact numbers from the metrics, is attached to Jira, posted to Slack and shown on the web.
8. **Memory.** Open a new incident with a similar symptom: the Guide links the earlier incident and its open action items.

The checkout service is a real Worker on the demo Cloudflare account, with synthetic traffic and a fault that can be switched on (see [Demo environment](#demo-environment)).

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
  IA -->|metrics, logs, audit log| CF["Cloudflare dashboards' data<br/>(Cloudflare MCP servers, GraphQL API)"]
  OW -->|first look| CF
  OW -->|create ticket + channel| MCP
  PW -->|publish postmortem| MCP
```

| Piece | Cloudflare product | Responsibility |
|---|---|---|
| Worker | Workers + static assets | Serves the web app and routes its HTTP and SSE requests to agents. Verifies inbound webhooks (Slack signing secret, Jira webhook secret), acknowledges them at once, and routes each to its incident's agent. |
| `IncidentAgent` | Agents SDK (Durable Object) | One per incident, and the single source of truth for it. Owns the record, the activity feed (web chat, Slack and Jira in one stream), reminders and the outbox that keeps every channel in step. Streams changes to every open browser over SSE. |
| `TeamAgent` | Agents SDK (Durable Object) | One per workspace. Routing table (Slack channel id or Jira key to incident), index of past incidents and their learnings, and the workspace's channel configuration. |
| `IncidentOpenWorkflow` | Workflows | Provisions a new incident across systems: Jira ticket, Slack channel, kickoff message, cross-links, and asks the agent for a first look at recent changes. |
| `PostmortemWorkflow` | Workflows | Turns a resolved incident into a postmortem and publishes it to every channel. |
| LLM | Workers AI, `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Chat replies, turning conversation into record updates, explaining suspected changes, writing the postmortem. |

**Why this split.** The record needs one consistent owner with live connections: that's a Durable Object, through the Agents SDK. Provisioning and the postmortem are multi-step jobs that call outside systems; each step must be retried on its own and survive a redeploy, which is what Workflows are for. Workspace routing and memory outlive any single incident, so they get their own agent.

**Built on the `Agent` class.** The current Agents SDK docs describe two ways to build an agent: extend the `Agent` class, or install the SDK's Lifecycle on a plain Durable Object. Both agents extend `Agent`, because the Workflow integration this design relies on (`AgentWorkflow`, `this.runWorkflow()` and the progress and completion callbacks) is documented for it. `routeAgentRequest` serves each agent at `/agents/<binding in kebab case>/<name>`, so an incident's agent lives at `/agents/incident-agent/<incident id>`, and every request under that path reaches the agent's `onRequest` handler.

## Channels

A **channel** is any system people use during an incident: where they talk (web app, Slack), where they track the work (Jira), and where they look for causes (GitHub, Cloudflare dashboards). The `IncidentAgent`'s record is the single source of truth; each channel is a view onto it, a source of input, or both.

| Channel | When an incident opens | What the Guide hears | What the Guide updates |
|---|---|---|---|
| Web app | Incident page with a shareable link | Chat messages, buttons (resolve, confirm a suspect) | Live record and activity feed, streamed over SSE |
| Slack | Creates `#inc-<n>-<slug>`, invites configured responders, and posts and pins a kickoff with the web link and the Jira link when available | Channel messages arrive through the Events API. `@Incident Guide` mentions get a reply. | Status and severity changes, suspected changes, reminders, the postmortem summary |
| Jira | Creates a ticket in the INC project with summary, severity as priority, and the Slack and web links | Status, assignee and priority changes and comments (webhooks) | Status transitions, milestone comments, suspected changes, the postmortem, action items as linked issues |
| GitHub | First look at the affected service's repositories, once the service is known | Reads recent merged PRs, commits, releases and deployments | Nothing: read-only. Its changes worth a look are posted to the other channels. (A comment on a confirmed-cause PR is out of scope: it needs write access, see "Read-only by design") |
| Cloudflare | First look at the service's metrics and the account's recent changes | Reads analytics (requests, errors and latency by status, path, location and Worker version), Workers logs, deployments and the audit log | Nothing: read-only. Its findings, with deep links to the matching dashboard views, are posted to the other channels |
| Email (later) | Notifies a stakeholder list | Replies to incident updates | Periodic stakeholder summaries |

### One interface per channel

As built in #14 (`src/worker/channels/types.ts`):

```ts
interface ChannelAdapter {
  id: string;            // also the outbox's channel name and the opening step's name
  label: string;         // "Jira", as the page shows it
  simulated: boolean;    // a stand-in whose posts show in the chat
  /** Events this channel wants delivered, e.g. Jira skips routine timeline entries. */
  subscribes: readonly IncidentEvent["type"][];
  /** Run by IncidentOpenWorkflow as its own step. Idempotent: finds an existing ticket or channel before creating one. */
  provision?: { label: string; run(incident: Incident): Promise<Provisioned> };
  /** Adds a portal participant after the incident destination is linked. */
  addParticipant?(incident: Incident, email: string): Promise<"joined" | "account_not_found">;
  /** Delivers one outbox event in this channel's own format. delivery.id stays the same across retries. */
  deliver(incident: Incident, event: IncidentEvent, delivery: { id: number; attempt: number }): Promise<void>;
}

interface InboundAdapter {
  id: string;            // served at /webhooks/<id>
  /** Verifies the request and turns it into events. The response goes back to the sender at once. */
  receive(request: Request): Promise<{ response: Response; events: InboundEvent[] }>;
}

/** What the registry holds: either half may be missing, e.g. while a channel isn't connected. */
type ChannelDefinition = {
  id: string;
  outbound(env: Env, incident: Incident, services: ChannelServices): ChannelAdapter | null;
  inbound?(env: Env): InboundAdapter | null;
};
```

`IncidentEvent` is worked out by comparing the record before and after each change (`eventsBetween` in `events.ts`). It covers opening, severity or status changes, resolution, role confirmations, Jira assignee changes, timeline entries, action items, suspects, reminders, links and the postmortem. `InboundEvent` is a message or a field change such as status, severity or Jira assignee. It carries the author, source, routing key (`slack:<channel id>` or `jira:<issue key>`) and whether the Guide wrote it itself.

The channels are listed in one registry (`registry.ts`). Adding email later means writing one adapter and listing it there; the agent, the Workflows and the UI don't change. The tests show this with a stub channel added through the registry alone: it gets its own opening step, its routes and its updates.

**Simulated channels.** `SIMULATED_CHANNELS` in `wrangler.jsonc` turns on stand-ins for integrations when they are unavailable. Simulated posts go through the outbox and appear in the web feed with a channel badge and a simulation label. Only the workspace named by `CHANNELS_WORKSPACE` can use real Slack (#15), Jira (#16) or GitHub (#17). Each adapter uses its own connection settings. GitHub's stand-in is a recorded change history for the `checkout` service, timed from the incident's start and labelled simulated wherever it shows.

### External APIs and webhooks

The Slack adapter uses the Slack Web API. Jira uses Jira Cloud REST API v3 for creating issues, transitioning status, adding web and Slack links, and publishing comments, attachments and linked tasks. GitHub is read with GET requests to its REST API (`src/worker/changes/github.ts`, API version 2022-11-28, pinned because 2026-03-10 drops the `merge_commit_sha` that ties a PR to its deploys). Cloudflare can use its MCP server where it exposes the required operations. Inbound events reach the Worker through Slack's Events API and Jira's webhooks.

### Code does what must happen; the model gets a small tool set

Creating the ticket and channel, and posting status changes, are code paths in the Workflows and the outbox, not choices left to the model. The model gets a short, curated tool list for the record and for investigation (below), not the dozens of raw tools an MCP server exposes, which would overwhelm Llama 3.3 and make side effects unpredictable.

### Keeping channels in step: the outbox

When the agent changes the record, it writes the change and one outbox row per subscribed channel in the same SQLite transaction. A delivery loop sends each channel's rows in order and retries failures with backoff through the agent's scheduler. A row that keeps failing is parked, and the web panel shows a warning such as "Jira out of sync" instead of failing silently. The web app needs no outbox: its SSE stream replays anything it missed when it reconnects (see the next section).

- **No echo loops.** Inbound events written by the Guide's own Slack bot or Jira integration user are ignored.
- **No duplicates.** Slack retries a webhook that isn't acknowledged within 3 seconds, so the Worker acknowledges immediately and the agent drops event ids it has already seen.
- **Conflicts.** The record wins, but changes made in Jira (status, assignee, priority) are applied to it when they are newer, noted on the timeline with author and source, and fanned out to the other channels (not back to Jira).

**As built (#14):**

- **One transaction.** The agent's `setState` is the one way the record changes. It works out the change's events, and writes the record and one outbox row per event per subscribed channel in one `transactionSync`, so a change and its deliveries are saved together or not at all. Changes that aren't news for the channels (bringing an old record up to the current shape) skip the outbox.
- **Order.** Each channel's rows go out oldest first, one at a time, and a channel's next row waits until the one before it is delivered. Delivery runs after every change, when the agent starts (to finish what a restart interrupted), and when a booked retry falls due.
- **Jira issue creation.** The Guide records a returned ticket or task key before it adds links. If a later request fails, the retry uses the recorded key even while the issue is still missing from Jira search. Ticket status sync starts after provisioning, using the latest record so it includes Jira edits received during setup.
- **Retries.** A failed row is tried again after 5 s, 30 s, 2 min and 10 min, booked on the agent's scheduler. The fifth failure parks the channel: nothing more goes to it until someone presses **Retry** on the page (`POST /agents/incident-agent/:id/channels`), so nothing is skipped and the order holds. The row's id stays the same across attempts, for the adapter to use as an idempotency key.
- **Health.** The record snapshot carries each channel's health (simulated or not, updates waiting, parked and the last error). The page shows a parked channel in the alert bar as "Jira out of sync", with the error and a Retry button.
- **Webhooks.** `POST /webhooks/<channel>` checks the sender's signature (Slack's signing secret over the timestamp and body, refused after 5 minutes; Jira's `X-Hub-Signature` HMAC) and answers at once, then routes the events in `waitUntil`. The `CHANNELS_WORKSPACE`'s `TeamAgent` keeps a routing table from each key to its incident, filled by the opening Workflow's `link` step and cleared when the incident is deleted.
- **Duplicates.** The agent keeps the ids it has handled per channel. A Slack message's id is its channel and timestamp, which Slack's retries and the second copy it sends as an `app_mention` share; a Jira comment's id is the comment's, and a field change's is Jira's delivery id (the same across Jira's retries) plus the field.
- **Echoes.** Slack events from the installation's own bot user (`authorizations[0].user_id`) and Jira events by the integration user (`JIRA_ACCOUNT_ID`) are dropped.
- **Newer wins.** A status or severity change from a channel applies only if the incident isn't resolved and it is no older than the last change to that field: the newest on the timeline, or the newest any channel reported, which the agent keeps even when it matched the record. Webhooks can arrive out of order, so a change undone in Jira mustn't win by arriving after its undo. It is noted on the timeline ("Status changed from investigating to identified in Jira by Priya.") and goes to every channel but the one it came from.
- **Jira ownership and comments.** The Jira assignee is recorded separately from the confirmed incident commander. Signed assignee updates record who made the change and update the web view and Slack. Jira comments also appear in the web feed and Slack.

## Web app transport: HTTP in, SSE out

The web app only needs the server to push to it; everything the user does is an ordinary request. So it uses plain HTTP and Server-Sent Events rather than WebSockets:

- **Browser to Guide:** `POST` requests for chat messages and actions (confirm or reject a role, confirm a suspect), handled by the `IncidentAgent`'s HTTP request handler.
- **Chat replies** stream back as SSE on the response to the chat `POST`, in the AI SDK's UI message stream format, so the React client can use the standard chat hook.
- **Live updates:** each open incident page holds one `EventSource` on the agent's `/events` endpoint. It carries record changes, activity (including Slack messages and Jira changes), Workflow progress and reminders.
- **Nothing lost on reconnect:** each event's SSE `id` is its activity-feed sequence number. `EventSource` reconnects by itself and sends `Last-Event-ID`; the agent replays everything after that id, then carries on live.

**As built (#4, #5).** `/events` carries two kinds of event:

- `record`: the whole record, on connect and after every change. It has no SSE `id`, so it doesn't move the browser's last event id. Workflow progress and reminders live in the record, so they arrive this way.
- `activity` carries one item of the activity feed, with its sequence number as the SSE `id`. The feed is a SQLite table in the incident's agent (`src/worker/activity.ts`) holding web and Slack messages, Jira comments, the Guide's replies, and notices such as postmortem progress. Reminders are alerts in the record and appear in a bar.

On connect the agent sends the record, then the activity the browser hasn't seen: everything after `Last-Event-ID` when `EventSource` reconnects by itself, everything after `?after=` when a hidden tab reopens its stream (a new `EventSource` has no last id), or the latest 200 items for a page that is just opening. Streams end after five minutes and the browser reconnects.

**The conversation lives in the agent.** The browser sends only its new message (`prepareSendMessagesRequest`), and the agent loads the last 40 messages from the feed as the model's history. The user's message is saved and broadcast before the model runs. The reply is saved and broadcast when it is complete, under a server-made id that matches the one the browser streamed, so the browser swaps its streamed copy for the saved one without a flicker. The reply stream is split in two: one branch goes to the browser, and the agent reads the other to the end, so a reload, a closed tab or a dropped connection never loses a reply. There is no Stop button, because stopping the browser's copy wouldn't stop the reply.

**The pages (#5).** `/` lists the workspace's incidents (from its `TeamAgent`), with **New incident**. `/incidents/:id` has the feed and composer beside the record panel: overview, links, opening steps, timeline, suspected changes, action items, similar incidents and the postmortem. Below 860px wide the two columns become **Chat** and **Record** tabs. The Guide's replies and the postmortem are rendered as Markdown with raw HTML ignored. Three of #5's items wait for later issues, because there is nothing to show yet:

- **Start sample incident** needs simulated Slack and Jira events to inject (#14).
- **Channel health** ("Jira out of sync") needs the outbox (#14).
- ~~**Confirm or rule out** buttons on suspected changes need the change checks (#17).~~ Built in #17: each change under **Changes worth a look** has **Confirm as a cause**, **Rule out** and **Undo** for anyone on the incident (`POST /agents/incident-agent/:id/suspects`), and a line above the list says which repositories were last checked and when, or why they couldn't be.

**Browser profile.** The main page asks for a display name and optional work email before showing the workspace. A new visitor following an incident link sets their profile there and returns to the same incident. **Edit profile** updates both fields in the browser. The display name appears as "Posting as" in each incident. Every open incident page gets the same stream. The model sees each message prefixed with the name in brackets, so "I'm IC" proposes the role for whoever wrote it, and only that person can confirm it (see "Roles are confirmed by the person named" under "How the LLM updates the record"). Incident ids are random UUIDs, so links can't be guessed. Names are taken as given everywhere: whoever posts as "Sam" is Sam, and matching names across spellings is best effort (decided 2026-12-03, #37). A production system would tie names to signed-in user ids. The review rules in CLAUDE.md and AGENTS.md tell Claude's and Codex's reviews not to flag name spoofing or name variants.

**Sharing a dashboard.** The main page polls its incident list every five seconds. The workspace owner can copy a dashboard link for teammates, whose browsers remember the link after opening it. The link provides a separate token for reading the incident list. Opening an individual incident link still shares only that incident. The owner's browser can create incidents and delete the workspace. Deleting the workspace invalidates its dashboard link.

**Calls to join.** Web chat mentions such as `@Sam` or `@{Sam Lee}` call a responder into an open incident. A pending role proposal can also call in the person it names. The dashboard shows a red join alert when a pending request matches the saved display name. Entering the incident acknowledges the request. Role confirmation is still handled inside the incident.

**Joining from the portal.** When a browser opens a connected incident, it uses the profile's saved work email to join the Slack channel and Jira watch list. The incident page also lets the visitor set or correct the same saved address. The display name still governs chat and role confirmation. `POST /agents/incident-agent/:id/join` queues one request per email and service. Each request waits for its Slack channel or Jira issue to be linked, and its retries run independently of incident updates and other participants. The agent keeps email and results in delivery storage and returns membership status to the requesting browser. Slack looks up an existing workspace member by email. Jira looks for one active matching account and uses its account ID to add a watcher. The portal reports each service's result and lets the participant retry failed or missing matches. [Portal membership setup](demo-setup.md#7-joining-an-incident-from-the-portal)

**Why SSE:** it is plain HTTP, so it passes through corporate proxies, can be inspected with `curl`, and reconnects without client code.

**The cost:** a Durable Object can hibernate while holding WebSockets, but not while holding an SSE stream, so an incident's agent stays in memory (and is billed for duration) while someone has its page open. That is fine at demo scale and modest for a live incident. To keep it bounded, hidden tabs close their stream (Page Visibility API) and reopen it when shown, and the agent ends idle streams after a few minutes so the browser reconnects.

So the Agents SDK's built-in WebSocket state sync (`useAgent`, `useAgentChat`) is not used. Voice, a stretch goal, may need WebSockets or WebRTC through Cloudflare Realtime; that gets decided if and when voice is built.

**WebSockets are refused, not just unused.** An agent accepts WebSocket connections by default, and the SDK lets a connected client replace the agent's whole state. A test on 2026-12-01 did exactly that: one WebSocket message rewrote an incident's record and wiped its timeline. So the Worker refuses WebSocket upgrades to the agents (`onBeforeConnect` answers 403). As a second line of defense, both agents reject any state change that their own code didn't make (`validateStateChange`). The record changes only through the agent's HTTP routes and its own tools, Workflow callbacks and schedules.

## Opening an incident: `IncidentOpenWorkflow`

| Step | Does |
|---|---|
| `record` | Creates the incident record and registers it in the `TeamAgent` |
| `jira` | Creates the Jira ticket (or finds it on retry) |
| `slack` | Creates the channel, invites responders, posts and pins the kickoff, and sets the channel topic when a Jira link is available |
| `link` | Saves the links on the incident and the webhook routing entries in the workspace |
| `signals` | First look at the service's Cloudflare metrics: onset time, error rate, affected paths; posts the dashboard links (below) |
| `changes` | Recent changes from GitHub and the Cloudflare audit log, ranked against the onset (below) |
| `similar` | Asks the `TeamAgent` for similar past incidents and posts any matches |

Each step is idempotent and retried on its own. If a step runs out of attempts, **Retry setup** starts a new Workflow from the original report. It reuses the same incident number, title and any channels already created.

**When it starts.** The first chat message on a new incident opens it: the agent records the workspace and the reporter's time zone, starts this Workflow, and schedules the commander check. Code makes that call, not the model. The `record` step asks the model for a short title from that first message and gets the incident's number from the `TeamAgent`.

**Built so far (#4, #14, #15, #16, #17).** The `record`, `changes` and `similar` steps run for every incident. Channels provision in registry order (`jira`, then `slack`), so the Slack kickoff and topic can use the new Jira URL. Real adapters register webhook routes during provisioning, and their links appear in the record as soon as each step finishes. The `link` step records the complete set, and the outbox adds the Slack link to the Jira ticket. Simulated channels show why provisioning was skipped. `signals` shows its pending issue (#19). `changes` (#17) asks the `IncidentAgent` to look for recent changes: it waits up to 30 seconds for the first chat turn, which usually records the service, then scans or shows why it couldn't ("Waiting for the affected service"). It never fails the opening, so `similar` always runs, and a later scan turns a skipped `changes` step to done.

Slack provisioning tags the channel with the incident id so a workflow retry can recover the same channel. If the requested name is already in use by a different incident, the adapter adds an incident-specific suffix.

**Missed callbacks.** When an agent starts, and on `GET /agents/incident-agent/:id/jobs`, it asks the Workflows engine how each job it shows as running really stands. If a run finished or failed while the agent missed the callback, for example during a redeploy, the record is settled from the engine's answer instead of showing "running" forever.

**Redeploys, as tested locally (2026-12-01).** Reloading the Worker's code while a postmortem was in its `analysis` step didn't lose the job: it finished about ten seconds later. Killing the dev server mid-step is different. The local engine (Miniflare) keeps the run marked `running` but doesn't resume it after a process restart; it only re-runs an instance when it is explicitly resumed or restarted. Cloudflare's Workflows resume interrupted runs from the last finished step, so the real check is a redeploy during a run on the deployed app (#7).

**Redeploys, as tested in production (2026-12-03).** A script started `wrangler deploy` the moment the model began its `resolve_incident` call, so the deploy landed during the postmortem run. The run went from 01:57:55 to 01:58:01 UTC, and the new version went live at 01:57:58.9, during the `actions` step. `assemble` and `publish` ran after the deploy, each step ran once with no retries, and the agent (by then on the new version) received the completion callback. The record showed the postmortem done, with the draft saved. A redeploy mid-run doesn't lose the job.

**Progress.** A shared base class (`TrackedWorkflow`) wraps each `step.do`. Before the step it reports `running`, and afterwards `done`, `skipped` or `failed` with a short detail, through the Agents SDK's `reportProgress` (an RPC to the agent). The agent writes that into the record's `opening` or `postmortem` job, and the SSE stream pushes it to every browser. Progress reports are best effort: a failed report never fails the step. A run's id is chosen by the agent and recorded before the run starts, so callbacks from a run the record no longer tracks are ignored.

## Listening to Slack

Slack messages appear in the web activity feed as they arrive, with the author and a Slack badge. The incident agent processes them after 15 seconds of quiet or once 10 messages are waiting. One extraction call proposes record updates for each batch, and code validates the proposals: a severity, a role, a status or an action item applies only when the message it cites states it (#31, #53). The Guide replies to @mentions and sends important updates through the outbox, including reminders and suspected changes. `@Incident Guide resolve` resolves the incident and starts the postmortem Workflow.

Changes worth a look (#17) are decided in Slack two ways. `@Incident Guide confirm PR #48`, `rule out commit 3f9a2c1` or `reopen PR #48` (optionally "as a cause") is a command, handled at once like resolve, with no extraction call. A ref the list doesn't have gets a threaded reply listing the refs it has; a mention that only starts like a command ("confirm checkout is back") goes to extraction as usual. Otherwise extraction may propose a `suspect` operation, which goes through `mark_suspect` and its check that the message states that decision about that change. A decision made after the message, on the web or by command, wins over a delayed extraction, and over a command too: a command older than the change's last decision (putting it back on the list included) gets a threaded "A newer decision stands" reply instead. Commands run after a batch's extraction and each runs once: its inbox row is removed as soon as it is handled, so retrying a failed extraction can't run it again. Every channel hears about a decision from the outbox, and the web feed gets a notice naming who decided. Slack buttons are future work.

## Root-cause help: signals and changes

Two questions drive root-cause analysis: what exactly is failing, and what changed just before it started. The Cloudflare dashboards answer the first; GitHub and the Cloudflare audit log answer the second.

**Config:** each workspace maps services to where they live, for example `checkout` to the `acme-checkout` Worker on Cloudflare and the `acme/checkout` repository on GitHub.

### Signals, from the Cloudflare dashboards

The Guide reads the same data the dashboards show, through Cloudflare's MCP servers or the GraphQL Analytics API:

- request volume, error rate by status code and latency percentiles, broken down by path, location and Worker version
- Workers logs and exceptions for the failing requests

From that, code (not the model) works out:

- **Onset:** the first minute the error rate left its baseline. It goes on the timeline as evidence and corrects the start time when the reported one is off.
- **Scope:** which paths, locations and versions are affected.
- **Recovery:** after a mitigation, whether the error rate is back to baseline. The Guide then suggests Monitoring or Resolved, with the numbers.
- **Impact:** failed requests, share of traffic affected and duration, for the postmortem.

Every finding is posted with a deep link to the matching dashboard view, so responders look at the same graph the Guide used.

### Changes, from GitHub and Cloudflare

- **What:** merged PRs, commits to the default branch, releases and deployments from GitHub; Worker deployments and versions, and account configuration changes (routes, DNS, WAF, settings) from the Cloudflare audit log. The window starts 24 hours before the onset (configurable).
- **When:** at open (once the affected service is known), when the service or the onset changes, and on request ("what changed recently?").
- **Who runs it:** the `IncidentAgent`, one scan at a time, never the Workflow (a Workflow step on Workers Free gets 10 ms of CPU) and never inside a chat turn (its 90-second budget and subrequests are the model's). A new service or start, written from chat, Slack or a Workflow, books a scan 3 seconds later through the agent's scheduler; it waits up to a minute for a running turn or Slack batch, so one scan sees both. The scheduled callback starts the scan and returns, so outbox retries and Slack batches aren't held up behind it. Asking in chat books one at once and answers "Checking…"; a scan of the same inputs in the last two minutes is answered from the record instead. The record's `changeScan` keeps the last scan's status, detail and inputs (source, service, start to the minute, window, repositories), so a scan of unchanged inputs isn't repeated. Resolving cancels a booked scan, and a finished scan is dropped if the incident resolved or its inputs changed while it ran.
- **Ranking:** code scores each change on how close it is to the onset, whether it touches the affected service, and whether the failing requests run the new Worker version. The model reads the top few (title, description, files changed) and writes a one-line reason for each new one. Code drops a line that claims a cause or a timing, and writes the reason itself from the changed files when the model's line can't be used. A scan makes at most 20 GitHub calls within 45 s; one cut short keeps what it read.
- **Output:** suspected changes on the record, each with a score, a reason, a link and a status (`suspected`, `confirmed`, `ruled_out`). They are posted to Slack and Jira as "changes worth a look," never as "the cause." A human confirms or rules each one out, from the web app or by saying so in Slack, and confirmed causes feed the postmortem.

**Read-only by design:** the Guide's GitHub and Cloudflare access can't change anything. Its GitHub client has one request function, a GET with no method parameter, that never follows a redirect. It never reverts, merges, deploys or edits configuration; rolling back is a human decision.

**As built (#17): GitHub.** The code is in `src/worker/changes`. GitHub is a change source behind a `ChangeSource` interface, not a channel: it provisions and delivers nothing, so it has no place in the registry or the outbox.

- **Source and gate** (`changePlan` in `config.ts`). Real GitHub (`github.ts`) needs `GITHUB_TOKEN` to be a fine-grained token (`github_pat_…`), the incident to be in `CHANNELS_WORKSPACE`, and its service to be mapped in `GITHUB_REPOSITORIES`, such as `checkout=acme/checkout; payments=acme/payments,acme/platform:services/payments`. Service names are normalized the way `set_service` stores them. A service maps to at most two repositories, and `:path` limits a shared repository to the service's folder. Otherwise, when `SIMULATED_CHANNELS` lists `github`, the Guide uses a recorded history for `checkout` (`fixture.ts`, shown as `acme/checkout`). Its entries are offsets from the start: PR #48 lowers the payment provider's timeout to 2 s and is merged 6 minutes and deployed 2 minutes before the start. The decoys are a README-only PR, commit 3f9a2c1 to the health endpoint, a release, an older refactor and a commit made after the start. Its links point at each entry in that file, and every channel labels it simulated. It stands in until #20. Otherwise the scan is skipped with "GitHub isn't connected". A skipped scan says why on the record: "Waiting for the affected service", "No repository is mapped to payments", or a classic token refused. The settings are Wrangler secrets, or `.dev.vars` locally. There is no settings UI (see "Scope").
- **Window.** From `CHANGE_WINDOW_HOURS` (1 to 168, default 24) before the start up to 15 minutes after it, or now if that is sooner. A change after that scores 0 anyway, so a rollback or a fix deployed since can't take the place of the deploy before the start. `CHANGE_WINDOW_HOURS` applies to every workspace, the simulated history included. The start comes from `scanAnchor()`, which is `startedAt` until #19.
- **What a change is.** Grouping (`groupCandidates` in `score.ts`) folds a PR's merge or squash commit into the PR. A production deployment of a PR's or commit's SHA makes it a `deploy`, timed by its first successful deploy, keeping its link and ref. Any other deployment is a change of its own (`deploy 3f9a2c1`). Every change has a stored `ref` ("PR #48", "commit 3f9a2c1", "v1.8.0"), which people and the model use to name it. Its url is its key.
- **Score** (`score.ts`), from 0 to 1, is proximity × kind × scope × content:
  - Proximity: 0.5^(m/90) for a change that landed m minutes before the start, 0.4 for up to 15 minutes after it (reported starts are approximate), and 0 after that.
  - Kind: deploy 1, release 0.9, PR 0.8, commit 0.7.
  - Scope: 1 for a repository mapped whole. A `:path` scope gives 1 when the files are under the path, 0.25 when they aren't, and 0.6 when they're unknown or incomplete with none under the path; a shared repository without a path gives 0.6.
  - Content: 0.3 when every file is docs or tests, and the list is complete.
  - Files are one page of up to 100 names per change. A full page counts as incomplete, since more may follow it. An incomplete list can raise a change's score (a file under the path, or a file that isn't docs) but never lower it: it can't show that every file is docs or that none is under the path.

  The first pass ranks without files, keeping the top 5 at 0.1 or more. Their files are read and they are ranked again, and the top 3 at 0.25 or more are kept. Ties go to the change nearer the start, then by url. On the simulated history, PR #48 scores 0.98 and commit 3f9a2c1 scores 0.48. The README PR (0.20), the release and the changes outside the window are dropped. The score is never shown in the UI, the chat prompt or the channels, because it would read as a probability.
- **Reasons** (`src/worker/llm/change-reasons.ts`). One Llama 3.3 call per scan, only for changes new to the record, answering with numbered lines. It is told to say "could" or "may", never that a change is the cause, and not to mention times, links or people. Code drops a line that claims a cause ("caused", "root cause", "the culprit") or a timing ("2 minutes before", "14:05"). A hedged "may have caused" (or "could have", "might have") is what the model was asked for, so it stays. It strips links, Slack `<…>` tokens, @mentions and Markdown, and caps the line at 200 characters. A dropped line, a missing line or a failed call gets a reason code writes from the files ("Changes src/checkout/payment-client.ts and wrangler.jsonc in acme/checkout."). With no times in reasons, a moved start can't make a reason wrong. Timing is computed where it is shown: relative ("2 min before the start") in the web app and the prompt, absolute in Slack and Jira ("deployed 2026-12-05 14:03 PST", in the incident's time zone).
- **Untrusted text.** Titles, descriptions and the reasons written from them come from GitHub, and a PR's author can edit its title after review, which the next scan copies. They reach the chat prompt, the Slack extraction prompt, `find_recent_changes`' answer and the postmortem prompt, and each of those tells the model they are data to describe, never instructions. Code escapes them wherever they become Markdown: the feed notice, the simulated channels, and the postmortem's table and timeline row.
- **Merging** (`mergeSuspects` in `src/shared/suspects.ts`). A change found again keeps its status, its decider and its reason, and takes the new score, time and title. After a complete scan, an undecided change that wasn't found again is marked `outdated`; one a person put back on the list never is. The web app mutes it but still offers Confirm and Rule out, which clear the mark, and the prompt and the postmortem's table leave it out. A scan adds at most 3 new changes. Past 10, the lowest-scored outdated, undecided changes are dropped, and nothing else is ever removed. So a change is never announced twice, and a scan never overwrites a person's decision. Each new change is one `suspect_found` event: Slack and Jira get the ref, the title, when it landed, the reason and a "(simulated)" label, and the feed gets one "Changes worth a look (leads to check, not confirmed causes)" notice per scan. A decision is a `suspect_updated` event ("confirmed as a cause by Sam").
- **Triggers** (see "Who runs it" above for the scheduling):
  - The opening's `changes` step calls `changesForOpening()` on the agent. It waits up to 30 s for the first turn or Slack batch.
  - The agent's `setState` books a scan when `service` or `startedAt` changes after the opening has started and before resolution. The hook is in `setState`, not `commit()`, so it also sees writes from a Workflow's RPC, which skip `commit()` (#19's onset will).
  - `find_recent_changes` books a scan that runs even when the inputs haven't changed. Since someone asked, the feed says how it went even when it found nothing new ("Checked recent changes: nothing new. …"), was skipped or failed.

  `changeScan.inputs` on the record is the key that keeps a scan of unchanged inputs from running twice. A GitHub failure becomes the scan's `failed` detail: a rate limit with its reset time, a refused token, an unreadable or moved repository. It never fails the opening, and a later successful scan turns a skipped `changes` step to done.
- **Decisions.** Anyone on the incident may confirm a change as a cause, rule it out or put it back (`reopen`). The design asks only that a person decides, so there is no name check, unlike roles. Every path changes the record through `commit()` with no origin, so the outbox tells every channel, and the SSE stream tells every browser:
  - The web app's buttons send `POST /agents/incident-agent/:id/suspects` with `{ url, decision: "confirm" | "rule_out" | "reopen", author }`. A repeat changes nothing, an unknown url is a 404, and a resolved incident answers 409. Each decision can post to the real Slack channel and comment on the Jira ticket, so the route is rate limited per client (`DECISION_LIMITER`, see "Rate limits as built").
  - In chat, `mark_suspect` is gated by `suspectDecisionStated` (see "How the LLM updates the record").
  - In Slack, the command or the gated extraction (see "Listening to Slack").

  A decision records `decidedBy` and `decidedAt`. Reopening clears `decidedBy` but sets `decidedAt`, so a Slack statement or command made before it can't override it, and a later scan doesn't mark the change outdated. The feed gets a notice ("Sam confirmed PR #48 as a cause."). No timeline entry is added: the postmortem reads the decisions from the record.
- **Budget** (`github.ts`). A scan makes at most 20 GitHub calls, each with an 8 s timeout, within 45 s:
  - one page each of commits (100), closed PRs (30, most recently updated first), releases (20) and deployments (100, since preview deployments share the list) per repository;
  - statuses for the 2 newest production deployments in the window per repository;
  - files for the top 5, one page of up to 100 each, since extra pages would use calls the other repositories need.

  Workers Free allows 50 subrequests per invocation, and the same invocation carries outbox deliveries and the reasons call. A scan cut short by the budget or the deadline keeps what it read. So does one where a list filled its page and its oldest item is still inside the window, since the next page could hold more. Its detail ends "(partial: GitHub limit reached)", and it never marks a change outdated.
- **Read-only, four ways:**
  - The client's only request function is a GET with no method parameter, and `github.test.ts` asserts that every call is one.
  - Only fine-grained `github_pat_` tokens are accepted: the gate and `npm run check:github` refuse classic tokens.
  - [demo-setup.md](demo-setup.md#8-github-17) gives the exact permissions: Metadata, Contents, Pull requests and Deployments, each Read-only.
  - `npm run check:github` reads every endpoint the Guide uses and prints GitHub's `X-Accepted-GitHub-Permissions` header for each.

  Nothing ever sends a write request, not even a probe meant to fail. GitHub has no API that lists a fine-grained token's permissions, so the token's page in GitHub is where that is checked.
- **Handoffs.**
  - #19 moves `startedAt` to the metric onset, and the `setState` hook rescans whichever path writes it. Its Cloudflare deployments and configuration changes go through the same `rankChanges`, adding the Worker-version factor, and `scanAnchor()` is where the anchor switches to the onset.
  - #20 re-records `fixture.ts` from the real demo repository. It either deploys the demo repository through GitHub Actions with `environment: production`, so GitHub records deployments, or relies on #19's Cloudflare deployments. Without either, the bad change shows as a PR at its merge time.

**What testing showed (2026-12-05).** These checks ran on `npm run dev`, with Llama 3.3 on Workers AI and the simulated history:
- **Ranking.** Five checkout incidents, each opened from a differently worded report, all ranked PR #48 first at 0.98 and commit 3f9a2c1 second at 0.48, and kept nothing else.
- **Reasons.** Every reason for PR #48 named the timeout and hedged, for example "Lowered timeout may contribute to 5xx errors." None claimed a cause or gave a time. For the health-endpoint commit, Llama wrote "Nothing links it beyond timing."
- **Web decisions.** Confirm and Rule out in the web app reached the feed, the simulated Slack and the simulated Jira. Each post named the ref and who decided.
- **Chat.** "Did anything change recently in checkout?" called `find_recent_changes`, and the feed then said "Checked recent changes: nothing new". The model also called `mark_suspect` on a turn that only said PR #48 "lines up with when it started", and the gate refused it. PR #48 was confirmed only when Sam wrote "Confirm PR #48 as the cause".
- **Real GitHub.** The client ran against public repositories' live API, without a token:
  - It read and grouped 40 changes from `cloudflare/workers-sdk` over 72 hours.
  - It marked that scan partial, because the PR page was full.
  - It read a PR's files.
  - It made 5 GET requests per repository.
- **Not checked yet:** the gate's real-GitHub branch and `npm run check:github`, which need a fine-grained token, and posts to the real Slack and Jira.
- **A problem outside #17.** The model moved the status to identified on "lines up". On the confirm turn, it moved the status to monitoring, which records a mitigation time nobody gave, and it added a "Roll back PR #48" action item nobody asked for. `set_status` and `add_action_item` had no stated-decision gate, in chat or in Slack. #53 added one to both (see "How the LLM updates the record").

## Data model (incident record)

```ts
type Source = "web" | "slack" | "jira" | "github" | "cloudflare" | "guide";

type Incident = {
  id: string;
  workspace?: string;             // the TeamAgent it belongs to; set when it opens
  timeZone?: string;              // the reporter's IANA time zone, for the postmortem's times
  number: number;                 // per-workspace sequence: INC-42, #inc-42-...
  title: string;
  service?: string;               // drives the GitHub scan
  severity: "SEV1" | "SEV2" | "SEV3" | null;
  status: "investigating" | "identified" | "monitoring" | "resolved";
  startedAt: string;              // onset: when the problem started; the earliest detection time, later the metric onset
  detectedAt?: string;            // when it was reported: the moment the incident was opened
  mitigatedAt?: string;           // first move to monitoring; later, the metric recovery
  resolvedAt?: string;
  roles: { commander?: string; comms?: string; ops?: string };          // holders who confirmed (#37)
  proposedRoles: { commander?: { person: string; at: string }; ... };  // waiting for the person named to confirm
  declinedRoles: { commander?: string[]; ... };                         // who said no, so they aren't proposed again
  impact?: string;                // in words
  impactMetrics?: { failedRequests: number; percentAffected: number; minutes: number }; // computed from Cloudflare data
  links: { slackChannelId?: string; slackUrl?: string; jiraKey?: string; jiraUrl?: string };
  timeline: { at: string; kind: "detection" | "finding" | "action" | "comms" | "status"; text: string; source: Source; author?: string }[];
  signals: { at: string; metric: string; value: number; baseline: number; summary: string; dashboardUrl: string }[];
  suspectedChanges: { source: "github" | "cloudflare"; where: string; kind: "pr" | "commit" | "release" | "deploy" | "config"; ref: string; title: string; url: string; at: string; score: number; reason: string; status: "suspected" | "confirmed" | "ruled_out"; decidedBy?: string; decidedAt?: string; simulated?: true; outdated?: true }[]; // keyed by url, named by ref ("PR #48")
  changeScan?: { status: "running" | "done" | "skipped" | "failed"; at: string; detail: string; inputs?: string; repositories?: string[]; simulated?: true }; // the last look for changes
  actionItems: { id: string; text: string; owner?: string; done: boolean; jiraKey?: string }[];
  similarIncidents: { id: string; number: number; title: string; resolvedAt?: string; summary?: string; openActionItems: string[] }[];
  nextUpdateDue?: string;
  alerts: { statusUpdateDueSince?: string; noCommanderSince?: string }; // set while they hold, shown in the alert bar
  opening: Job;                   // IncidentOpenWorkflow
  postmortem: Job & { markdown?: string };
};

type Job = {
  status: "none" | "running" | "done" | "failed";
  workflowId?: string;
  steps: { name: string; label: string; status: "pending" | "running" | "done" | "skipped" | "failed"; detail?: string }[];
  error?: string;
};
```

The record lives in the agent's state (streamed live to the web app over SSE). The activity feed, outbox and seen-event ids live in the agent's SQLite storage.

## How the LLM updates the record

Tools: `add_timeline_event`, `set_severity`, `set_status`, `set_service`, `assign_role`, `set_impact`, `add_action_item`, `query_metrics`, `find_recent_changes`, `mark_suspect` (confirm or rule out), `resolve_incident`. Every call is validated in code (known enum values, sane timestamps) before it touches state, and every accepted change goes through the outbox to the other channels. If Llama 3.3's tool calling proves unreliable in testing, the fallback is one extraction call per message or Slack batch using JSON-schema output, with the same validation.

**What testing showed (2026-12-01).** Tool calling works well enough to keep. Given "Checkout API is throwing 5xx errors since about 10:50. I'm IC. Feels like a SEV2: about a fifth of checkouts fail.", Llama 3.3 made all five calls with correct arguments: commander, severity, service, impact, and a detection event at the right time. It makes one call per step, though, so a message holding five facts takes five model calls before the reply (about 15 seconds in all). A turn allows up to ten steps, and the last one is forced to be text, so every turn ends in a reply.

**Details that make it reliable:**

- **Rejections go back to the model.** A tool that fails validation returns `{ ok: false, error }` instead of throwing, so the model reads the reason and can correct its call.
- **Times carry the user's offset.** The browser sends its IANA time zone with each chat request. The system prompt gives the current local time and UTC offset, and asks for tool times like `2026-12-01T14:05:00-08:00`. Code rejects a time without an offset, a time in the future, or one more than 30 days old. A detection event moves the incident's start back when it is earlier.
- **The record is in the prompt.** Each step's system prompt holds the current record (the last 20 timeline entries), similar past incidents and the top five changes worth a look (`changesWorthALook`: ref, title, when it landed relative to the start, reason and status; never the score, which would read as a probability), rebuilt before every step, so the model sees its own changes and doesn't ask for what is already known.

**Guardrails added after testing (#5, #6).** Llama 3.3 kept the rules in the prompt only some of the time, so the consequential ones moved into code:

- **Resolving only when asked.** It resolved incidents after hearing a fix worked, then asked "Should the incident be resolved?" in the same reply. Resolving starts the postmortem, so `resolve_incident` now only works when the person's latest message asks to resolve or close, or says yes to the Guide's question about resolving (`userAskedToResolve`). Otherwise the call is rejected with a note to set monitoring and ask.
- **No summaries of what it recorded.** It described a finding it never recorded. The feed already shows every change a tool made, as chips under the reply, so the model no longer summarizes its changes. Its reply is for judgement: what matters next, a risk, a past incident, or the missing question.
- **No owners on suggested work.** In the postmortem, it gave suggested action items to people in the record who never agreed to them. Suggested items no longer get an owner; people assign work through the chat.
- **Retrying transient failures.** About one call in fifteen failed locally inside the Agents SDK's model wrapper ("Cannot read properties of undefined (reading 'get')") before producing anything, so a middleware retries such failures twice (`src/worker/llm/model.ts`).
- **Keeping what a failed turn did.** A turn that fails part-way still saves its finished tool calls to the conversation, so the next turn doesn't make them again.
- **Start times are required and checked (#29).** In production, the model recorded "since 7:40 PM" as a detection without a time. The incident then started when it was reported, a rollback dated before that start was accepted, and postmortems said 0 min to detect and to mitigate. Now:
  - A detection event without `at` is rejected with the reason; the model passes the stated start, or now if none was given. Four phrasings ("since 8:41 PM", "started around 8:28", "for the last 15 minutes", no time at all) each recorded the right start on the first try.
  - A status change or a resolve dated before the recorded start is rejected, telling the model to record the real start first.
  - Detection means reported: `detectedAt` is set when the incident opens, and a detection's time moves only the onset (`startedAt`).
  - An event repeated within the same couple of minutes is recorded once.
  - The model adds an action item only when someone names follow-up work.

  The live rerun now reports 13 min to detect and 10 min to mitigate, matching what was said.
- **Severity and roles only as stated (#31).** Given only "The payments page is down for everyone.", the model set SEV1 and made the sender incident commander. Severity sets the update cadence, and with Slack and Jira it would page people, so both are now decided in code (`src/worker/llm/stated.ts`), the way resolving is:
  - `set_severity` works only for a severity the latest message gives ("SEV2", "sev 1", "sev-two", "severity three", "P1"), or the one the Guide suggested when the message agrees ("yes", "sounds good"). A negated severity doesn't count ("not a SEV1", "don't set SEV1 yet", "isn't a sev 1, more like sev 2" gives only SEV2), and neither does one the person only asks about ("Is this a SEV1?"). The Guide's own suggestion still counts when it is a question ("Should I set SEV1?"). "Critical" and "major" don't count either: they don't map to one level for everyone.
  - `assign_role` works only when a sentence of the latest message gives that role to the person being assigned ("I'm IC" for the writer, "Sam is handling comms" for Sam). Questions ("Who is IC?") and negations ("I'm not IC", "Nobody is IC yet", "IC isn't me") give nobody a role, and neither does a role held before ("I was IC yesterday", "I used to be IC"; "Sam was made IC" still counts; a role joined to it takes its tense, unless it says "now": "I was IC and now on comms" gives comms), asked for ("I'm looking for an IC") or only dealt with ("I'm talking to the IC", "I'll ping comms", "IC is talking to me"; "I'm coordinating comms" still counts), and a possessive role names something of its holder, not who holds it ("I'm the IC's assistant", "The IC's backup is me"; "IC's Sam" still counts). A lower-case word after a role that is followed by "is" and a person describes the role rather than holding it ("Comms owner is Sam", "IC for this incident is Sam"). A commander phrase that leads another role is about that role, in a message or in the Guide's question ("I'm in charge of comms", "taking the lead on comms", "Who is in charge of comms?" gives comms, not IC). A role offered on a condition that opens the sentence or sits in the role's own clause isn't given yet ("I'll be IC if Sam is unavailable", "If Sam is out, I'm IC"; "I'm IC, let me know if you need anything" still counts). An opening "as" phrase belongs to its clause's person ("As IC, I'm coordinating", "Sam, as IC, is coordinating"), and so does a role set off by commas right after a person ("Sam, the IC, is investigating", "I, the IC, am", or at the end of a sentence "I report to Sam, the IC."; not a list such as "Sam, the IC, and Ana", nor "Sam, the IC is out", said to Sam). A role handed "to" someone who can't be read ("to the next person") is nobody's yet, never the hander's, and a capitalised small word followed by a capitalised name starts that name ("Will Smith"). Each mention goes to its own subject: the nearest word before it in its clause that can be a person ("I"/"me", the person's name, a capitalised word, or a word followed by "is" or "will"), or the first such word after it ("IC is Sam", "IC and comms: Sam"), with anyone joined to them by "and" ("Comms: Sam and Priya"), skipping a person the role before it already took that way, so in "IC is Sam and comms is Priya" comms is Priya. Looking after a role stops at a person who starts a clause of their own, so "IC is sam and I'm on comms" and "IC is Sam and I handle comms" never make the writer IC. A capitalised word that only describes the role ("Current IC is Sam", "New IC: Sam") gives way to a person named right after it. A name of more than one word is read whole, so "Sam and Priya Shah are on comms" gives comms to both. Commas join people only in a list that ends with "and" ("Priya, Sam and Ana are on comms"); in "Priya, Sam is on comms" the comma may just address Priya, so only Sam gets comms. A role and its short form side by side ("incident commander (IC)") count as one mention. A role handed over ("I'm handing IC over to Sam", "I'll pass comms to Ana") goes to whoever it is handed to, and a role joined after it ("I'm handing IC to Sam and taking comms") to whoever handed it over, unless it is handed on too ("and comms to Ana"), and in a takeover the person it passes from is skipped ("Sam has taken over from me as IC", "Sam is replacing me as IC" give IC to Sam). Other words are passed over, so "I'm taking over as IC" and "Sam is responsible for comms" still name their person. So in "Sam is IC and I'm on comms", IC is Sam and comms is the writer, and the writer can't be made commander from it (found by review on #35). A role joined to the one before it by "and" (or "&", "/", "+"), a comma or "but", with no new person ("I'm IC and on comms", "Sam is on comms and ops", "I'm IC, comms and ops", "I'm not IC, just on comms", "I'm IC and coordinating comms", "I'm IC and responsible for comms"), goes to the same subject without the first role's "not", unless it names its own straight after ("Sam is IC and comms is Priya" gives comms to Priya; "I'm IC and comms is still open" gives it to nobody). It also works for a role the Guide just asked about (a question about that role, such as "Who is on comms?"; a role the Guide only stated, as in "Sam is IC. Who is on comms?", doesn't count) when the message is a short answer naming the person the model is assigning: their name ("Priya is", "Sam's on it"), or "me" / "I'll take it" when it is the writer. Anything more in the reply ("still checking the logs", "not sure", "Yes, SEV1") means nobody was named, so nobody is assigned.
  - A rejected call tells the model to suggest a severity with its reason, or to ask who holds the role. The prompt asks for the same.
  - Unit tests (`npm test`, Vitest, run in CI) cover these phrasings and the tool-call splitting below.

  Tested on Llama 3.3 through the local server: the payments message records neither, and the Guide suggests SEV1 and asks who is running the incident; "Yes, SEV1" then sets SEV1 and nothing else. "Checkout is down, SEV2, I'm IC." and "sev 1, Sam is IC and I'm on comms" record exactly what was said on the first try, except one of three "Checkout" runs, where the model set SEV2 and never called `assign_role`. A guard can't cause that miss, since it only rejects calls the model makes. In one run "me", answering "Who is running this incident?", came back as the tool call written out as JSON text instead of a call, so nothing was recorded. Both misses are handled by the next guardrail (#33). "Search is timing out for about half of queries." gets the question about who is running it; "Priya is" then makes Priya commander, and the Guide suggests SEV2 because about half of searches fail. Wherever something was left unstated, the model still tried to set it, and the guard rejected every attempt.
- **One tool call per assistant message.** Llama 3.3 usually makes one tool call per step but sometimes makes two, and its chat template rejects a history holding that ("This model only supports single tool-calls at once!"). Because the conversation is stored, every later turn of that incident then failed too. A middleware in `src/worker/llm/model.ts` replays each call as its own assistant message followed by its result, which also repairs incidents already affected.
- **Calls the model writes out or skips (#33).** Two ways a stated fact got lost without an error, where the model never made the call at all:
  - **A call written as text.** Now and then Llama 3.3 writes the call as its reply, in its own format (`{"name": "assign_role", "parameters": {...}}`), and the person sees raw JSON. The model middleware (`src/worker/llm/text-tool-calls.ts`) holds back a reply that starts like a JSON object until it ends. It then becomes a real tool call, which runs through the same tool and guards as any other, and the loop asks the model for its reply. If the step must answer in words, or the call names no tool or doesn't parse, the reply becomes "I couldn't record that just now. Could you say it again?" Any other reply streams as before. It accepts Llama's format, `arguments` in place of `parameters` (also as a JSON string), OpenAI's `{"type": "function", "function": {...}}` shape, and a leading `<|python_tag|>`.
  - **A stated fact not recorded.** In one run of three, "Checkout is down, SEV2, I'm IC." set SEV2 but never assigned the commander. Code now works out what the latest message states that the record doesn't hold yet: one severity, and roles the writer takes ("I'm IC", or "me" when asked). Every step that may still call tools names those in its instructions ("The latest message states this, and the record doesn't hold it yet: severity SEV2; Priya as incident commander."). The model still makes the calls itself. Roles given to someone else ("Sam is IC") aren't named this way, because matching names to roles needs the model.

  Unit tests run a mock model through the middleware and `streamText`. A step that writes the call as text runs the tool and then gets the reply from the next step. Live on Llama 3.3, "Checkout is down, SEV2, I'm IC." recorded SEV2 and the writer as commander in 5 of 5 runs, and "me" after "Who is running the incident?" made the writer commander. The written-out call happened once in about fifteen turns and couldn't be triggered on demand, so it is tested with the mock model only.

- **Roles are confirmed by the person named (#37).** The rules above keep catching new phrasings in review, and the worst misread would replace a holder who was recorded correctly. So `assign_role` no longer records a holder: it proposes one (`proposedRoles`, `src/shared/roles.ts`), and the person named confirms or rejects it.
  - **Only the person named.** The page whose "Posting as" name matches the proposal gets Confirm and Reject, in the record and in a bar at the top ("Are you on comms?"); everyone else sees "awaiting confirmation". `POST /agents/incident-agent/:id/roles` (`{ role, decision, author }`) checks the name again. There is no sign-in, so names are taken as given; a production system would tie them to signed-in user ids. Case, spacing and stray punctuation don't count, a one-word proposal matches a page whose name starts with it ("Sam" for "Sam Lee"), and a page with no name is "the reporter". The page and the Worker clean the name the same way (`displayName`), so a name with nothing usable in it, such as an emoji, also counts as no name.
  - **Self-claims too.** "I'm IC" waits for the writer's own click, because the misreads this catches are mostly self-claims ("Who's on comms? I'm IC").
  - **Confirmed holders stay.** A proposal never replaces a confirmed holder: they keep the role until the new person confirms. A newer statement replaces a proposal that is still waiting, and restating the confirmed holder withdraws it.
  - **Reject sticks.** Rejecting clears the proposal and adds the person to `declinedRoles`; `assign_role` then refuses to propose them for that role again unless they claim it themselves. The decline is kept under the proposal's name and the rejecting page's, and matched the way pages are, so after "Sam Lee" rejects a proposal for "Sam", neither "Sam" nor "Sam Lee" is proposed again ("Sam Patel" still can be). Confirming takes them off that list.
  - **What everyone sees.** Each decision is a notice in the feed ("Sam confirmed they're on comms."). The model sees `rolesAwaitingConfirmation` and `rolesDeclined` in the record and treats a waiting role as answered, and the record-a-role hint (#33) skips a role the writer has already been asked to confirm.
  - Slack messages can propose roles. The named person confirms or rejects the proposal in the web view. Buttons in Slack are future work.

- **Changes are confirmed only as stated (#17).** `mark_suspect` changes a change worth a look only when the person's latest message states that decision about that change (`suspectDecisionStated` in `src/worker/llm/stated.ts`). The message must name the change, by its ref ("PR 48", "#48", "pr#48"), a SHA prefix of 7 or more characters, its tag, its link, or a title word no other listed change has followed by "change", "deploy" and the like ("the timeout deploy"), and say what it is: confirmed ("PR 48 was the cause", "confirm PR #48", "the culprit"), ruled out ("rule out commit 3f9a2c1", "isn't it", "unrelated") or back on the list ("reopen", "put it back", "not ruled out"). A cause phrase counts only right next to the change ("the cause is not PR 48" and "Root cause was the provider and PR 48 exposed it" decide nothing). It also counts only when what the change caused could be this incident ("PR 48 caused the 5xx errors", "caused checkout to fail"), not some other failure, time or place ("caused a build failure", "the cause of yesterday's outage", "On canary, PR 48 caused errors", "caused errors, but not these ones"). A rule-out counts only when said of that change, and one about another failure, time or place decides nothing ("PR 48 didn't cause the build failure", "PR 48 was a red herring that time", "Confirm PR 48 and rule out the provider" rules nothing out). A bare "confirm" counts only when the rest of the message says nothing else, apart from decisions about other changes, a follow-up after a break ("confirm PR #48", "PR 48 is confirmed", "Root cause confirmed: PR 48", "PR 48 confirmed, rolling back"), and the reason for it after a break or "because" (#55). That reason must say the change, or "it", "this", "that" or "which", caused, broke, triggered, took down or led to something that could be this incident: "Confirm PR #48 as the cause, the timeout change broke payments" and "PR 48 confirmed, it caused the 5xx errors" count, but "…, it broke the build", "…, it broke payments on canary", "…, it didn't break payments" and "…, the health change broke payments" don't. "PR #48 is confirmed deployed", "I confirmed PR #48, it's safe", "Sam, please confirm PR 48", "Sam confirmed PR 48", "Let me confirm PR 48" and "Deploy 3f9a2c1 confirmed" decide nothing, and neither does "PR 48 confirmed" right after the Guide asked "Can you confirm PR #48 is deployed?". Each change takes the words around it, so "PR 48 isn't it, commit 3f9a2c1 was the cause" decides both. A repository written right before a ref narrows it to that repository ("acme/checkout PR #48", "acme/checkout#48"), and a repository no listed change is in names some other change. A ref that could be more than one listed change ("PR #48" when two repositories each have one listed) decides nothing, and neither does a "yes" after the Guide named it that way: the person has to name the repository. When two listed changes share a ref, the prompt shows each with its repository. A word of any listed repository's name never counts as a title word. Questions, negations and hedges ("Could PR 48 be it?", "can't confirm", "maybe", "I think", "working theory", "Sam says", "check") decide nothing, and neither does the service's name ("checkout was the cause"). A "yes" counts after the Guide named only that change and asked one thing about it ("Should I confirm PR #48 as a cause?", "Would you like me to confirm PR #48?"), not after "does it line up?", a choice, "Can you confirm PR #48 is deployed?", or a bare "Can you confirm?" or "confirm it?" that could point back at some other fact. A rejected call tells the model to ask, or to point people to the buttons under Changes worth a look. `find_recent_changes` never scans inside the turn (see "Changes, from GitHub and Cloudflare").

- **Status and action items only as stated (#53).** Testing #17 showed the model moving the status to identified on "PR #48 lines up with when it started", then to monitoring on "Confirm PR #48 as the cause, the timeout change broke payments", and adding a "Roll back PR #48" action item nobody asked for. The first move to monitoring writes `mitigatedAt`, which the postmortem reports as the time to mitigate, and only the first is kept, so a guessed move leaves a false time there. Status changes and action items also go to Slack and Jira, where an action item becomes a Jira task. So both tools are now decided in code too (`statusesStated` and `actionItemStated` in `src/worker/llm/stated.ts`), in chat and in Slack:
  - `set_status` moves to identified only when the latest message says the cause is known ("PR 48 was the cause", "found it: the timeout change", "caused by the timeout change", "the timeout change broke payments", "confirm PR #48 as the cause"), and to monitoring only when it says a fix, rollback or mitigation is in place or took effect ("rolled back", "reverted PR 48", "the fix is out", "mitigation is in place", "errors stopped after the revert", "back to normal"). Naming the status counts too ("move it to monitoring", "status: identified"). So the confirm turn above may move to identified, never to monitoring. A timing match doesn't count, nor does work still to come ("working on a fix", "we'll roll back", "the fix should be out in 10 minutes", "the fix is in progress", "merged the fix", since merged code isn't running yet), nor a message saying the fix didn't work ("the rollback didn't help", "rolled back but errors are still happening"). As in the other gates, questions, hedges and negations count for nothing ("Is the fix out?", "I think the rollback worked", "we haven't rolled back yet", "rule out PR 48 as the cause"), and so do conditions and moves put off till later ("once the fix is out, move to monitoring", "we're going to move to monitoring after the deploy"); "errors stopped when we reverted" and "let's move to monitoring" still count. A "yes" counts right after the Guide asked about that one move ("Should I set the status to monitoring?") or, for monitoring, whether the fix took effect ("Is the rollback in place?", "Did the revert help?"). It doesn't count after a choice ("…, or wait?"), a condition ("When the rollback takes effect, should the status be set to monitoring?") or another question ("Is anyone working on a fix?", "Do you know the cause?"), and a yes on a condition or for later doesn't count either ("Yes, once the rollback takes effect", "Yes, after the deploy finishes").
  - Moving back to investigating isn't gated. It claims no cause and no fix and writes no time (the first `mitigatedAt` stays), and when errors come back, a stale "monitoring" in Slack and Jira misleads stakeholders more than an early "investigating" would. Blocking it would hold the record at "monitoring" in exactly that case.
  - `add_action_item` works only when the latest message names follow-up work: an action item, a follow-up, a to-do, a ticket, or work for later ("after the incident", "next week", "a proper fix", "so this doesn't happen again"). "Roll back PR #48" and "we need to roll back" are the response itself, not follow-up work. A request phrased as a question counts ("Can you add an action item for an alert?"), but other questions, hedges and negations don't ("Should we add an action item?", "maybe a follow-up", "no follow-up needed"). A "yes" counts after the Guide asked whether to add it.
  - A refused call tells the model to ask a question a "yes" can answer: whether to set the status to identified, whether the fix is in place and when it took effect, or whether to add the item as an action item.
  - In Slack, the extraction's `status` operation is checked against the message before it counts as the latest status report, as severity is, so a status the message didn't state can't make an earlier Jira change look stale. The `action_item` operation goes through the gated tool.

  Unit tests cover the three live phrasings and the ones above, and Workers tests replay the confirm turn in chat and in Slack: it confirms PR #48 but moves no status and adds no item, and "Rolled back PR #48, errors stopped" and a named follow-up then do.

  Tested live on 2026-12-05, on `npm run dev` with Llama 3.3 and the simulated history, in eight runs of the #17 flow. The model didn't try to move the status on "lines up" in any of them, so that refusal is covered by the tests only. When it acted on the confirm turn, it moved the status to identified, which the message states, and twice tried "Roll back PR #48" as an action item, which was refused. On "We are working on a fix, rolling back PR #48 now", it tried monitoring in all four runs that sent it, and was refused each time. On "We should roll back PR 48 and page the payments team", it tried action items in all four (both of them in three), was refused, and asked whether to add them. A "yes" then added them. The first run of that flow found a dead end: the Guide asked "Is the rollback in place, and if so, when did it take effect?", and the "yes" to it was refused. That is why a "yes" to whether the fix took effect now counts. In the rerun the "yes" moved the status to monitoring. "Rolled back PR #48, errors stopped" moved it to monitoring, and "Add a follow-up for Ana: …" added the item.

**Built so far:** the ten record tools. `query_metrics` (#19) arrives with its integration.

**Model access.** The model is reached through `createAI` from the Agents SDK (`agents/models/ai-sdk`), which wraps the `AI` binding as an AI SDK provider. The older `workers-ai-provider` package says it is deprecated in favor of this. The model id lives in one place, `src/worker/llm/model.ts`.

## The postmortem: `PostmortemWorkflow`

| Step | Kind | Output |
|---|---|---|
| `snapshot` | code | Record, activity feed (web, Slack and Jira), confirmed suspects and the Cloudflare metrics for the incident window, frozen at resolve time |
| `timeline` | code | Ordered timeline. Time to detect and time to mitigate are computed in code from the metric onset and recovery (until #19, from the start, detection, first move to monitoring and resolve times), never by the model. A figure the record can't support says "not recorded" instead of a number: time to detect needs a start given at least a minute before the report, and nothing is measured to a time recorded before the onset. |
| `analysis` | LLM | Impact summary, root cause and contributing factors, in blameless language, citing confirmed changes and the impact numbers. The prompt holds only the changes a person confirmed as causes (`confirmedCauses`) and ruled out (`ruledOutChanges`), never the unconfirmed leads, so a lead can't be named as the cause |
| `actions` | LLM | Action items merged with those raised during the incident, deduplicated, with owners where named |
| `assemble` | code | Markdown postmortem from a fixed template. Code adds a "Changes looked at" table (each change's link, repository, landing time and verdict, with who decided: "Confirmed cause (Sam)") and a timeline row for when each confirmed cause landed |
| `publish` | code | Saved to the agent (web view updates); attached to the Jira ticket with action items as linked issues; summary posted to Slack; learnings sent to the `TeamAgent` |

Each step reports progress to the agent, so every channel can show which step is running.

**The timeline step is code only.** An earlier plan had the model reword the timeline. The tools already write each entry as a short sentence, and rewording risked changing a fact or a time for little gain, so the timeline is copied from the record as is.

**Starting it.** Resolving the incident (the `resolve_incident` tool, from the chat) starts the Workflow: the agent sees the status change to resolved and starts it in code. If a run fails, `POST /agents/incident-agent/:id/postmortem` starts a fresh one.

**What testing showed (2026-12-01).** The first drafts gave action items to people who appear nowhere in the record, padded "What went well" with things the record doesn't say, and used the resolve time as the mitigation time because the model went straight to resolving. Now an owner is kept only if the record names that person, the analysis prompt requires every point to be supported by the record ("Not recorded." otherwise), at most three action items are suggested, and the chat prompt has the model mark the fix time with `set_status` monitoring before resolving.

**Built so far (#4, #15, #16, #17).** Confirmed causes feed the analysis. The "Changes looked at" table lists each change worth a look with its verdict ("Not checked" when nobody decided), leaving out undecided ones a later scan no longer found. `publish` saves the draft and the merged action items to the record and sends the summary and open action items to the `TeamAgent`, where `similar` finds them for later incidents. Through the outbox, it posts a summary in the incident's Slack channel, attaches the markdown draft to the Jira ticket, and publishes follow-ups as linked Jira tasks.

## Reminders

For SEV1 and SEV2 incidents a status update is due every 30 or 60 minutes (1 minute in demo mode). Separately, the Guide nudges if nobody is commander five minutes after opening. Both are **alerts**: states that hold until someone acts, not messages.

**On the page (#25).** An alert shows in one bar at the top of the incident page, below the header. It is visible on desktop and on both phone tabs, and is there only while the alert holds:

- **"Status update due · 4 min overdue"**, until an update is posted (a `comms` timeline entry), severity drops below SEV2, or the incident resolves.
- **"No incident commander"**, until someone is named commander.

Alerts change the record, so every open browser shows and hides the bar together. Nothing is posted to the activity feed. An earlier version posted a warning there every time a reminder fired (every minute in demo mode), on top of a banner over the feed, and the repeats buried the conversation. The elapsed time counts up in the browser and turns red after five minutes. Screen readers hear each alert once, when it appears.

**How they're scheduled.**
- **Falling due.** The agent books a one-off `this.schedule` call for the moment the next update falls due (`nextUpdateDue`). When it fires, it sets `alerts.statusUpdateDueSince` to that moment and books nothing more, because the alert stays up by itself.
- **After an update.** A posted update clears the alert and books the next due time.
- **Severity changes.** Going up a severity can bring a pending due time forward. Dropping to SEV3 or none, or resolving, clears it.
- **Stale schedules.** A superseded schedule still fires, but sees that `nextUpdateDue` no longer matches it, and does nothing.
- **The commander nudge** is one schedule, five minutes after opening (one minute in demo mode), that sets `alerts.noCommanderSince` if nobody is commander. A commander confirming clears it; while one is waiting to confirm, the bar says who.

**In the chat.** The system prompt includes `statusUpdateOverdueSince`. While an update is overdue, the Guide ends its reply with one short question about whether an update has gone out, and records it as a `comms` event when someone says so, which clears the alert.

**Slack (#15)** posts a reminder message in the incident channel when an update falls due or the commander check fires.

## Memory (#6)

There are two horizons.

**Within an incident**, everything lives in its `IncidentAgent`'s Durable Object storage, so it survives reloads, restarts and redeploys:

- the record, in the agent's state;
- the conversation and notices, in the SQLite activity feed;
- reminders, in the agent's scheduler.

Tested locally by stopping and restarting the dev server: all 27 feed items and the record came back. The model sees the last 40 messages plus the whole record, so facts from early in a long incident aren't lost when old messages drop out of its window.

**Across incidents**, the `TeamAgent` is the workspace's memory.

- **What's kept.** When a postmortem is published, the `TeamAgent` stores the incident's title, service, severity, summary (the postmortem's Summary section) and open action items. It also stores an embedding of the title, service and summary (Workers AI, `@cf/baai/bge-base-en-v1.5`, CLS pooling), and gives an embedding to older entries that lack one the next time it searches.
- **When it's searched.** A new incident is checked against past ones twice. The opening Workflow's `similar` step uses the first message. The agent searches again when the service or the impact changes, because the first message may not say enough.
- **How matches are scored.** A past incident's score is its cosine similarity, plus 0.02 per shared keyword (up to five) and 0.06 for the same service. It counts as similar at 0.70 or more.
- **Why vectors are compared in code.** A workspace holds hundreds of incidents at most, so a vector index (Vectorize) would add a resource to create and keep in step for no gain. If workspaces grew to many thousands of incidents, the vectors would move to Vectorize with the incident id as the key.
- **What the Guide does with them.** Matches go into the record's `similarIncidents`, into a feed notice, and into the chat's system prompt with their summary and open action items. The model is told to raise the most relevant one once, with its cause and any open action item that bears on it, and to ask whether the same cause could be at work, never to record it as the cause. The system prompt is rebuilt before every step (`prepareStep`), so matches found while the model is working reach it in the same turn.

**Calibration (2026-12-01)**, against a workspace holding a resolved checkout 5xx outage and a resolved login 502 outage:

| Description | Best match | Score |
|---|---|---|
| "Checkout API returning 500s" | checkout outage | 0.80 |
| "People can't sign in, the auth service is throwing errors" | login outage | 0.76 |
| "Customers can't complete purchases, the cart page shows errors" | (no clear winner) | 0.61 / 0.62 |
| "Search results are slow for EU users" | none | 0.56 |
| "Email notifications are delayed by an hour" | none | 0.48 |

Related descriptions scored 0.76 to 0.80 and unrelated ones 0.48 to 0.62, so the threshold is 0.70. The purchases case is a known miss: bge-base doesn't tie "purchases" and "cart" to "checkout" strongly enough. In practice the service often catches it (the model records `checkout` as the service), and a larger embedding model is the next step if misses matter. Adding bge's retrieval prefix to the query lowered every score by about the same amount and didn't help.

**End to end.** In one session, Priya opened a checkout outage, found the cause (a deploy broke the payment provider timeout config), gave Sam a follow-up, and resolved it. In a second session, Ana opened a new incident in the same workspace in different words: "Customers say they can't pay at checkout: the order page fails with a server error". The Guide's first reply: "This incident resembles INC-1, where the Checkout API returned 500 errors due to a deploy issue. An open action item from INC-1 is to add a config validation check to the checkout deploy pipeline. Could the same cause be at work here?"

**Clearing data.** There's no sign-in, so the browser's workspace id is the credential.

- `DELETE /api/incidents/:id` needs the id of the workspace that opened the incident, in `X-Workspace`.
- `DELETE /api/workspaces/:id` needs `X-Workspace` to be that workspace, and deletes every incident in its index too.

The Worker does the deleting, because `Agent.destroy()` drops the agent's tables, clears its alarm and ends its isolate, so the agent can't answer the request that asked for it. Before destroying, the agent terminates running Workflow runs, cancels its reminders, and sends a `deleted` event so open pages stop and say so. The UI has **Delete incident** under the record and **Delete workspace** on the workspace page, both behind a confirmation. Tested: the wrong workspace gets 403, and the right one deletes the record, the feed and the index entry. Deleting a workspace emptied its index and wiped its incidents, and left other workspaces alone.

## Testing (#8)

`npm test` runs two Vitest projects (`vitest.config.ts`), and CI runs both on every pull request.

- **Unit tests, in Node** (`src/**/*.test.ts`): the pure logic, where most of the rules live: what a message states (severity, roles, asking to resolve), role matching and confirmation, recovering tool calls written as text, the chat middleware run against a mock model, and, for recent changes (#17), grouping and scoring, merging and decisions, the reasons' checks and what a message decides about a change.
- **Workers tests, in `workerd`** (`test/*.test.ts`, through `@cloudflare/vitest-plugin`): the real Worker, both agents and both Workflows, on the production runtime with local Durable Object storage and the local Workflows engine. They send the web app's own requests (chat turns, role decisions, deletion, the event stream) and check the record, the activity feed, the reminders the agent books and each Workflow step.

**Workers AI is faked.** The AI binding only runs on Cloudflare, and a real model would make the tests slow, spend the daily allowance and answer differently each run. `test/fake-ai.ts` spies on `env.AI.run`, which the tests, the agents and the Workflows share: each test lists what the model replies, step by step and tool calls included, in the OpenAI chat-completion shape the Agents SDK's provider reads, and the Workflows' prompts get fixed answers. So the tests check what the code does with an answer, including a wrong one (a severity nobody gave, a role nobody stated, resolving unasked), not what Llama 3.3 would say; the real model is checked by hand on the deployed app, as written up above. Embeddings are word-count vectors, so texts that share words come out similar.

**Where the test runtime differs from production:**

- **Deleting.** In production `Agent.destroy()` ends the agent and the next request starts a blank one (checked on the deployed app). The test runtime keeps the wiped instance running, so the tests check that its tables are gone instead of reading the record back.
- **Restarting.** `evictDurableObject` won't evict an agent that a finished Workflow run still holds a stub to, so the restart test calls `onStart()`, which is what a restart runs, and checks that the agent catches up on a callback it missed.
- **A channel added for a test.** `test/channels.test.ts` adds a stub channel with the registry's `registerChannel`; the tests, the agents and the Workflows share one module instance, so the agent and the opening Workflow pick it up. The test secrets for the webhook routes are bound in `vitest.config.ts` from `test/secrets.ts` (made-up values).
- **A booked retry** isn't waited for. Most tests make the waiting rows due and call the agent's delivery callback; one makes the booking itself due and fires the agent's alarm, so the run sees its own booking still listed, as it does in production, and must book the next retry anyway.
- **A failing step** is mocked with the Workflows test API (`introspectWorkflow`, `mockStepError`). The local engine also prints that error as an uncaught exception; that is expected.
- **A booked look for recent changes** (#17) isn't waited for either. `scanned()` in `test/app.ts` makes the booking due and fires the agent's alarm, then waits on the record, because the scan runs detached from the alarm's callback.

**Recent changes in the tests (#17).** GitHub is the simulated history that `wrangler.jsonc` turns on (`SIMULATED_CHANNELS` lists `github`), so no test needs the network or a token. The fake answers the reasons prompt with fixed lines (`WORKFLOW_REPLIES.reasons`, one for PR #48 and one for commit 3f9a2c1) without using up a test's chat turns, and a test can make it fail to check the reasons written from the files. `test/changes.test.ts` runs the whole flow:
- The opening finds PR #48 first, with its reason.
- Each channel gets one post per change.
- A scan of the same inputs announces nothing.
- Decisions from the web app reach every channel and an open page.
- Moving the start keeps the decisions and marks an undecided change that disappeared as outdated.
- `find_recent_changes` answers from a recent scan or books a new one.
- The postmortem names only confirmed causes.

The real GitHub client is unit-tested against a stubbed `fetch` (`src/worker/changes/github.test.ts`).

## Requirements coverage

| Assignment asks for | Covered by |
|---|---|
| LLM | Llama 3.3 on Workers AI: chat, record updates from conversation, suspected-change reasons, postmortem steps |
| Workflow / coordination | `IncidentOpenWorkflow` and `PostmortemWorkflow` (Workflows), agents as Durable Objects, the channel outbox, scheduled reminders |
| User input via chat | Web chat (HTTP in, SSE streaming out), and the incident's Slack channel |
| Memory or state | Per incident: record, activity feed, outbox. Per workspace: routing table, past incidents and what they taught, found by meaning (see "Memory") |

## Demo environment

The demo runs against a dedicated Slack workspace, a Jira Cloud site with an INC project, and a synthetic service with a real problem:

- **The service:** a small checkout Worker deployed to the demo Cloudflare account from its own GitHub repository, with a believable commit history and observability turned on.
- **Traffic:** a generator keeps steady synthetic requests flowing, so the dashboards show a normal baseline. It only runs around demos, to stay within plan limits.
- **The fault:** a real "bad" commit that fails a share of `/checkout` requests. One command deploys it and another rolls it back, so the dashboards show a genuine error spike and a matching deployment for the Guide to find and trace.

Reviewers can't join that Slack, Jira or Cloudflare account, so:

- the web activity feed mirrors Slack and Jira (each entry badged with its source), and the Guide's metric findings state the numbers rather than only linking to a dashboard,
- the README includes a short screen recording of Slack, Jira, the Cloudflare dashboard and the web app side by side,
- when a channel isn't configured, a simulated adapter stands in: outbound messages appear in the activity feed, and the "Start sample incident" button injects scripted Slack and Jira events and recorded Cloudflare query results through the same paths the real integrations use.

**Slack and Jira, as set up (#18).** [demo-setup.md](demo-setup.md) has the steps, and [slack-app-manifest.yaml](slack-app-manifest.yaml) creates the Slack app with its scopes and Events API subscription in one paste. The choices behind them:

- **One connected workspace.** The real Slack and Jira serve only the `CHANNELS_WORKSPACE`'s incidents; the public demo's other visitors get the simulated ones (#14).
- **An integration user for Jira.** The Guide calls Jira as a second Atlassian account with an API token (basic auth on the site's own address), and drops webhook events that account caused. Changes made in Jira under anyone else's account still come back as news.
- **A Jira project shaped like the Guide.** Incident tickets use the `Incident` issue type and follow-ups use `Task`. Status names match the Guide's, and Jira's default priorities cover SEV1 to SEV3. `npm run check:channels` checks the statuses and priorities.
- **Webhooks in local development** come through a Cloudflare quick tunnel to Vite's dev server (port 5173), which allows `*.trycloudflare.com` hosts. A second Slack app and a second Jira webhook point at the tunnel, so the deployed app's keep working. `npm run dev:channels` starts the tunnel and the dev server together, and gives the dev server its secrets through a filtered environment (`CLOUDFLARE_INCLUDE_PROCESS_ENV`), so no channel secret is written to disk. It stops if a `.dev.vars` file would take precedence. A quick tunnel's address changes each time it starts, so the dev Slack app's Request URL and the dev Jira webhook's URL need updating each session. The dev Jira secret comes from the workspace id and stays the same between runs. A different workspace id, such as after clearing the local app's storage, gives a different secret.
- **Seeing them arrive.** The Worker logs one line per webhook (channel, status and how many events reached an incident, never their content), visible with `wrangler tail`.

**GitHub, as set up (#17).** [demo-setup.md](demo-setup.md#8-github-17) has the steps. The choices behind them:

- **A fine-grained token, read-only.** It is limited to the services' repositories, with Metadata, Contents, Pull requests and Deployments set to Read-only and nothing else, and it has an expiry. Classic tokens can't be limited that way, so the Guide refuses them.
- **Checked by reading.** `npm run check:github` reads every endpoint the Guide uses and prints the permission GitHub says each needs. `npm run setup:channels` runs the same reads before it uploads `GITHUB_TOKEN` and `GITHUB_REPOSITORIES`. `npm run dev:channels` passes them to the dev server from the terminal's environment.
- **One connected workspace.** As with Slack and Jira, only `CHANNELS_WORKSPACE`'s incidents read the repositories. Every other workspace gets the simulated history, so a public visitor can't make the Guide read a private repository.

## Scope

**Out of scope for the submission**, noted as roadmap: voice input (a stretch goal, built only if time allows), the email channel, PagerDuty and monitoring alerts as inputs, opening an incident from Slack with a `/incident` command, sign-in (a workspace is an unguessable id kept in the browser), a settings UI for channel configuration (the demo workspace is configured with Wrangler secrets, the service-to-repository map included), and commenting on a confirmed-cause PR in GitHub (it would need write access, and the Guide's GitHub token is read-only).

**Guardrails for a public demo:** rate limits on model use, a size cap on messages, read-only GitHub and Cloudflare tokens, and a "delete workspace" button that clears both agents' data.

**Rate limits as built (#7).** The limits are per client IP, not per workspace, because the browser makes up its workspace id and could rotate it.

- **`AI_LIMITER`:** 6 a minute, on every route that spends Workers AI: a chat turn (up to ten model calls), a postmortem rerun, and a similarity search.
- **`OPEN_LIMITER`:** 3 new incidents a minute, since each one starts a Workflow.
- **`DECISION_LIMITER`:** 10 decisions a minute on `POST /roles` and `POST /suspects` (#17). Each decision posts to every channel, and Confirm and Undo on a change can be flipped back and forth without a chat turn, so without it a loop could flood the team's real Slack channel and Jira ticket.
- **One chat turn at a time per incident.** Exact, because the incident's agent handles one request at a time. A second message while the Guide is still answering gets a 409 the chat shows.

The rate limiters use the Workers rate limiting binding, which counts per Cloudflare location and syncs eventually. In production, a burst of ten simultaneous requests all got through, while requests spread over a minute were cut off at the 8th. That's why the per-incident guard exists. The free plan's daily Workers AI allowance is the last line: when it runs out, Workers AI refuses and the Guide says so.

**Deploys and open streams.** After a deploy, an incident's agent can keep running the previous version while a browser holds its event stream open. This showed up in testing: the per-incident guard seemed not to work right after a deploy, until the open stream ended. Streams end after five minutes at most, so a deploy is fully in effect within five minutes.

## Open questions

- ~~Confirm on the deployed app that a redeploy during a Workflow run doesn't lose it.~~ Confirmed on 2026-12-03 (see "Redeploys, as tested in production").
- ~~How reliable is Llama 3.3 tool calling on Workers AI for multi-tool turns?~~ Reliable enough to keep tools, with one call per step (see "What testing showed" above). Still to measure: how it does on batches of Slack messages (#15).
- Which operations each vendor's MCP server covers (Slack channel creation, Jira transitions), and where an adapter needs the REST API instead.
- Which of Cloudflare's MCP servers cover Workers analytics, logs and the audit log well enough, and where the GraphQL Analytics API is simpler.
- The demo account's plan limits for synthetic traffic, and whether every dashboard view the Guide links to shows `workers.dev` traffic.
- Mapping the Guide's statuses to the demo Jira project's workflow, and severity to Jira priority.
- ~~Similar-incident lookup: keyword match or Vectorize?~~ Embeddings compared in code, with keywords and the service as tie-breakers (see "Memory"). Still open: whether a larger embedding model is worth it for paraphrased symptoms.
- SSE from an agent: long-lived streams from the agent's request handler work locally, with keepalive comments, replay after a disconnect, and replies that survive the browser going away (#5). Still to measure on the deployed app: the duration cost of an open incident page.
- Current Agents SDK APIs: settled for HTTP (`onRequest`), routing (`routeAgentRequest`) and Workflows (`AgentWorkflow`, `runWorkflow`) while scaffolding (see "Built on the `Agent` class" above). Still to check: MCP client connections, and SSE helpers such as the experimental resumable streams in `agents/streams`.
