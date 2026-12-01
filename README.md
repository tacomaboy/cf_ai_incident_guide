# Incident Copilot

> An AI teammate for whoever is running an outage, built on Cloudflare Workers AI, Agents and Workflows for Cloudflare's AI application assignment.

During an incident, you talk to the copilot the way you would in an incident channel. It keeps a structured, live record (severity, status, roles, impact, timeline, action items), asks what an experienced incident commander would ask, and reminds you when a status update is due. When you resolve the incident, a durable Workflow drafts a blameless postmortem from the record. It also remembers past incidents, so it can tell you when this one looks familiar.

**Status:** designed, not built yet. See the [design doc](docs/DESIGN.md); work is tracked in [GitHub Issues](https://github.com/tacomaboy/cf_ai_agents/issues).

## How it meets the assignment

| Component | How Incident Copilot covers it | Status |
|---|---|---|
| LLM | Llama 3.3 70B on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`): chat, tool calls that update the incident record, postmortem writing | Not started ([#3](https://github.com/tacomaboy/cf_ai_agents/issues/3)) |
| Workflow / coordination | An `IncidentAgent` Durable Object per incident (Agents SDK) with scheduled reminders, and a `PostmortemWorkflow` (Workflows) for the multi-step postmortem | Not started ([#4](https://github.com/tacomaboy/cf_ai_agents/issues/4)) |
| User input (chat or voice) | Chat beside a live incident panel, served by the Worker and connected over WebSocket | Not started ([#5](https://github.com/tacomaboy/cf_ai_agents/issues/5)) |
| Memory or state | Incident record and chat per incident in the agent's SQLite storage; a `TeamAgent` per workspace remembers past incidents and their learnings | Not started ([#6](https://github.com/tacomaboy/cf_ai_agents/issues/6)) |

## Running it

Instructions for running locally (`npm run dev`) and a link to the deployed app will land here once the Worker is scaffolded.

## Prompt history

[PROMPTS.md](PROMPTS.md) holds every prompt given to the AI coding agent, verbatim. A Claude Code hook appends each one as it is submitted.
