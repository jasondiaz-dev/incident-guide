# Demo environment: Slack, Jira, GitHub (#18, #17), Cloudflare (#19) and the demo service (#20)

How to set up the Slack workspace and Jira site the demo runs against, and the read-only GitHub token it looks for recent changes with, so they can be rebuilt from scratch. Nothing here is committed: secrets go in `.dev.vars` for local development and `npx wrangler secret put NAME --name incident-guide` for the deployed app. Every name is listed in [`.dev.vars.example`](../.dev.vars.example).

**What works once this is done.** Opening a new incident creates a Jira issue and a Slack channel in the connected workspace, with links between the web view, Jira and Slack. The Guide pins the Slack kickoff, mirrors Slack messages and Jira comments to the web feed, and posts important updates. The Jira issue tracks status and priority. With GitHub connected, the Guide lists the affected service's recent changes worth a look, read from its repositories. When the incident resolves, Jira receives the markdown postmortem and linked follow-up tasks.

**Only one workspace is connected.** The real adapters serve the workspace named by `CHANNELS_WORKSPACE`, and only its incidents read GitHub. Visitors to other workspaces see simulated posts in the web feed and a simulated change history (decided in #14).

## 1. Your workspace id

The workspace id is the browser's: open the app, then in the browser's developer console (F12, **Console**) run

```js
copy(localStorage.getItem("incident-guide.workspace"))
```

It copies the id to the clipboard: 36 characters, such as `3f2b8a6c-1d4e-4f5a-9b7c-2e8d6a4f1c3b`, without the quotes the console shows around it.

Use the id from the deployed app (https://incident-guide.jmdiaz.workers.dev) for the deployed secrets. `localhost` has storage of its own, so local development has a different id; that one goes in `.dev.vars`.

## 2. Slack

1. **Workspace.** Create a free Slack workspace for the demo (for example "Incident Guide Demo"). The Free plan allows up to 10 apps and keeps 90 days of history, which is plenty.
2. **App.** At https://api.slack.com/apps choose **Create New App**, then **From a manifest**, pick the demo workspace and paste [`slack-app-manifest.yaml`](slack-app-manifest.yaml). It sets the bot user, the scopes below, and the Events API subscription to `https://incident-guide.jmdiaz.workers.dev/webhooks/slack`.
3. **Install it** to the workspace (**Install App**), and allow the permissions it asks for. Slack offers **Create and Install** as one button, but when the demo app was made (2026-12-03) it only created the app: if **Basic Information** says the app has 0 authed users, install it from **Install App**. Copy the **Bot User OAuth Token** (`xoxb-…`): that is `SLACK_BOT_TOKEN`. Until step 6, **Event Subscriptions** shows "Your URL didn't respond": the Worker turns that check away until it has the signing secret.
4. **Signing secret.** Under **Basic Information > App Credentials**, copy the **Signing Secret**: that is `SLACK_SIGNING_SECRET`.
5. **Give the deployed app its secrets** with `npm run setup:channels` (section 5), which asks for `CHANNELS_WORKSPACE`, `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN` and optional `SLACK_RESPONDER_EMAILS`. Press Enter at the Jira questions to leave Jira for later. **Signing Secret** is in Basic Information, below **Client Secret**. Slack's Request URL check in step 6 verifies that you used the Signing Secret.
6. **Verify the Request URL.** Under **Event Subscriptions**, the Request URL shows as unverified until the Worker can check Slack's signature. Once the secrets are in, press **Retry** (or re-save the URL); it turns **Verified**. Slack can't save Event Subscriptions without this.
7. **Responders.** Invite two or three people to act as responders in the demo. The demo uses extra accounts of the owner's own (decided 2026-12-04), so it needs no one else:
   - **Addresses.** If your email supports plus addressing (Gmail does), each `you+name@…` reaches your inbox but is a separate person to Slack, for example `you+priya@…`, `you+sam@…` and `you+alex@…`. Otherwise, use other addresses you own.
   - **Invite them** from the workspace's **Invite people** (or **Add coworkers**), then open each invitation email and join, leaving the password and any code to Slack's own pages.
   - **Display names** are what the Guide shows and matches, e.g. "Priya Shah", "Sam Lee" and "Alex Kim". Names are identities in this demo (#37), so give each a different one.
   - **Acting as one** needs its own sign-in: a separate Chrome profile or a private window per responder, since one browser session holds one account per workspace.
   - **Automatic channel invites.** Set `SLACK_RESPONDER_EMAILS` to the comma-separated email addresses those members use in Slack to invite the configured responders when the channel opens. Run `npm run setup:channels` again to supply the list after the accounts have joined, or set it with `npx wrangler secret put SLACK_RESPONDER_EMAILS --name incident-guide`. Other workspace members can join through the shared incident portal. [Portal membership](#7-joining-an-incident-from-the-portal)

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

If you change the scopes in **OAuth & Permissions**, reinstall the app to grant them.

## 3. Jira

1. **Site.** Create a free Jira Cloud site for the demo (for example `incident-guide-demo.atlassian.net`). Its address, `https://<site>.atlassian.net`, is `JIRA_BASE_URL`.
2. **Project.** Create a project with the key `INC`: that is `JIRA_PROJECT_KEY` (the key, which starts each issue's id as in `INC-1`, not the project's name). Either project type works, as long as it ends up with:
   - Statuses named **Investigating**, **Identified**, **Monitoring** and **Resolved**. The Guide matches names regardless of case.
   - Transitions between any two statuses, including Investigating to Resolved.
   - A **Priority** field with **Highest**, **High** and **Medium** for SEV1, SEV2 and SEV3.
   - **Incident** and **Task** issue types with **Summary**, **Description** and **Labels** available on creation, and **Priority** on Incident.
   - Issue linking enabled with the **Relates** link type for follow-up tasks.

   Jira's menus change often, so these steps don't name them: `npm run setup:channels` (section 5) and `npm run check:channels` read the project and say what is missing.

   The demo's own project is **team-managed**. Its board columns are its statuses, and a team-managed workflow allows transitions between any two statuses unless you add rules. The demo project already had Jira's default priorities and an **Incident** issue type.
3. **Integration user.** Make a second Atlassian account just for the Guide (for example a plus-address of your own email), give it access to Jira on the site, and add it to the `INC` project. The Guide ignores changes this account makes, so they don't come back as news, while changes you make in Jira under your own account do. It takes one of the Free plan's user seats.

   Give the integration account project permissions to browse, create, edit and transition issues, add comments and attachments, and link issues.

   You can use your own account instead, and the demo does (decided 2026-12-03): no extra account or seat to look after. The cost is that the Guide then ignores your own changes in Jira too, so only other people's changes there reach it.
4. **API token.** Signed in as the integration user, create an API token at https://id.atlassian.com/manage-profile/security/api-tokens. Use a token without scopes: the Guide calls the site's own address with the account's email and token (basic auth), and scoped tokens need a different address. The token is `JIRA_API_TOKEN`, and the account's email is `JIRA_EMAIL`. Atlassian shows a token only once, so make it just before step 5; if it's lost, make another and revoke the old one.
5. **Secrets, account id and webhook.** Run `npm run setup:channels` (section 5). It signs in with the address, email and token, which also gives it the account's id (`JIRA_ACCOUNT_ID`), and checks the project. Then it makes the webhook's secret (`JIRA_WEBHOOK_SECRET`), copies it to your clipboard, and waits while you create the webhook: as a Jira admin, open **Settings > System > WebHooks** and create one with
   - **URL:** `https://incident-guide.jmdiaz.workers.dev/webhooks/jira`
   - **Secret:** paste the one on your clipboard. Jira won't show it again after saving.
   - **Issues (JQL):** `project = INC`
   - **Events:** issue **updated**, and comment **created**

   Jira signs each delivery with the secret (`X-Hub-Signature: sha256=…`), and retries a failed one up to five times with the same delivery id, which the Guide uses to drop repeats.

## 4. Webhooks during local development

Use a Cloudflare quick tunnel to deliver Slack and Jira webhooks to the local dev server. A separate Slack app and a separate Jira webhook let the deployed app keep receiving its own events. Regular `npm run dev` uses simulated channels with no setup. [Cloudflare quick tunnels](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/)

Once:

1. Install `cloudflared` (on Windows: `winget install --id Cloudflare.cloudflared`, then open a new terminal).
2. Make the dev Slack app from the manifest as in section 2, with another name such as "Incident Guide (dev)", and install it. Use a separate Slack workspace if you want to keep test incident channels separate. Set the Request URL when the tunnel starts. [Slack app manifest](slack-app-manifest.yaml)

Each session:

```sh
npm run dev:channels
```

It starts the tunnel and asks for the local app's workspace id, the dev Slack app's signing secret and bot token, and optional responder emails. The prompts are hidden. Use the workspace id from `http://localhost:5173` and keep opening incidents there. Press Enter to skip any Slack setting. The dev Jira secret stays the same for the same workspace id. The script starts the dev server, then prints the new tunnel URL and the webhook settings.

To enable real Jira ticket creation in that session, run `npm run dev:channels -- --jira`. Use a development project or site so test issues stay separate from the demo. The script asks for the site, project key, integration account email and API token in hidden prompts, and looks up `JIRA_ACCOUNT_ID` with those credentials. It passes them to the dev server in memory. Without `--jira`, outbound Jira posts are simulated and the signed Jira webhook is still available.

- **Dev Slack app > Event Subscriptions:** set the Request URL to `<tunnel>/webhooks/slack` and save once it says Verified.
- **Jira > Settings > System > WebHooks** is where you create or edit the dev webhook. Use the JQL printed by the script and select **Issue updated** and **Comment created**. Update the URL to `<tunnel>/webhooks/jira` each run. To set the secret once, press `c` in the `dev:channels` terminal, then choose **Change secret** in Jira and paste it. If the clipboard copy fails, the terminal shows the secret. Set it again only if the log shows `webhook jira: HTTP 401`.

The dev server's output shows one line per webhook. If Slack says the Request URL "responded with an HTTP error" and that line says `HTTP 401`, stop the server and run it again with the dev app's Signing Secret from Basic Information. Ctrl+C stops the dev server and the tunnel. Secrets reach the dev server through its environment (`CLOUDFLARE_INCLUDE_PROCESS_ENV`). A `.dev.vars` file takes precedence, so move it aside while you use `dev:channels`. When testing two-way Jira sync, make the Jira edits while signed in as a different account from the integration user.

## 5. Giving the deployed app its secrets

```sh
npm run setup:channels -- --url https://incident-guide.jmdiaz.workers.dev
```

It asks for each value in turn, says where to find it, and checks it straight away: the workspace id's shape, the signing secret's shape, the bot token and its scopes with Slack, the Jira values by signing in and reading the project, and the GitHub token and repositories by reading them (section 8). A wrong value is asked for again. Secrets don't show as you paste them, only their length afterwards. Enter alone skips a value and leaves the deployed one as it is, so you can run it once for Slack and again for Jira.

At the end it lists the settings it has and asks before uploading them, in one go with `wrangler secret bulk`. The values are piped to Wrangler and never written to disk: don't keep the deployed values in a file either. Then it checks that the webhook routes are live. Wrangler can't show a secret once it is put, so to change one, run the setup again (or `npx wrangler secret put NAME --name incident-guide`).

### Moving to a new address

From this version on, `setup:channels` sends the secrets to the Worker that `wrangler.jsonc` names (it passes `--name`), and refuses a workers.dev `--url` whose first label is a different Worker. An older checkout's `setup:channels` has no such check. First resolve or delete the incidents still open on the old address: once Slack and Jira point at the new Worker, replies to old incidents are ignored there, while the old Worker keeps posting until it is retired. Then, in this order:

1. Use a checkout of the latest main. Its `wrangler.jsonc` says `"name": "incident-guide"`. If `git pull` refuses because of local changes, don't commit or discard them. Make a fresh checkout instead: `git fetch origin`, then `git worktree add <dir> origin/main`, then `npm ci` in it.
2. Open the new URL and copy its workspace id. The new address has its own browser storage, so the id is new.
3. Run `npm run setup:channels -- --url <new>`. Before pasting anything, check its first line reads "...secrets of the Worker incident-guide, which <url> serves". If it says "of the Worker at <url>", the checkout is older than this change and would upload to the old Worker: stop.
   - The new Worker starts with no secrets, so give every value, because Enter leaves a setting unset. The Jira, GitHub and Cloudflare read tokens are shown only once and can't be copied from the old Worker, so make new ones (Slack's values can be copied again from the Slack app). `npx wrangler secret list --name cf-ai-incident-guide` lists the old Worker's setting names.
   - It asks for the Cloudflare read settings after GitHub. If you skip them, put them later with `npx wrangler secret put NAME --name incident-guide`. It doesn't ask for `CHANGE_WINDOW_HOURS`: if the old Worker had it, put it the same way.
   - In Jira, edit the existing webhook, set the URL and use Change secret to paste the new one (Jira won't show the old one). Then finish the run and answer y at the upload soon after, because Jira deliveries fail until the secrets are on the new Worker.
4. In the existing Slack app, change the Event Subscriptions Request URL to the new `/webhooks/slack`, only after the new Worker has `SLACK_SIGNING_SECRET`, and press Save Changes once it says Verified. Pasting the updated manifest under App Manifest also works.
5. Run `npm run check:channels -- --ask --url <new>`.
6. Retire the old Worker with `npx wrangler delete cf-ai-incident-guide`, or in the dashboard under Workers & Pages. Always name it, and check that Wrangler's question names cf-ai-incident-guide: a bare `npx wrangler delete` reads `wrangler.jsonc` and would delete the new Worker. This deletes the incidents stored on it. Then run `npx wrangler workflows list`. If incident-guide-open or incident-guide-postmortem remain, run `npx wrangler workflows delete <name>` for each. Then revoke the old Jira, GitHub and Cloudflare tokens.

## 6. Checking it

```sh
npm run check:channels -- --ask --url https://incident-guide.jmdiaz.workers.dev
npm run check:channels
```

The script signs in to Slack and Jira with the settings it is given, and prints `ok` or `FIX` for each part: the bot token and its scopes, the Jira sign-in, the `INC` project's statuses, the priorities, the integration user's account id and the workspace id. With `--url` it also checks that the deployment's webhook routes are live: each must refuse an unsigned request (401), where a route without its secrets answers 404.

**Checking values without uploading them (`--ask`).** The script asks for each value in the terminal, the same way the setup does, and checks them all without changing the deployment. With `--ask`, it doesn't read `.dev.vars` unless you name a file with `--vars`.

**Checking local development's values.** Without `--ask`, the script reads `.dev.vars` (or `--vars <file>`), and its first line names the file and the settings it found (names only, never values).

`npm run check:github` checks the GitHub token and repositories the same way (section 8).

Watch the dev server's output or run `npx wrangler tail` against the deployment to see one line per webhook. Slack events reach the incident once the opening Workflow saves its channel route. An event from an unrelated channel shows `0 routed to an incident` in the log.

To try the Slack integration after setting up the Request URL, open a new incident from the connected web workspace. Follow the channel link and check the pinned kickoff and the configured responders' membership. Send a message with a record update, such as "The rollback finished and we're monitoring now." The message should appear in the web feed immediately. After 15 seconds of quiet or 10 messages, the Guide processes the batch. Change the incident status from the web app and check for the Slack update. To finish, mention the Guide with `@Incident Guide resolve` and watch the postmortem progress on the web.

To try Jira, open a new incident and state a severity, such as SEV2. Open the linked Jira issue and check the High priority and links. Move it to Monitoring or change the assignee from a separate Jira account, then check the web record and Slack. Add a Jira comment and look for it in the web feed and Slack. Resolve the incident from the web or Slack, then check the Jira issue for its Resolved status, markdown attachment and linked Tasks.

## 7. Joining an incident from the portal

Set the work email used by your existing Slack and Jira accounts on the main page. Use **Edit profile** if you've already set your display name. When you open a shared incident from the connected workspace, the Guide uses the email saved in your browser to invite you to the Slack channel and add you to the Jira issue's watch list. The portal shows progress separately for each service and offers a retry if it can't complete a request.

- **Slack.** Use an existing Slack workspace member. The app uses the `users:read.email` and `channels:manage` scopes from the manifest to find and invite them. [Slack app manifest](slack-app-manifest.yaml)
- **Jira.** Use an active Jira account with access to the issue. Enable **Allow users to watch issues** and give the integration account **Browse users and groups**, **Browse Projects**, and **Manage watcher list**. If the project uses issue-level security, the integration account also needs permission to view the issue. Jira may hide email addresses in search results. The Guide can use a single active match with a hidden address, and reports when the search can't identify an account. [Jira user search](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-user-search/) · [Jira watchers](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-watchers/)

To try portal membership, save a work email on the main page in a different browser profile, then open the same incident link there. Check the portal's result and confirm that the account is in the Slack channel and on the Jira watch list. Open another incident from the connected workspace in that profile to check that it joins with the saved email.

## 8. GitHub (#17)

The Guide looks for recent changes to the affected service: pull requests merged into the default branch, commits, releases and production deployments in the 24 hours before the incident started. It only reads. Its GitHub client sends GET requests and nothing else, and it takes only a fine-grained token, which can be limited to reading a few repositories.

Until this is set up, and always for workspaces other than `CHANNELS_WORKSPACE`, the Guide uses a recorded change history for the `checkout` service, labelled simulated wherever it shows. #20 replaces it with one recorded from the demo repository.

1. **Token.** In GitHub, choose your profile picture > **Settings** > **Developer settings** > **Personal access tokens** > **Fine-grained tokens** > **Generate new token**, and set:
   - **Expiration:** a date, such as 90 days ahead. Make a new token before it expires.
   - **Resource owner:** the account or organization that owns the services' repositories.
   - **Repository access:** **Only select repositories**, and pick the services' repositories.
   - **Repository permissions:** **Metadata**, **Contents**, **Pull requests** and **Deployments**, each **Read-only**. Nothing else, and no account permissions.

   GitHub shows the token (`github_pat_…`) once: that is `GITHUB_TOKEN`. A classic token (`ghp_…`) is refused, because it can't be limited this way.
2. **Check the permissions in GitHub.** Open the token from **Fine-grained tokens** and check that it lists those four permissions as Read-only and nothing else. GitHub has no API that lists a token's permissions, so this page is the only place to see them.
3. **Map the services.** `GITHUB_REPOSITORIES` says which repositories each service lives in, for example `checkout=acme/checkout; payments=acme/payments,acme/platform:services/payments`. Service names are the record's, so `Checkout API` is `checkout-api`. A service has at most two repositories, and `:path` limits a shared repository to the service's folder. `CHANGE_WINDOW_HOURS` (1 to 168, default 24) sets how far back from the start the Guide looks.
4. **Set them.** For the deployed app, `npm run setup:channels` (section 5) asks for `GITHUB_TOKEN` and `GITHUB_REPOSITORIES` after Jira, in hidden prompts. It refuses a classic token and reads every repository with the token before anything is uploaded. You can also set each with `npx wrangler secret put NAME --name incident-guide`. For local development, put them in `.dev.vars`, or set them in the terminal's environment before `npm run dev:channels`, which passes them to the dev server.
5. **Check them.**

   ```sh
   npm run check:github
   npm run check:github -- --ask
   ```

   For each mapped repository, the script reads every endpoint the Guide uses: the repository, one page each of commits, closed pull requests, releases and deployments, then a commit's files, a pull request's files and a deployment's statuses. It prints `ok` or `FIX` for each, with the permission GitHub says that endpoint needs (its `X-Accepted-GitHub-Permissions` header): Metadata, Contents, Pull requests or Deployments, each Read-only. It only sends GET requests, never a write, not even one meant to fail, and it never prints the token. Like `check:channels`, it reads `.dev.vars` (or `--vars <file>`), and with `--ask` it asks for the values instead.

**Deployments.** A change that reached production is timed by its GitHub deployment. If the repository deploys without recording GitHub deployments, its changes are timed by when they merged. The demo repository (#20) deploys from a developer's machine and records no GitHub deployments, so its changes are timed by their commits, which land a minute or so before the deploy (section 10).

## 9. Cloudflare (#19)

The Guide reads Worker request and error counts, Workers Logs, deployments and audit entries. Live reads apply to incidents in `CHANNELS_WORKSPACE`. Other workspaces get simulated data for `checkout`.

1. **Create the token.** In Cloudflare, open **Manage Account > Account API Tokens**. Make an account token scoped to the demo account and set an expiry. Grant **Account Analytics: Read**, **Workers Scripts: Read** and **Audit Logs: Read**.
2. **Choose whether to include Workers Logs.** Try **Workers Observability: Read** if the token page offers it. The telemetry query API documents only an **Observability Write**-labelled permission. The Guide still sends only read queries. You decide whether to grant it. Without telemetry access, the path, HTTP status and exception breakdown is missing. Open the token's page to check its permissions, account scope and expiry.
3. **Set the values.** Use the account token as `CLOUDFLARE_READ_TOKEN` and the account's 32-character ID as `CLOUDFLARE_READ_ACCOUNT_ID`. Set `CLOUDFLARE_WORKERS` to one Worker per service, such as `checkout=acme-checkout; payments=acme-payments`. Match the service names in the incident record. Put the values in your local `.dev.vars` or export them before running `npm run dev:channels`. For the deployed app, `npm run setup:channels` asks for all three after GitHub and uploads them in the same batch. Keep the Guide token separate from `CLOUDFLARE_API_TOKEN`, which CI uses to deploy and has broader permissions.
4. **Check access and links.** Run `npm run check:cloudflare`. Add `-- --ask` to enter values in hidden prompts or `-- --vars <file>` to check another local file. Open the printed Metrics, Deployments and Logs links in the dashboard. Confirm they land on the right Worker. Check the account-wide links too. The `Logs paths` line runs the Guide's path query: the Guide reads paths from `$workers.event.request.url`, because requests through a service binding, like the demo's traffic (section 10), have no `$workers.event.request.path`. If that line says the query returned no URL groups while Workers Logs counted requests, findings will list request paths as unavailable.
5. **Record the #20 demo.** Section 10 plays the fault. After the fault and rollback, leave traffic running through 10 full recovery minutes and allow two more minutes for metrics to arrive. Use the actual fault and rollback timestamps, including their time zones.

   ```sh
   npm run record:cloudflare -- --worker acme-checkout --fault <ISO> --rollback <ISO>
   ```

   Recording uses Workers Logs along with analytics and change history. The script writes the scrubbed fixture to `src/worker/signals/fixtures/checkout-5xx-recorded.json` (a real run from 2026-12-13 is saved there and replayed by a test); the demo replay stays on the hand-made `checkout-5xx.json`. Review a new recording before committing it.

## 10. The demo service (#20)

The Guide needs a real problem to find, so the demo has its own service: `acme-checkout`, a small Worker in a private GitHub repository ([jasondiaz-dev/acme-checkout](https://github.com/jasondiaz-dev/acme-checkout)), a traffic generator that keeps requests flowing, and a fault that one command switches on and another switches off. Everything is committed in that repository, so it can be rebuilt on any Cloudflare account.

**1. The service.** `GET /health`, `GET /cart?id=<cartId>` and `POST /checkout` (`{ "cartId": "..." }`). The checkout calls a simulated payment gateway with a 2 second timeout. The repository has an eight-commit history from three made-up authors, and Workers Logs is on (`observability` in `wrangler.jsonc`, with every request logged). To deploy it:

```sh
git clone https://github.com/jasondiaz-dev/acme-checkout
cd acme-checkout
npm install
npx wrangler login    # once
npm run deploy
```

`npm run deploy` refuses to run with uncommitted changes. It tags the Worker version with the commit's 7-character hash (`workers/tag`) and uses the commit's subject as the message (`workers/message`). The Guide reads both to tie a deployment to the commit that shipped it. It doesn't use Workers Builds or GitHub Actions: a deploy from this machine is enough, and the tag does the matching. A GitHub deployment record isn't created either, so the Guide times each change by its commit instead of its deployment (see section 8).

**2. Traffic.** `traffic/` is a second Worker, `acme-traffic`, on a one-minute Cron Trigger. Each run sends 25 requests through a service binding, spread over 50 seconds: 16 checkouts, 6 carts, 2 health checks and one stray 404. A few leave out their id, so the baseline has some 400s, and about 3% of checkouts are declined (402). That is about 36,000 requests a day, within Workers Free's 100,000 a day and 50 subrequests per invocation.

```sh
npm run traffic:on       # deploys acme-traffic with TRAFFIC=on
npm run traffic:off      # deploys it with TRAFFIC=off: the cron still fires, and sends nothing
npm run traffic:status
```

It is off unless you turn it on, so it only runs around demos. Switching it deploys `acme-traffic`, not `acme-checkout`, so the checkout Worker's deployment history holds only real changes. A freshly deployed Worker's `workers.dev` address can answer 404 for the first minute.

**3. The fault.**

```sh
npm run demo:break
npm run demo:fix
```

`demo:break` makes a real commit on `main` ("Lower the payment gateway timeout to 400 ms", by Alex Kim), pushes it and deploys it with the tag. The gateway's risk review takes 0.4 to 1.0 seconds for about 40% of orders, so about 40% of checkouts outlast the new timeout. The timeout isn't caught, so the invocation fails: Workers metrics count it as an error with outcome `exception`, and the log has an `event: "error"` line with the message `Payment gateway timed out after 400ms`. Cloudflare answers the caller with a 500.

`demo:fix` refuses to run unless the deployed version is that commit. It runs `wrangler rollback` to the version before it, then pushes a revert of the commit, so the next `demo:break` starts from the original code. Either takes `-- --dry-run` to show what it would do without doing it.

**4. Connect the Guide.** For the connected workspace:

- `GITHUB_REPOSITORIES`: `checkout=jasondiaz-dev/acme-checkout`, with a fine-grained token limited to that repository (section 8).
- `CLOUDFLARE_WORKERS`: `checkout=acme-checkout`, with the read token from section 9.

**5. Dashboard views the Guide links to.** Replace nothing: these redirect to your account.

| View | URL |
|---|---|
| Metrics (requests, errors, CPU, per version) | https://dash.cloudflare.com/?to=/:account/workers/services/view/acme-checkout/production/metrics |
| Deployments and versions | https://dash.cloudflare.com/?to=/:account/workers/services/view/acme-checkout/production/deployments |
| Logs | https://dash.cloudflare.com/?to=/:account/workers/services/view/acme-checkout/production/observability/logs |
| Saved logs query: the failing checkouts (errors only; set the time range to the run) | https://dash.cloudflare.com/?to=/:account/observability/queries/qqwz2g9plh1v46sa7wn5nf45 |
| Audit log | https://dash.cloudflare.com/?to=/:account/audit-log |

The saved query keeps events that have an error. In the 2026-12-13 run it showed 279: the 93 failed requests (invocation events, `$workers.outcome` = `exception`) and two "Payment gateway timed out after 400ms" log lines for each. To see one event per failed request, filter on `$workers.event.request.url` includes `/checkout` and `$workers.outcome` = `exception`. Don't filter on `$workers.event.request.path`: requests through `acme-traffic`'s service binding carry only the URL on their invocation event, so that filter keeps just the Worker's own log lines, which have no outcome. The Worker's own `status` field doesn't work either, because a request that throws never logs one.

**6. Rehearsing it.**

1. `npm run traffic:on` and let it run for at least 20 minutes before breaking anything. The Guide finds the onset by comparing against a baseline of 10 active minutes that end 5 minutes before the first error, so a shorter run can leave it with no onset. The first time, Cloudflare took about 10 minutes to start the new cron trigger, so allow for that too.
2. `npm run demo:break`. Note the time it prints. About 40% of `/checkout` calls fail from the first request after the deploy, so the Worker's metrics and logs show the spike within a minute or two. The Guide reports the first failing minute as the onset, but it only calls an onset once three minutes in a row are elevated and it allows two minutes for Cloudflare's data to arrive, so it names it about five minutes after the break.
3. Open an incident in the app (or let it open one) while the fault runs.
4. `npm run demo:fix`. Note the rollback time it prints. The last failures come within about 30 seconds of it, while the rollback reaches every location. In the first run, 2 of 25 checkouts still failed 26 seconds after it and none of 40 failed after 52 seconds.
5. `npm run traffic:off` once you have what you need.

A run's commits, deployments and rollback stay in the Guide's 24-hour change window. A second `demo:break` within a day of the first can list the earlier run's deployment, rollback and revert among the suspects, next to the new one. Leave a day between rehearsals you mean to record from, or expect the extra entries.
