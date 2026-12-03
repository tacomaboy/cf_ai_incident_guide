#!/usr/bin/env node
// Claude Code UserPromptSubmit hook: appends every prompt typed in this project to PROMPTS.md,
// verbatim, so the prompt history required for the submission builds itself.
// It must never block a prompt, so every failure exits 0 silently.
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

try {
  const data = JSON.parse(readFileSync(0, 'utf8'));
  // Text the app writes on its own arrives through this hook too, and nobody typed it: notices
  // (<system-reminder>), the Create PR button's instructions (<create-pr-command>) and CI-monitor
  // notices are dropped, as are whole messages that are subagent reports.
  const prompt = String(data.prompt ?? '')
    .replace(/<(system-reminder|create-pr-command|ci-monitor-event)>[\s\S]*?<\/\1>/g, '')
    .trim();
  const fromSubagent = /^<(agent-message|task-notification)[\s>]/.test(prompt);
  if (prompt && !fromSubagent) {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    // Fence with one more backtick than the longest run inside the prompt, so code in it can't break out.
    const longest = Math.max(2, ...[...prompt.matchAll(/`+/g)].map((m) => m[0].length));
    const fence = '`'.repeat(longest + 1);
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const session = String(data.session_id ?? 'unknown').slice(0, 8);
    appendFileSync(
      join(root, 'PROMPTS.md'),
      `\n### ${stamp} · session \`${session}\`\n\n${fence}text\n${prompt}\n${fence}\n`,
      'utf8',
    );
  }
} catch {
  // Logging is best effort; never interfere with the prompt.
}
process.exit(0);
