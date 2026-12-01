# Incident Copilot: design

## The problem

During an outage, the incident commander is doing three jobs at once: fixing the problem, coordinating people, and keeping a record. The record suffers first. Timelines get rebuilt from chat scrollback afterwards, status updates go out late, and the postmortem is written days later from memory.

## What it does

Incident Copilot is an AI teammate for whoever is running the incident. You open an incident and talk to it the way you would in an incident channel:

> "Checkout API returning 502s in Frankfurt since about 14:02. I'm IC."
> "Ana is on comms. Deploy 4812 went out at 13:58."
> "Rolled back 4812, error rate dropping."

From that, the copilot keeps a structured, live incident record: severity, status, roles, impact, a timestamped timeline and action items. It behaves like an experienced incident commander at your shoulder: it asks what's missing ("Has a customer update gone out?"), reminds you when a status update is due, and points out when this looks like an incident the team has had before. When you resolve the incident, a durable Workflow drafts a blameless postmortem from the record, which you can then refine in the chat.

Anyone with the incident link sees the same live record, because every browser connects to the same agent.

## Two-minute demo

1. **Open** a new incident and describe the symptom. The panel fills in: title, suggested severity, the first timeline entry, you as commander.
2. **Coordinate.** Name a comms owner and mention a suspicious deploy. Roles and timeline update; the copilot asks about customer impact.
3. **Reminder.** A "status update due" nudge arrives on schedule (shortened in demo mode).
4. **Resolve.** Report the rollback and recovery, then resolve. The postmortem Workflow's steps tick by in the panel and the draft appears.
5. **Memory.** Reload the page: everything is intact. Open a new incident with a similar symptom: the copilot links the earlier incident and its open action items.

A "Start sample incident" button replays steps 1 to 4, so reviewers can see it without typing a scenario.

## Architecture

```mermaid
flowchart LR
  B["Browser: chat + live incident panel"] -->|WebSocket| W[Worker]
  W -->|routes /agents/*| IA["IncidentAgent (Durable Object)<br/>one per incident: chat + incident record in SQLite"]
  IA -->|Llama 3.3 + tools| AI[Workers AI]
  IA -->|on resolve| WF[PostmortemWorkflow]
  WF -->|LLM steps| AI
  WF -->|progress + draft| IA
  IA <-->|similar past incidents| TA["TeamAgent (Durable Object)<br/>one per workspace: incident index + learnings"]
  WF -->|summary + learnings| TA
```

| Piece | Cloudflare product | Responsibility |
|---|---|---|
| Worker | Workers + static assets | Serves the UI and routes WebSocket and HTTP requests to agents. |
| `IncidentAgent` | Agents SDK (Durable Object) | One per incident. Owns the chat, the incident record and its reminders. Calls the LLM with tools that update the record. Broadcasts state to every connected browser. |
| `TeamAgent` | Agents SDK (Durable Object) | One per workspace. Index of all incidents and the learnings from their postmortems; answers "have we seen this before?" |
| `PostmortemWorkflow` | Workflows | Turns a resolved incident into a postmortem through durable, individually retried steps. |
| LLM | Workers AI, `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Chat replies, tool calls that update the record, postmortem writing. |

**Why this split.** The chat and the incident record need one consistent owner with live connections: that's a Durable Object, through the Agents SDK. Writing a postmortem is a slow, multi-step job that must survive a redeploy halfway through and should retry one failed LLM call rather than start over: that's a Workflow. Cross-incident memory has a different lifetime and owner than any single incident, so it gets its own agent.

## Data model (incident record)

```ts
type Incident = {
  id: string;
  title: string;
  severity: "SEV1" | "SEV2" | "SEV3" | null;
  status: "investigating" | "identified" | "monitoring" | "resolved";
  startedAt: string;            // ISO time
  resolvedAt?: string;
  roles: { commander?: string; comms?: string; ops?: string };
  impact?: string;
  timeline: { at: string; kind: "detection" | "finding" | "action" | "comms" | "status"; text: string }[];
  actionItems: { id: string; text: string; owner?: string; done: boolean }[];
  nextUpdateDue?: string;
  postmortem: { status: "none" | "drafting" | "ready" | "failed"; step?: string; markdown?: string };
};
```

The record lives in the agent's state (synced live to the UI); chat messages live in the agent's SQLite storage.

## How the LLM updates the record

The model gets tools: `add_timeline_event`, `set_severity`, `set_status`, `assign_role`, `set_impact`, `add_action_item`, `resolve_incident`. Every tool call is validated in code (known enum values, sane timestamps) before it touches state, so a bad call can't corrupt the record. If Llama 3.3's tool calling proves unreliable in testing, the fallback is a separate extraction call per message using JSON-schema output, with the same validation.

## The postmortem Workflow

| Step | Kind | Output |
|---|---|---|
| `snapshot` | code | Incident record and transcript, frozen at resolve time |
| `timeline` | LLM + code | Cleaned, ordered timeline. Time to detect and time to mitigate are computed in code, never by the model. |
| `analysis` | LLM | Impact summary, root cause and contributing factors, in blameless language |
| `actions` | LLM | Action items merged with those raised during the incident, deduplicated, with owners where named |
| `assemble` | code | Markdown postmortem from a fixed template |
| `publish` | code | Draft saved to the `IncidentAgent` (UI updates live); summary and learnings sent to the `TeamAgent` |

Each step reports progress to the agent, so the panel shows which step is running.

## Reminders

When severity is set to SEV1 or SEV2, the agent schedules recurring "status update due" reminders (every 30 or 60 minutes; 1 minute in demo mode), plus a one-off nudge if nobody is commander after five minutes. Reminders are cancelled when the incident resolves.

## Requirements coverage

| Assignment asks for | Covered by |
|---|---|
| LLM | Llama 3.3 on Workers AI, for chat, tool calls and postmortem steps |
| Workflow / coordination | `PostmortemWorkflow` (Workflows), agents as Durable Objects, scheduled reminders |
| User input via chat | Chat UI served by the Worker, over WebSocket |
| Memory or state | Incident record and chat per incident; incident index and learnings per workspace |

## Scope

**Out of scope for the submission**, noted as roadmap: sign-in (a workspace is an unguessable id kept in the browser), integrations (Slack, PagerDuty, monitoring alerts as timeline input), and editing the postmortem outside the chat.

**Guardrails for a public demo:** per-workspace rate limits on LLM calls, a size cap on messages, and a "delete workspace" button that clears both agents' data.

## Open questions

- How reliable is Llama 3.3 tool calling on Workers AI for multi-tool turns? Decides between tools and the extraction fallback (#3).
- Similar-incident lookup: keyword match over the index for the MVP; Vectorize embeddings if it misses obvious matches (#6).
- Current Agents SDK APIs for chat agents and for starting Workflows from an agent: check the docs when scaffolding (#2).
