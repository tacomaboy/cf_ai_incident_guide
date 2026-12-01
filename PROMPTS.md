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

### 2026-12-01 17:31 UTC (approx.) · session `a6d67039`

```text
Copilot is a Microsoft branded term - lets use "Incident Guide".  

Missing in the design doc: 

* Multiple channels - Slack, Web chat interface, JIRA, GitHub, extensibility for other new channels in the future (email, for example, but this is not needed now for the demo). MCP interfaces exist for most of these and it is safe to assume Incident Guide can be configured to connect to each.  Also create a Github issue to configure Slack and Jira instances for demo pruposes.
* When a new Incident is opened, a new Jira ticket is created, along with a Slack channel dedicated to resolving the incident.  The agent should be aware of conversations occurring in the slack channel and update web interfaces accordingly.  
* The agent should be able to check a github repository for recent changes, and to aid in root cause analysis.  
* The agent should update Slack, web interface, and Jira tickets as the incident progresses.
```

### 2026-12-01 17:48 UTC (approx.) · session `a6d67039`

```text
Rename it
```

### 2026-12-01 17:54 UTC (approx.) · session `a6d67039`

```text
For the web app, we can use SSE instead of websockets.  Since voice is a stretch goal, we can implement it then if we get that far.
```

### 2026-12-01 18:00 UTC (approx.) · session `a6d67039`

```text
Also, since this is an ops-related guide, this should tie into Cloudflare dashboards.  We will need to connect to the dashboard as well to help determine RCA.  This also means for demo purposes we should have a synthetic dashboard with some problem we can set up and reference.  Create an issue for that.
```

### 2026-12-01 18:03 UTC (approx.) · session `a6d67039`

```text
Yes, that's it
```
