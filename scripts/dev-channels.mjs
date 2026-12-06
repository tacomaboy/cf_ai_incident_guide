#!/usr/bin/env node
// Runs `npm run dev` with the real Slack and Jira webhooks reaching it (#18), without a secrets file.
// It starts a Cloudflare quick tunnel and asks for the local workspace id and optional dev Slack
// settings (hidden). Pass --jira to connect a Jira project for outbound work. The dev Jira webhook
// secret comes from the workspace id, so only the webhook URL changes each run. A different
// workspace id gives a different Jira secret. It starts
// the dev server with those values in its environment and prints the tunnel's address for Slack and Jira.
// GitHub's settings (#17), GITHUB_TOKEN, GITHUB_REPOSITORIES and CHANGE_WINDOW_HOURS, aren't asked
// for: set them in this terminal's environment and they reach the dev server too.
//
// Run:  npm run dev:channels        (Ctrl+C stops the tunnel and the dev server)
//       npm run dev:channels -- --jira
// Setup: docs/demo-setup.md, section 4. Needs cloudflared.

import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { UUID_PATTERN, checkJiraAccount, createPrompter, heading, jiraAuth, jiraBaseProblem, jiraKeyProblem, out, slackTokenProblem } from "./check-channels.mjs";
import { githubTokenProblem } from "./check-github.mjs";
import { SETTINGS as CLOUDFLARE_SETTINGS, cloudflareProblem } from "./check-cloudflare.mjs";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const VITE = fileURLToPath(new URL("../node_modules/vite/bin/vite.js", import.meta.url));
const PORT = 5173;
// The tunnel and the dev server use 127.0.0.1, not localhost, which can resolve to ::1 first.
const LOCAL_URL = `http://127.0.0.1:${PORT}`;
const TUNNEL_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const SIGNING_SECRET_PATTERN = /^[0-9a-f]{32}$/;
// Keep system and dev tool settings, including Wrangler's sign-in for remote Workers AI.
// CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are Wrangler credentials. The Guide uses its own Cloudflare read settings (#19).
// GITHUB_TOKEN, GITHUB_REPOSITORIES and CHANGE_WINDOW_HOURS, if set in this terminal, reach it as its GitHub settings (#17).
const VITE_ENV_PATTERN = /^(path|pathext|systemroot|systemdrive|windir|comspec|os|temp|tmp|tmpdir|home|homedrive|homepath|userprofile|username|userdomain|user|logname|shell|appdata|localappdata|programdata|programfiles|programfiles\(x86\)|programw6432|commonprogramfiles|commonprogramfiles\(x86\)|commonprogramw6432|allusersprofile|public|number_of_processors|processor_architecture|processor_identifier|lang|language|lc_[a-z]+|tz|term|term_program|colorterm|force_color|no_color|wt_session|ci|xdg_[a-z_]+|(http|https|all|no)_proxy|node_options|node_extra_ca_certs|node_use_system_ca|ssl_cert_file|ssl_cert_dir|(cloudflare|wrangler|miniflare)_[a-z0-9_]+|github_token|github_repositories|change_window_hours)$/i;

const children = [];

function hint(text) {
  console.log(`     ${text}`);
}

