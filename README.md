# Incident Guide

> An AI teammate for whoever is running an outage, working across Slack, Jira, GitHub, Cloudflare dashboards and the web. Built on Cloudflare Workers AI, Agents and Workflows for Cloudflare's AI application assignment.

Opening an incident sets up the room: a Jira ticket and a dedicated Slack channel, linked to each other and to a live web view. The Guide listens to the Slack channel and the web chat and keeps one structured record (severity, status, roles, impact, timeline, action items), then keeps Slack, Jira and the web view in step as the incident moves. It reads the service's Cloudflare analytics and logs to pin down what is failing and exactly when it started, checks GitHub and the Cloudflare audit log for changes that line up with that moment, reminds the channel when a status update is due, and, once the incident is resolved, a durable Workflow drafts a blameless postmortem. It also remembers past incidents, so it can tell you when this one looks familiar.

**Status:** designed, not built yet. See the [design doc](docs/DESIGN.md); work is tracked in [GitHub Issues](https://github.com/tacomaboy/cf_ai_incident_guide/issues).

## How it meets the assignment

| Component | How Incident Guide covers it | Status |
|---|---|---|
| LLM | Llama 3.3 70B on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`): chat, turning conversation into record updates, explaining suspected changes, writing the postmortem | Not started ([#3](https://github.com/tacomaboy/cf_ai_incident_guide/issues/3)) |
| Workflow / coordination | An `IncidentAgent` Durable Object per incident (Agents SDK) with an outbox that keeps every channel in step; `IncidentOpenWorkflow` and `PostmortemWorkflow` (Workflows) for multi-step work across Slack, Jira and GitHub | Not started ([#4](https://github.com/tacomaboy/cf_ai_incident_guide/issues/4)) |
| User input (chat or voice) | Web chat beside a live incident panel (HTTP in, SSE streaming out), and the incident's own Slack channel | Not started ([#5](https://github.com/tacomaboy/cf_ai_incident_guide/issues/5)) |
| Memory or state | Incident record, activity feed and outbox per incident in the agent's SQLite storage; a `TeamAgent` per workspace holds routing, past incidents and their learnings | Not started ([#6](https://github.com/tacomaboy/cf_ai_incident_guide/issues/6)) |

## Running it

Instructions for running locally (`npm run dev`) and a link to the deployed app will land here once the Worker is scaffolded.

## Prompt history

[PROMPTS.md](PROMPTS.md) holds every prompt given to the AI coding agent, verbatim. A Claude Code hook appends each one as it is submitted.
