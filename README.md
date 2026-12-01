# cf_ai_agents

> Working name. An AI-powered application on Cloudflare, built for Cloudflare's AI application assignment.

**Status:** planning. The app concept is not chosen yet; all work is tracked in [GitHub Issues](https://github.com/tacomaboy/cf_ai_agents/issues).

## What the assignment asks for, and the plan for each part

| Component | Planned Cloudflare piece | Status |
|---|---|---|
| LLM | Llama 3.3 70B on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) | Not started ([#3](https://github.com/tacomaboy/cf_ai_agents/issues/3)) |
| Workflow / coordination | An Agents SDK agent (a Durable Object), plus Workflows for long multi-step jobs | Not started ([#4](https://github.com/tacomaboy/cf_ai_agents/issues/4)) |
| User input (chat or voice) | Chat UI served from the Worker as static assets, streaming over WebSocket | Not started ([#5](https://github.com/tacomaboy/cf_ai_agents/issues/5)) |
| Memory or state | The agent's built-in SQLite storage, per user and conversation | Not started ([#6](https://github.com/tacomaboy/cf_ai_agents/issues/6)) |

## Running it

Instructions for running locally (`npm run dev`) and a link to the deployed app will land here once the Worker is scaffolded.

## Prompt history

[PROMPTS.md](PROMPTS.md) holds every prompt given to the AI coding agent, verbatim. A Claude Code hook appends each one as it is submitted.
