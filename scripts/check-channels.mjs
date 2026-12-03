#!/usr/bin/env node
// Checks that the demo Slack app and Jira site are set up for the Incident Guide Worker.
// It reads the same settings the Worker uses (process.env, filled from .dev.vars or --vars <path>),
// calls Slack and Jira with them, and prints what is fine (ok) and what to fix (FIX).
//
// Run:  npm run check:channels
//       npm run check:channels -- --url https://<app>   (also checks the deployed webhooks)
// The setup steps are in docs/demo-setup.md. Exits with 1 if anything needs fixing.

import { readFileSync } from "node:fs";

const SLACK_SCOPES_REQUIRED = [
  "app_mentions:read",
  "channels:history",
  "channels:manage",
  "channels:read",
  "chat:write",
  "pins:write",
  "users:read",
  "users:read.email",
];
const JIRA_STATUSES_REQUIRED = ["investigating", "identified", "monitoring", "resolved"];
const JIRA_PRIORITIES_REQUIRED = ["highest", "high", "medium"];
const WORKSPACE_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
// The app makes every workspace id with crypto.randomUUID(), so any other shape is most likely a
// different value pasted by mistake (Slack's 32-character secrets are the easy ones to mix up).
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let fixCount = 0;

function out(marker, message) {
  if (marker === "FIX") fixCount++;
  console.log(`${marker.padEnd(4)} ${message}`);
}

function heading(title) {
  console.log(`\n== ${title} ==`);
}

function capitalise(word) {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function listWithAnd(items) {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function parseArgs(argv) {
  const options = { varsPath: ".dev.vars", varsNamed: false, url: "" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--vars" && i + 1 < argv.length) {
      options.varsPath = argv[++i];
      options.varsNamed = true;
    }
    if (argv[i] === "--url" && i + 1 < argv.length) options.url = argv[++i].replace(/\/+$/, "");
  }
  return options;
}

function parseVarsFile(text) {
  const vars = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
  }
  return vars;
}

// Windows PowerShell 5.1 writes files as UTF-16 by default, and Notepad can add a byte-order mark.
function decode(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(2)).swap16().toString("utf16le");
  return bytes.toString("utf8").replace(/^﻿/, "");
}

// Reads the vars file and says which settings it found: names only, never a value.
function loadVarsFile(path, named) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    if (named) out("FIX", `No file at ${path} (run this from the project folder, or give the file's full path)`);
    else console.log(`(No ${path} here: checking the settings in the environment only.)`);
    return {};
  }
  const vars = parseVarsFile(decode(bytes));
  const names = Object.keys(vars).filter((name) => vars[name]);
  if (names.length > 0) {
    console.log(`Read ${names.length} setting${names.length === 1 ? "" : "s"} from ${path}: ${names.join(", ")}`);
  } else if (named) {
    out("FIX", `${path} has no settings: write one NAME=value per line, as in .dev.vars.example`);
  } else {
    console.log(`(${path} has no NAME=value lines with a value: checking the settings in the environment only.)`);
  }
  return vars;
}

// process.env wins; the vars file only fills settings that are missing or empty.
function buildEnv(varsPath, varsNamed) {
  const env = { ...loadVarsFile(varsPath, varsNamed) };
  for (const [name, value] of Object.entries(process.env)) {
    if (value && value.trim() !== "") env[name] = value.trim();
  }
  for (const name of Object.keys(env)) {
    if (!env[name]) delete env[name];
  }
  return env;
}

