# Prompt history

AI-assisted coding was used to build this project, and the assignment asks for the prompt history. This file is that record: every prompt given to the coding agent, verbatim, oldest first.

- **Agent:** Claude Code (Anthropic), in the Claude desktop app.
- **How it is recorded:** `.claude/settings.json` registers `tools/log-prompt.mjs` as a `UserPromptSubmit` hook, which appends each prompt to this file the moment it is submitted. Nothing is edited after the fact.
- **Exception:** the first two prompts came from a session started before this project folder existed (so the hook was not loaded yet). They were copied in by hand, verbatim; their times are approximate.

---

### 2026-12-01 16:35 UTC (approx.) · session `a6d67039`

```text
New project: "Cloudflare agents".  

This is to aide in the application process for a Software Engineering Manager role at Cloudflare.

Application states: 

"

We plan to fast track candidates who complete an assignment to build a type of [AI-powered application](https://agents.cloudflare.com/) on Cloudflare. An AI-powered application should include the following components:

* LLM (recommend using Llama 3.3 on Workers AI), or an external LLM of your choice
* Workflow / coordination (recommend using Workflows, Workers or Durable Objects)
* User input via chat or voice (recommend using Pages or Realtime)
* Memory or state

Find additional documentation [here](https://developers.cloudflare.com/agents/).
Note: AI-assisted coding is encouraged, but you have to submit prompt history.

"

First, let's create a new local project and github repo, tracking open issues in github.  I already have a cloudflare account we can leverage.
```

### 2026-12-01 16:38 UTC (approx.) · session `a6d67039`

```text
Also, record my prompts for easy submission.
```

### 2026-12-01 17:07 UTC (approx.) · session `a6d67039`

```text
Incident copilot
```