// Ends a child and everything it started: on Windows, killing Vite's process alone leaves workerd.
function stopChild(child) {
  if (child.exitCode !== null || !child.pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
  else child.kill("SIGTERM");
}

function stopAll(code) {
  process.exit(code);
}

function copyToClipboard(text) {
  const [command, ...args] =
    process.platform === "win32"
      ? ["clip"]
      : process.platform === "darwin"
        ? ["pbcopy"]
        : ["xclip", "-selection", "clipboard"];
  const result = spawnSync(command, args, { input: text, stdio: ["pipe", "ignore", "ignore"] });
  return result.status === 0;
}

// cloudflared on the PATH, or where its Windows installer puts it: a terminal opened before the
// install doesn't have it on its PATH yet. Returns "" when it isn't installed.
function findCloudflared() {
  const candidates = ["cloudflared"];
  if (process.platform === "win32") {
    for (const base of [process.env["ProgramFiles(x86)"], process.env.ProgramFiles]) {
      if (base) candidates.push(`${base}\\cloudflared\\cloudflared.exe`);
    }
  }
  return candidates.find((command) => spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0) ?? "";
}

// Whether something already answers on the dev server's port. `npm run dev` listens on localhost,
// which can be IPv4 or IPv6, so both are tried.
function portInUse(host) {
  return new Promise((resolve) => {
    const socket = connect({ port: PORT, host });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

// Asks until the value has the right shape, or Enter skips it.
async function askShaped(prompter, name, problemOf) {
  for (;;) {
    const value = await prompter.ask(name, true);
    if (!value) return "";
    const problem = problemOf(value);
    if (!problem) return value;
    out("FIX", problem);
    hint("Paste it again, or press Enter to skip it.");
  }
}

async function askJiraConnection(prompter) {
  heading("Jira");
  hint("Use your development Jira site's address, such as https://<site>.atlassian.net. Enter skips outbound Jira.");
  const base = await askShaped(prompter, "JIRA_BASE_URL", jiraBaseProblem);
  if (!base) return {};
  const key = await askShaped(prompter, "JIRA_PROJECT_KEY", jiraKeyProblem);
  if (!key) return {};
  const email = await prompter.ask("JIRA_EMAIL", true);
  hint("Use an API token without scopes from the Jira integration account.");
  const token = await prompter.ask("JIRA_API_TOKEN", true);
  if (!email || !token) return {};

  const site = new URL(base).origin;
  const account = await checkJiraAccount(site, jiraAuth(email, token));
  if (!account?.accountId) return {};
  return {
    JIRA_BASE_URL: site,
    JIRA_PROJECT_KEY: key,
    JIRA_EMAIL: email,
    JIRA_API_TOKEN: token,
    JIRA_ACCOUNT_ID: account.accountId,
  };
}

// Starts the quick tunnel and resolves with its address once cloudflared prints it.
function startTunnel(cloudflared) {
  return new Promise((resolve, reject) => {
    const tunnel = spawn(cloudflared, ["tunnel", "--no-autoupdate", "--url", LOCAL_URL], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(tunnel);
    let seen = "";
    let started = false;
    const timer = setTimeout(() => reject(new Error("cloudflared didn't print a tunnel address within 60 seconds")), 60000);
    const onData = (chunk) => {
      // Only the latest output is kept: cloudflared logs for as long as the tunnel runs.
      seen = (seen + chunk).slice(-8192);
      const match = !started && TUNNEL_PATTERN.exec(seen);
      if (match) {
        started = true;
        clearTimeout(timer);
        resolve(match[0]);
      }
    };
    tunnel.stdout.on("data", onData);
    tunnel.stderr.on("data", onData);
    tunnel.on("exit", (code) => {
      clearTimeout(timer);
      // cloudflared's last error line says why, e.g. "status 429" when quick tunnels were made too often.
      const why = seen.split(/\r?\n/).reverse().find((line) => /\bERR\b|\bfailed\b|\berror\b/i.test(line) && !/\sINF\s/.test(line))?.trim();
      const message = why ? `cloudflared stopped: ${why}` : `cloudflared stopped (exit code ${code})`;
      if (!started) {
        reject(new Error(message));
        return;
      }
      // After it started, Slack and Jira can no longer reach the dev server, so stop that too.
      out("FIX", `The tunnel stopped (${message}): stopping the dev server too. Run npm run dev:channels again.`);
      stopAll(1);
    });
  });
}

async function main() {
  if (!process.stdin.isTTY) {
    out("FIX", "dev:channels needs a terminal to type into");
    process.exitCode = 1;
    return;
  }
  const cloudflareEnv = process.env.CLOUDFLARE_ENV;
  const devVarsFiles = cloudflareEnv ? [`.dev.vars.${cloudflareEnv}`, ".dev.vars"] : [".dev.vars"];
  const devVarsFile = devVarsFiles.find((name) => existsSync(join(PROJECT_ROOT, name)));
  if (devVarsFile) {
    out("FIX", `The dev server reads only ${devVarsFile}, so the values typed here wouldn't reach it. Move the file aside while you use dev:channels, or put the dev values in it and run npm run dev.`);
    process.exitCode = 1;
    return;
  }
  // Checked before a tunnel is made: Cloudflare limits how often quick tunnels can be made.
  if ((await portInUse("127.0.0.1")) || (await portInUse("::1"))) {
    out("FIX", `Something is already running on port ${PORT}, such as npm run dev. Stop it first (Ctrl+C in its terminal): dev:channels starts its own.`);
    hint("An open tab of the local app can still give you the workspace id from its console.");
    process.exitCode = 1;
    return;
  }
  const cloudflared = findCloudflared();
  if (!cloudflared) {
    out("FIX", "cloudflared isn't installed. On Windows: winget install --id Cloudflare.cloudflared");
    process.exitCode = 1;
    return;
  }

  console.log("Starts the dev server with Slack and Jira's webhooks reaching it through a Cloudflare quick tunnel.");
  console.log("Secrets don't show as you paste them, and nothing is written to disk.");
  console.log("Use the dev Slack app's values here, never the deployed app's (docs/demo-setup.md, section 4).");

  heading("Tunnel");
  const maxAttempts = 20;
  const retrySeconds = 60;
  let tunnelUrl;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      tunnelUrl = await startTunnel(cloudflared);
      break;
    } catch (error) {
      const rateLimited = error.message.includes("429");
      if (!rateLimited || attempt === maxAttempts) {
        out("FIX", `The tunnel didn't start: ${error.message}`);
        if (rateLimited) hint("Cloudflare limits how often quick tunnels are made. Wait a few minutes and run it again.");
        stopAll(1);
        return;
      }
      hint(`Cloudflare is limiting new quick tunnels (HTTP 429). Trying again in ${retrySeconds} seconds (try ${attempt + 1} of ${maxAttempts}); Ctrl+C stops.`);
      await new Promise((resolve) => setTimeout(resolve, retrySeconds * 1000));
    }
  }
  out("ok", `${tunnelUrl} forwards to ${LOCAL_URL}`);

  const prompter = createPrompter();
  heading("Workspace");
  hint(`The local app's workspace id: in the browser console of http://localhost:${PORT}, run`);
  hint('copy(localStorage.getItem("incident-guide.workspace"))');
  hint("(If you haven't opened the local app before, run npm run dev once, open it, and copy it from there.)");
  const workspace = await askShaped(prompter, "CHANNELS_WORKSPACE", (value) =>
    UUID_PATTERN.test(value) ? "" : `That is ${value.length} characters, but workspace ids are 36-character UUIDs`,
  );
  if (!workspace) {
    prompter.close();
    out("FIX", "Without a workspace id neither webhook is connected: run npm run dev instead");
    stopAll(1);
    return;
  }

  heading("Slack");
  hint('The dev Slack app ("Incident Guide (dev)") > Basic Information > App Credentials > Signing Secret');
  hint("Not the Client Secret just above it, nor the deployed app's Signing Secret: all three look alike.");
  const signingSecret = await askShaped(prompter, "SLACK_SIGNING_SECRET", (value) =>
    SIGNING_SECRET_PATTERN.test(value)
      ? ""
      : `That is ${value.length} characters, but a signing secret is 32 characters of 0-9 and a-f`,
  );
  hint("Dev Slack app > OAuth & Permissions > Bot User OAuth Token (xoxb-). Enter skips real Slack channel creation and posting.");
  const botToken = await askShaped(prompter, "SLACK_BOT_TOKEN", slackTokenProblem);
  let responderEmails = "";
  if (botToken) {
    hint("Optional: comma-separated email addresses of existing dev Slack workspace members to invite to new incident channels.");
    responderEmails = await prompter.ask("SLACK_RESPONDER_EMAILS", true);
  }

  const connectJira = process.argv.includes("--jira", 2);
  const jira = connectJira ? await askJiraConnection(prompter) : {};
  if (connectJira && !jira.JIRA_ACCOUNT_ID) out("skip", "This session will use simulated Jira posts.");

  prompter.close();

  // GitHub (#17) isn't asked for: its settings come from this terminal's environment, if set there.
  heading("GitHub");
  const githubToken = process.env.GITHUB_TOKEN?.trim();
  if (!githubToken) {
    out("skip", "No GITHUB_TOKEN in this terminal's environment: incidents get the simulated change history for checkout");
  } else if (githubTokenProblem(githubToken)) {
    out("FIX", `${githubTokenProblem(githubToken)}. Until then the Guide skips GitHub.`);
  } else if (!process.env.GITHUB_REPOSITORIES?.trim()) {
    out("FIX", "GITHUB_TOKEN is set but GITHUB_REPOSITORIES isn't, so no service has a repository to read");
  } else {
    out("ok", "GITHUB_TOKEN and GITHUB_REPOSITORIES from this terminal: this workspace's incidents read real GitHub (npm run check:github checks them)");
  }

  heading("Cloudflare");
  const cloudflareIssue = cloudflareProblem(process.env);
  if (!CLOUDFLARE_SETTINGS.some((name) => process.env[name]?.trim())) {
    out("skip", "No Cloudflare read settings in this terminal. Checkout uses simulated Cloudflare data.");
  } else if (cloudflareIssue) {
    out("FIX", cloudflareIssue);
  } else {
    out("ok", "Cloudflare read settings from this terminal apply to this workspace. Run npm run check:cloudflare to check access.");
  }

  // The same workspace gives Jira the same secret each run, so only the webhook URL changes.
  // The secret is as private as the workspace id, and nothing is stored.
  const webhookSecret = createHmac("sha256", workspace).update("incident-guide: dev Jira webhook secret").digest("hex");

  // Without .dev.vars, this flag makes Wrangler read bindings from the filtered child environment.
  const env = { CLOUDFLARE_INCLUDE_PROCESS_ENV: "true", CHANNELS_WORKSPACE: workspace };
  for (const [name, value] of Object.entries(process.env)) {
    if (VITE_ENV_PATTERN.test(name) && name.toUpperCase() !== "CLOUDFLARE_INCLUDE_PROCESS_ENV") {
      env[name] = value;
    }
  }
  if (signingSecret) env.SLACK_SIGNING_SECRET = signingSecret;
  if (botToken) env.SLACK_BOT_TOKEN = botToken;
  if (responderEmails) env.SLACK_RESPONDER_EMAILS = responderEmails;
  Object.assign(env, jira);
  env.JIRA_WEBHOOK_SECRET = webhookSecret;
  const vite = spawn(process.execPath, [VITE, "dev", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], {
    cwd: PROJECT_ROOT,
    env,
    stdio: ["ignore", "inherit", "inherit"],
  });
  children.push(vite);
  vite.on("exit", (code) => {
    out(code === 0 ? "ok" : "FIX", `The dev server stopped (exit code ${code}): stopping the tunnel too`);
    stopAll(code ?? 1);
  });

  heading("Point Slack and Jira at the tunnel");
  if (signingSecret) {
    hint("Dev Slack app > Event Subscriptions > Request URL, then Save Changes once it says Verified:");
    hint(`  ${tunnelUrl}/webhooks/slack`);
    hint("If Slack says the URL responded with an HTTP error and the log below shows webhook slack: HTTP 401,");
    hint("the signing secret isn't the dev app's Signing Secret (its Client Secret and the deployed app's look the same). Ctrl+C and run this again.");
  } else {
    out("skip", "No signing secret, so /webhooks/slack isn't connected this time");
  }
  hint("Jira > Settings > System > WebHooks: create or edit the dev webhook.");
  hint("The URL changes every run, so update it in Jira each time.");
  hint("  Name:         Incident Guide (dev)");
  hint(`  URL:          ${tunnelUrl}/webhooks/jira`);
  hint(`  Issues (JQL): project = ${jira.JIRA_PROJECT_KEY ?? "INC"}`);
  hint("  Events:       Issue updated, and Comment created");
  hint("  Secret:       stays the same between runs. Set it once: press c here, then Change secret and paste.");
  hint("                Do it again only if the log shows webhook jira: HTTP 401.");
  hint("The dev server logs one line per webhook below, e.g. webhook jira: HTTP 200, 1 event.");
  hint("Press c to copy the Jira webhook secret, Ctrl+C to stop.");
  console.log("");

  // Single key presses, so pasted text is never echoed; Ctrl+C then arrives as input, not a signal.
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (key) => {
      // Raw mode delivers Ctrl+C as input. Ignore chunks containing more than one character.
      if (key === "\u0003") stopAll(130);
      if (key !== "c" && key !== "C") return;
      if (copyToClipboard(webhookSecret)) {
        out("ok", "Copied the Jira webhook secret to your clipboard");
      } else {
        out("FIX", "Couldn't copy the Jira webhook secret to your clipboard");
        hint(`Secret: ${webhookSecret}`);
      }
    });
  }
}

// The prompt helper exits directly on Ctrl+C, after the tunnel has already started.
process.on("exit", () => {
  for (const child of children) stopChild(child);
});
process.on("SIGINT", () => stopAll(130));
process.on("SIGTERM", () => stopAll(143));
main();
