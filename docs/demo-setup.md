# Demo environment: Slack and Jira (#18)

How to set up the Slack workspace and Jira site the demo runs against, so they can be rebuilt from scratch. Nothing here is committed: secrets go in `.dev.vars` for local development and `npx wrangler secret put NAME` for the deployed app. Every name is listed in [`.dev.vars.example`](../.dev.vars.example).

**What works once this is done.** The Worker's webhook routes (`/webhooks/slack`, `/webhooks/jira`) go live and check every request's signature. Creating a Slack channel and a Jira ticket per incident, and posting to them, arrive with #15 and #16. Until then, incidents keep the simulated Slack and Jira, whose posts show in the chat.

**Only one workspace is connected.** The real Slack and Jira serve the incidents of one workspace, named by `CHANNELS_WORKSPACE`. Every other visitor to the public demo gets the simulated ones, so nobody else can post into the demo Slack or Jira (decided in #14).

## 1. Your workspace id

The workspace id is the browser's: open the app, then in the browser's developer console (F12, **Console**) run

```js
copy(localStorage.getItem("incident-guide.workspace"))
```

It copies the id to the clipboard: 36 characters, such as `3f2b8a6c-1d4e-4f5a-9b7c-2e8d6a4f1c3b`, without the quotes the console shows around it.

Use the id from the deployed app (https://cf-ai-incident-guide.jmdiaz.workers.dev) for the deployed secrets. `localhost` has storage of its own, so local development has a different id; that one goes in `.dev.vars`.

## 2. Slack

1. **Workspace.** Create a free Slack workspace for the demo (for example "Incident Guide Demo"). The Free plan allows up to 10 apps and keeps 90 days of history, which is plenty.
2. **App.** At https://api.slack.com/apps choose **Create New App**, then **From a manifest**, pick the demo workspace and paste [`slack-app-manifest.yaml`](slack-app-manifest.yaml). It sets the bot user, the scopes below, and the Events API subscription to `https://cf-ai-incident-guide.jmdiaz.workers.dev/webhooks/slack`.
3. **Install it** to the workspace (**Install App**), and allow the permissions it asks for. Slack offers **Create and Install** as one button, but when the demo app was made (2026-12-03) it only created the app: if **Basic Information** says the app has 0 authed users, install it from **Install App**. Copy the **Bot User OAuth Token** (`xoxb-…`): that is `SLACK_BOT_TOKEN`. Until step 6, **Event Subscriptions** shows "Your URL didn't respond": the Worker turns that check away until it has the signing secret.
4. **Signing secret.** Under **Basic Information > App Credentials**, copy the **Signing Secret**: that is `SLACK_SIGNING_SECRET`.
5. **Give the deployed app its secrets** with `npm run setup:channels` (section 5), which asks for `CHANNELS_WORKSPACE`, `SLACK_SIGNING_SECRET` and `SLACK_BOT_TOKEN` and checks each as you paste it. Press Enter at the Jira questions to leave Jira for later. Basic Information's other values (Client Secret, 32 characters; Verification Token, 24) are easy to paste by mistake, and the Guide uses neither: the setup catches the Verification Token, and step 6 catches a Client Secret.
6. **Verify the Request URL.** Under **Event Subscriptions**, the Request URL shows as unverified until the Worker can check Slack's signature. Once the secrets are in, press **Retry** (or re-save the URL); it turns **Verified**. Slack can't save Event Subscriptions without this.
7. **Responders.** Invite two or three people to act as responders in the demo. The demo uses extra accounts of the owner's own (decided 2026-12-04), so it needs no one else:
   - **Addresses.** If your email supports plus addressing (Gmail does), each `you+name@…` reaches your inbox but is a separate person to Slack, for example `you+priya@…`, `you+sam@…` and `you+alex@…`. Otherwise, use other addresses you own.
   - **Invite them** from the workspace's **Invite people** (or **Add coworkers**), then open each invitation email and join, leaving the password and any code to Slack's own pages.
   - **Display names** are what the Guide shows and matches, e.g. "Priya Shah", "Sam Lee" and "Alex Kim". Names are identities in this demo (#37), so give each a different one.
   - **Acting as one** needs its own sign-in: a separate Chrome profile or a private window per responder, since one browser session holds one account per workspace.

| Bot scope | What the Guide uses it for |
|---|---|
| `app_mentions:read` | Hearing "@Incident Guide …" (the `app_mention` event) |
| `channels:history` | Reading the incident channel's messages (the `message.channels` event) |
| `channels:manage` | Creating the incident channel, inviting responders, setting its topic to the Jira link |
| `channels:read` | Looking up a channel's details |
| `chat:write` | Posting in the channels it is in (it is a member of the channels it creates) |
| `pins:write` | Pinning the kickoff message |
| `users:read` | Showing people's names instead of user ids |
| `users:read.email` | Finding responders by email to invite them |

If #15 needs another scope, add it to the manifest and to the app (**OAuth & Permissions**), then reinstall the app: Slack only grants new scopes on install.

## 3. Jira

1. **Site.** Create a free Jira Cloud site for the demo (for example `incident-guide-demo.atlassian.net`). Its address, `https://<site>.atlassian.net`, is `JIRA_BASE_URL`.
2. **Project.** Create a project with the key `INC`: that is `JIRA_PROJECT_KEY` (the key, which starts each issue's id as in `INC-1`, not the project's name). Either project type works, as long as it ends up with:
   - **Statuses** named exactly **Investigating**, **Identified**, **Monitoring** and **Resolved** (the Guide's statuses; it matches them by name, ignoring case);
   - **any status able to move to any other**, so the Guide can move a ticket straight from Investigating to Resolved, and people can move it back;
   - the **Priority** field on the project's issues, with **Highest**, **High** and **Medium** for SEV1, SEV2 and SEV3. These are Jira's default priorities.

   Jira's menus change often, so these steps don't name them: `npm run setup:channels` (section 5) and `npm run check:channels` read the project and say what is missing.

   The demo's own project is **team-managed**, which makes this short: its board's columns are its statuses, so renaming the columns to the four names is enough, and a team-managed workflow lets any status move to any other unless you add rules. The Priority field and Jira's default priorities were already there. It also has an **Incident** issue type, which the Guide's tickets will use (#16). (Checked through Jira's REST API on 2026-12-03: every issue type has exactly the four statuses, and an issue in Identified can move to any of them.)
3. **Integration user.** Make a second Atlassian account just for the Guide (for example a plus-address of your own email), give it access to Jira on the site, and add it to the `INC` project. The Guide ignores changes this account makes, so they don't come back as news, while changes you make in Jira under your own account do. It takes one of the Free plan's user seats.

   You can use your own account instead, and the demo does (decided 2026-12-03): no extra account or seat to look after. The cost is that the Guide then ignores your own changes in Jira too, so only other people's changes there reach it.
4. **API token.** Signed in as the integration user, create an API token at https://id.atlassian.com/manage-profile/security/api-tokens. Use a token without scopes: the Guide calls the site's own address with the account's email and token (basic auth), and scoped tokens need a different address. The token is `JIRA_API_TOKEN`, and the account's email is `JIRA_EMAIL`. Atlassian shows a token only once, so make it just before step 5; if it's lost, make another and revoke the old one.
5. **Secrets, account id and webhook.** Run `npm run setup:channels` (section 5). It signs in with the address, email and token, which also gives it the account's id (`JIRA_ACCOUNT_ID`), and checks the project. Then it makes the webhook's secret (`JIRA_WEBHOOK_SECRET`), copies it to your clipboard, and waits while you create the webhook: as a Jira admin, open **Settings > System > WebHooks** and create one with
   - **URL:** `https://cf-ai-incident-guide.jmdiaz.workers.dev/webhooks/jira`
   - **Secret:** paste the one on your clipboard. Jira won't show it again after saving.
   - **Issues (JQL):** `project = INC`
   - **Events:** issue **updated**, and comment **created**

   Jira signs each delivery with the secret (`X-Hub-Signature: sha256=…`), and retries a failed one up to five times with the same delivery id, which the Guide uses to drop repeats.

## 4. Webhooks during local development

Slack and Jira can't reach `localhost`, so local development uses a [Cloudflare quick tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/), which needs no Cloudflare account. It goes to a **second** Slack app and a **second** Jira webhook, so the deployed app's keep working. Local development doesn't need any of this unless you're trying the real Slack and Jira: without it, incidents use the simulated ones.

Once:

1. Install `cloudflared` (on Windows: `winget install --id Cloudflare.cloudflared`, then open a new terminal).
2. Make the dev Slack app from [`slack-app-manifest.yaml`](slack-app-manifest.yaml) as in section 2, with another name such as "Incident Guide (dev)", and install it. Its Request URL doesn't matter yet: it changes every session.

Each session:

```sh
npm run dev:channels
```

It starts the tunnel and asks for the local app's workspace id (`localhost` has storage of its own, so it differs from the deployed one) and the dev Slack app's signing secret. Both prompts are hidden. Press Enter at the Slack prompt to skip Slack. The script makes the dev Jira secret from the workspace id, so the secret stays the same between runs and only the webhook URL changes. A different workspace id, such as after clearing the local app's storage, gives a different secret. The script starts the dev server and prints the tunnel's address, like `https://<random-words>.trycloudflare.com`, and what to update.

- **Dev Slack app > Event Subscriptions:** set the Request URL to `<tunnel>/webhooks/slack` and save once it says Verified.
- **Jira > Settings > System > WebHooks** is where you create or edit the dev webhook ("Incident Guide (dev)", JQL `project = INC`, events "Issue updated" and "Comment created"). Update the URL to `<tunnel>/webhooks/jira` each run. To set the secret once, press `c` in the `dev:channels` terminal, then choose **Change secret** in Jira and paste it. If the clipboard copy fails, the terminal shows the secret. Set it again only if the log shows `webhook jira: HTTP 401`.

The dev server's output shows one line per webhook. If Slack says the Request URL "responded with an HTTP error" and that line says `HTTP 401`, the signing secret typed in isn't the dev app's Signing Secret (its Client Secret, just above it, and the deployed app's have the same shape): stop it and run it again with the dev app's. Ctrl+C stops the dev server and the tunnel. The values go to the dev server through its environment (`CLOUDFLARE_INCLUDE_PROCESS_ENV`), so nothing is written to disk, and `.dev.vars` isn't needed. Only basic system and dev tool settings go along with these values. A `.dev.vars` file would win over them (the dev server then reads only that file), so `dev:channels` stops if it finds one: move it aside while you use `dev:channels`, and never put the deployed app's values in it. The dev setup leaves `JIRA_ACCOUNT_ID` unset, so your own changes in Jira come through to the local Guide even though the demo signs in to Jira as you. (`vite.config.ts` allows `*.trycloudflare.com` hosts for the tunnel.)

## 5. Giving the deployed app its secrets

```sh
npm run setup:channels -- --url https://cf-ai-incident-guide.jmdiaz.workers.dev
```

It asks for each value in turn, says where to find it, and checks it straight away: the workspace id's shape, the signing secret's shape, the bot token and its scopes with Slack, and the Jira values by signing in and reading the project. A wrong value is asked for again. Secrets don't show as you paste them, only their length afterwards. Enter alone skips a value and leaves the deployed one as it is, so you can run it once for Slack and again for Jira.

At the end it lists the settings it has and asks before uploading them, in one go with `wrangler secret bulk`. The values are piped to Wrangler and never written to disk: don't keep the deployed values in a file either. Then it checks that the webhook routes are live. Wrangler can't show a secret once it is put, so to change one, run the setup again (or `npx wrangler secret put NAME`).

## 6. Checking it

```sh
npm run check:channels -- --ask --url https://cf-ai-incident-guide.jmdiaz.workers.dev
npm run check:channels
```

The script signs in to Slack and Jira with the settings it is given, and prints `ok` or `FIX` for each part: the bot token and its scopes, the Jira sign-in, the `INC` project's statuses, the priorities, the integration user's account id and the workspace id. With `--url` it also checks that the deployment's webhook routes are live: each must refuse an unsigned request (401), where a route without its secrets answers 404.

**Checking values without uploading them (`--ask`).** The script asks for each value in the terminal, the same way the setup does, and checks them all without changing the deployment. With `--ask`, it doesn't read `.dev.vars` unless you name a file with `--vars`.

**Checking local development's values.** Without `--ask`, the script reads `.dev.vars` (or `--vars <file>`), and its first line names the file and the settings it found (names only, never values).

To watch webhooks arrive, run `npx wrangler tail` against the deployment (or watch `npm run dev`'s output): the Worker logs one line per webhook, for example `webhook slack: HTTP 200, 1 event, 0 routed to an incident`. Events reach an incident once #15 and #16 save its Slack channel and Jira ticket as routes; until then, "0 routed" is expected.