async function checkSlackToken(token) {
  try {
    const res = await fetch("https://slack.com/api/auth.test", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    if (!data.ok) {
      out("FIX", `Slack refused the bot token: ${data.error}`);
      return;
    }
    out("ok", `Connected to ${data.team} as ${data.user} (${data.user_id})`);

    const granted = (res.headers.get("x-oauth-scopes") ?? "").split(",").map((scope) => scope.trim());
    const missing = SLACK_SCOPES_REQUIRED.filter((scope) => !granted.includes(scope));
    if (missing.length === 0) {
      out("ok", `Bot scopes: all ${SLACK_SCOPES_REQUIRED.length} present`);
    } else {
      out(
        "FIX",
        `Bot scopes missing: ${missing.join(", ")} (add them under OAuth & Permissions, then reinstall the app)`,
      );
    }
  } catch (error) {
    out("FIX", `Slack auth.test failed: ${error.message}`);
  }
}

async function checkSlack(env) {
  heading("Slack");
  if (env.SLACK_BOT_TOKEN && !env.SLACK_BOT_TOKEN.startsWith("xoxb-")) {
    out(
      "FIX",
      `SLACK_BOT_TOKEN doesn't start with xoxb- (it is ${env.SLACK_BOT_TOKEN.length} characters): use Install App > Bot User OAuth Token, not a value from Basic Information`,
    );
  } else if (env.SLACK_BOT_TOKEN) {
    await checkSlackToken(env.SLACK_BOT_TOKEN);
  } else {
    out("skip", "SLACK_BOT_TOKEN isn't set");
  }

  if (env.SLACK_SIGNING_SECRET) {
    out("ok", "SLACK_SIGNING_SECRET is set");
  } else {
    out("FIX", "SLACK_SIGNING_SECRET isn't set (Basic Information > App Credentials > Signing Secret)");
  }
}

// Returns the signed-in Jira user, or null when the remaining Jira calls should be skipped.
async function checkJiraAccount(env, base, auth) {
  let me;
  try {
    const res = await fetch(`${base}/rest/api/3/myself`, { headers: auth });
    if (!res.ok) {
      out("FIX", `Jira refused the API token: HTTP ${res.status}`);
      return null;
    }
    me = await res.json();
  } catch (error) {
    out("FIX", `Jira /myself request failed: ${error.message}`);
    return null;
  }

  out("ok", `Signed in as ${me.displayName} (${me.accountId})`);
  if (!env.JIRA_ACCOUNT_ID) {
    out("FIX", `Set JIRA_ACCOUNT_ID=${me.accountId} so the Guide ignores its own Jira changes`);
  } else if (env.JIRA_ACCOUNT_ID !== me.accountId) {
    out("FIX", `JIRA_ACCOUNT_ID is ${env.JIRA_ACCOUNT_ID} but this token belongs to ${me.accountId}`);
  } else {
    out("ok", "JIRA_ACCOUNT_ID matches");
  }
  return me;
}

async function checkJiraStatuses(env, base, auth) {
  if (!env.JIRA_PROJECT_KEY) {
    out("FIX", "Set JIRA_PROJECT_KEY, e.g. INC");
    return;
  }
  const key = env.JIRA_PROJECT_KEY;
  try {
    const res = await fetch(`${base}/rest/api/3/project/${encodeURIComponent(key)}/statuses`, {
      headers: auth,
    });
    if (res.status === 404) {
      out("FIX", `No project ${key} on ${base}`);
      return;
    }
    if (!res.ok) {
      out("FIX", `Jira project statuses request failed: HTTP ${res.status}`);
      return;
    }
    const issueTypes = await res.json();
    const names = new Set(
      issueTypes.flatMap((type) => (type.statuses ?? []).map((status) => status.name.toLowerCase())),
    );
    const missing = JIRA_STATUSES_REQUIRED.filter((name) => !names.has(name));
    if (missing.length === 0) {
      out("ok", `Project ${key} has the four statuses`);
    } else {
      out("FIX", `Project ${key} is missing statuses: ${missing.map(capitalise).join(", ")}`);
    }
  } catch (error) {
    out("FIX", `Jira project statuses request failed: ${error.message}`);
  }
}

async function checkJiraPriorities(base, auth) {
  try {
    let res = await fetch(`${base}/rest/api/3/priority/search?maxResults=100`, { headers: auth });
    if (res.status === 404) {
      res = await fetch(`${base}/rest/api/3/priority`, { headers: auth });
    }
    if (!res.ok) {
      out("FIX", `Jira priorities request failed: HTTP ${res.status}`);
      return;
    }
    const data = await res.json();
    const priorities = Array.isArray(data) ? data : (data.values ?? []);
    const names = new Set(priorities.map((priority) => priority.name.toLowerCase()));
    const missing = JIRA_PRIORITIES_REQUIRED.filter((name) => !names.has(name));
    if (missing.length === 0) {
      out("ok", "Priorities for SEV1 to SEV3 exist (Highest, High, Medium)");
    } else {
      out("FIX", `Priorities missing for SEV1 to SEV3: ${missing.map(capitalise).join(", ")}`);
    }
  } catch (error) {
    out("FIX", `Jira priorities request failed: ${error.message}`);
  }
}

async function checkJira(env) {
  heading("Jira");
  const missing = ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"].filter((name) => !env[name]);
  if (missing.length > 0) {
    out("skip", `Set ${listWithAnd(missing)} to check Jira`);
    return;
  }

  const base = env.JIRA_BASE_URL.replace(/\/+$/, "");
  const credentials = Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString("base64");
  const auth = { authorization: `Basic ${credentials}`, accept: "application/json" };

  if (await checkJiraAccount(env, base, auth)) {
    await checkJiraStatuses(env, base, auth);
    await checkJiraPriorities(base, auth);
  }

  if (env.JIRA_WEBHOOK_SECRET) {
    out("ok", "JIRA_WEBHOOK_SECRET is set");
  } else {
    out("FIX", "JIRA_WEBHOOK_SECRET isn't set (the Secret you gave the Jira webhook)");
  }
}

function checkWorkspace(env) {
  heading("Workspace");
  if (!env.CHANNELS_WORKSPACE) {
    out(
      "FIX",
      "CHANNELS_WORKSPACE isn't set: the workspace id from the app's localStorage (incident-guide.workspace)",
    );
  } else if (!WORKSPACE_PATTERN.test(env.CHANNELS_WORKSPACE)) {
    out("FIX", "CHANNELS_WORKSPACE doesn't look like a workspace id");
  } else if (!UUID_PATTERN.test(env.CHANNELS_WORKSPACE)) {
    out(
      "FIX",
      `CHANNELS_WORKSPACE is ${env.CHANNELS_WORKSPACE.length} characters, but the app's workspace ids are 36-character UUIDs: copy localStorage's incident-guide.workspace again`,
    );
  } else {
    out("ok", "CHANNELS_WORKSPACE is set");
  }
}

async function checkWebhooks(url) {
  heading("Webhooks");
  if (!url) {
    out("skip", "Pass --url https://<your app> to check the deployed webhooks");
    return;
  }

  // Sent unsigned on purpose: a live webhook refuses it with 401.
  for (const name of ["slack", "jira"]) {
    try {
      const res = await fetch(`${url}/webhooks/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      if (res.status === 401) {
        out("ok", `/webhooks/${name} is live (it refused an unsigned request, as it should)`);
      } else if (res.status === 404) {
        out("FIX", `/webhooks/${name} isn't connected on ${url}: set its secrets with npx wrangler secret put`);
      } else {
        out("FIX", `/webhooks/${name} answered HTTP ${res.status}`);
      }
    } catch (error) {
      out("FIX", `/webhooks/${name} request failed: ${error.message}`);
    }
  }
}

async function main() {
  const { varsPath, varsNamed, url } = parseArgs(process.argv.slice(2));
  const env = buildEnv(varsPath, varsNamed);
  await checkSlack(env);
  await checkJira(env);
  checkWorkspace(env);
  await checkWebhooks(url);
  process.exitCode = fixCount > 0 ? 1 : 0;
}

main();
