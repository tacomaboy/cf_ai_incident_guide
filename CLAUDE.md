# Project notes for Claude Code

- This repo is a submission for Cloudflare's AI-powered application assignment. Keep the `cf_ai_` repo-name prefix, keep README.md's run instructions (local and deployed link) accurate, and keep PROMPTS.md as the prompt history.
- PROMPTS.md is appended automatically by the `UserPromptSubmit` hook in `.claude/settings.json` (`tools/log-prompt.mjs`). Never edit or reorder past entries.
- Work is tracked in GitHub Issues. Reference the issue in commits (`Closes #N`) and keep the README's requirements table in step with what is built.
- Stack: Cloudflare Workers + Agents SDK (Durable Objects), Workers AI (Llama 3.3), Workflows. Check the current docs at https://developers.cloudflare.com/agents/ before writing API calls from memory; the SDK changes often.
- The web app talks to the agents over HTTP requests plus Server-Sent Events, not WebSockets (decided 2026-12-01; see "Web app transport" in docs/DESIGN.md). Don't use the Agents SDK's WebSocket state sync, `useAgent` or `useAgentChat`.
- Design reference: docs/DESIGN.md. Keep it current when a design decision changes.
- Never commit secrets: local secrets live in `.dev.vars` (gitignored); production secrets go in via `wrangler secret put`.
