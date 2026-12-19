# Incident Guide: reference

The details behind the [README](../README.md): scripts, settings, Slack commands, routes, rate limits, the tests and the project layout. Why things are built this way is in [DESIGN.md](DESIGN.md). Connecting the real Slack, Jira, GitHub and Cloudflare is in [demo-setup.md](demo-setup.md).

## Scripts

| Script | Does |
|---|---|
| `npm run dev` | Vite dev server with the Worker, both agents and both Workflows running in `workerd` through the Cloudflare Vite plugin. Workers AI always runs on Cloudflare, so it needs `npx wrangler login` once |
| `npm run build` | Builds the React app and the Worker into `dist/` |
| `npm run preview` | Builds, then serves the built app and Worker locally with `vite preview` |
| `npm run typecheck` | `tsc -b`: the app, the Worker, the tests, `vite.config.ts`, `vitest.config.ts` and the judge eval's TypeScript |
| `npm test` | All the tests: the three Vitest projects, then `npm run test:scripts` (see [Tests](#tests)) |
| `npm run test:scripts` | The scripts' own tests (`node:test`, `scripts/check-cloudflare.test.mjs`): `check:cloudflare`, `record:cloudflare` and the audit-log rules they share with the ranking, against a stubbed `fetch` |
| `npm run types` | Regenerates `worker-configuration.d.ts` after a binding changes in `wrangler.jsonc` |
| `npm run deploy` | Builds and deploys to Cloudflare with Wrangler |
| `npm run dev:channels` | Runs the dev server with a Cloudflare quick tunnel for Slack and Jira webhooks. Needs `cloudflared` (on Windows: `winget install --id Cloudflare.cloudflared`). Prompts for the local workspace id, optional dev Slack credentials and the optional `SLACK_RESPONDER_EMAILS`, without echoing secrets. Add `-- --jira` to enter Jira credentials for outbound work. It passes the GitHub and Cloudflare read settings to the dev server from the terminal's environment. The dev Jira webhook secret stays the same between runs for the same workspace id ([setup](demo-setup.md#4-webhooks-during-local-development)) |
| `npm run setup:channels -- --url <app>` | Sets the deployed Worker's Slack, Jira, GitHub and Cloudflare secrets: asks for each value (secrets hidden), checks it with Slack, Jira, GitHub or Cloudflare (GitHub and Cloudflare only by reading), makes the Jira webhook's secret, then uploads them all with `wrangler secret bulk`, nothing saved to disk ([setup](demo-setup.md#5-giving-the-deployed-app-its-secrets)) |
| `npm run check:channels` | Checks the Slack and Jira settings in `.dev.vars`, or with `-- --ask` the ones you paste in (secrets hidden, nothing saved): the tokens, the scopes, and the statuses and priorities of the project `JIRA_PROJECT_KEY` names. With `-- --url <app>`, it checks that the deployment's webhook routes are live ([setup](demo-setup.md#6-checking-it)) |
| `npm run check:github` | Checks the GitHub token and `GITHUB_REPOSITORIES` in `.dev.vars`, or with `-- --ask` the ones you paste in. It refuses a classic token, then reads every endpoint the Guide uses for each repository with GET requests only. It prints the permission GitHub says each one needs, and never sends a write or prints the token ([setup](demo-setup.md#8-github-17)) |
| `npm run check:cloudflare` | Checks `CLOUDFLARE_READ_TOKEN`, `CLOUDFLARE_READ_ACCOUNT_ID` and `CLOUDFLARE_WORKERS` in `.dev.vars`, or with `-- --ask` the ones you paste in (`-- --vars <file>` for another file). It fails if the read token is the deploy token, verifies the token, then reads what the Guide reads for each Worker: deployments, versions, the audit log, the GraphQL analytics queries (saying which optional fields the schema refused) and the Workers Logs keys. It prints the dashboard links to open by hand, never sends a write or prints the token, and exits 1 on a FIX ([setup](demo-setup.md#9-cloudflare-19)) |
| `npm run record:cloudflare -- --worker <name> --fault <ISO> --rollback <ISO>` | After a real fault and rollback on the demo service ([#20](https://github.com/tacomaboy/cf_ai_incident_guide/issues/20)), reads the Worker's metrics, logs, deployments and audit log around them and writes a scrubbed fixture to `src/worker/signals/fixtures/checkout-5xx-recorded.json`, never over the demo's hand-made `checkout-5xx.json`. The 2026-12-13 run is saved there and replayed by a test. Review a new recording before committing it |
| `npm run judge:cases` | Rebuilds the judge eval ([#57](https://github.com/tacomaboy/cf_ai_incident_guide/issues/57)), `src/worker/llm/judge-eval/cases.json`, from the phrasings in `stated.test.ts` and the hand-labelled cases. `severity-stated.test.ts` is left out on purpose, so its phrasings never change the cases |
| `npm run record:judge -- --model gemma` | Records a judge model's answers on the eval's 300 sampled cases through Workers AI (it spends the account's neurons; `--model gpt-oss` for the other candidate). CI replays the recording |

## Settings

Every integration is optional. A workspace without them gets the simulated stand-ins. Locally the secrets go in `.dev.vars` (copy [`.dev.vars.example`](../.dev.vars.example), which explains each one) or through `npm run dev:channels`. For the deployed app, use `npm run setup:channels` or `npx wrangler secret put NAME`.

| Setting | Where | What it does |
|---|---|---|
| `DEMO_MODE` | `wrangler.jsonc` var, `"true"`, so on in the deployed app too | A status update is due every minute for SEV1 and SEV2 (otherwise every 30 minutes for SEV1 and 60 for SEV2). The commander nudge comes after 1 minute (otherwise 5). While errors are rising, elevated or recovering, the metrics watch polls every 30 seconds (otherwise 60); in quiet phases it polls every 5 minutes either way. The steady finding that suggests resolving comes once the recovery has held 5 more minutes after the recovery finding (otherwise 30), so 10 minutes from the recovery minute (otherwise 35) |
| `SIMULATED_CHANNELS` | `wrangler.jsonc` var, `slack,jira,github,cloudflare` | Which integrations get stand-ins, for every workspace except `CHANNELS_WORKSPACE` |
| `CHANNELS_WORKSPACE` | secret | The one workspace whose incidents use the real integrations. Inbound webhooks are routed to it. It is the id in that browser's `localStorage` (`incident-guide.workspace`) |
| `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `SLACK_RESPONDER_EMAILS` (optional) | secrets | Slack ([#15](https://github.com/tacomaboy/cf_ai_incident_guide/issues/15)): the bot token, the signing secret that verifies Events API requests, and members to invite to each incident channel |
| `JIRA_BASE_URL`, `JIRA_PROJECT_KEY`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, `JIRA_WEBHOOK_SECRET`, `JIRA_ACCOUNT_ID` | secrets | Jira Cloud ([#16](https://github.com/tacomaboy/cf_ai_incident_guide/issues/16)): the site, the incident project, the integration user's API credentials and account id (so its own changes don't echo back), and the webhook secret |
| `GITHUB_TOKEN`, `GITHUB_REPOSITORIES`, `CHANGE_WINDOW_HOURS` (optional) | secrets | GitHub ([#17](https://github.com/tacomaboy/cf_ai_incident_guide/issues/17)): a read-only fine-grained token (`github_pat_…`), the repositories each service lives in (`checkout=acme/checkout; payments=acme/payments`), and how many hours before the start to look (1 to 168, default 24; this one applies to every workspace) |
| `CLOUDFLARE_READ_TOKEN`, `CLOUDFLARE_READ_ACCOUNT_ID`, `CLOUDFLARE_WORKERS` | secrets | Cloudflare ([#19](https://github.com/tacomaboy/cf_ai_incident_guide/issues/19)): a read-only account token of its own (never the deploy token), the account id, and the Worker each service runs as (`checkout=acme-checkout`) |

## Slack commands

In an incident's Slack channel, ordinary messages appear in the web feed as they arrive. The Guide reads them in batches, after 15 seconds of quiet or 10 messages, with one Llama 3.3 call. The same wording rules and judge decide what they change.

| Message | Does |
|---|---|
| `@Incident Guide <anything>` | A reply in the message's thread |
| `@Incident Guide resolve` | Resolves the incident, after the rest of its batch, which starts the postmortem |
| `@Incident Guide confirm PR #48`, `rule out commit 3f9a2c1`, `reopen PR #48` | Decides a change worth a look ([#17](https://github.com/tacomaboy/cf_ai_incident_guide/issues/17)) |
| `@Incident Guide confirm` or `dismiss`, in the thread where the Guide announced held changes | Settles the changes the judge held for confirmation ([#57](https://github.com/tacomaboy/cf_ai_incident_guide/issues/57)) |

A role proposed from Slack is confirmed or rejected by the person named, in the web view.

## Routes

| Route | Handled by |
|---|---|
| `GET /api/health` | The Worker |
| `GET /agents/incident-agent/:id` | That incident's `IncidentAgent`: the record |
| `GET /agents/incident-agent/:id/events` | The live record and activity, as Server-Sent Events. It replays what a reconnecting browser missed (after `Last-Event-ID` or `?after=`), or the latest 200 items for a page that is just opening. Streams end after five minutes and the browser reconnects |
| `POST /agents/incident-agent/:id/chat` | A chat turn: the new message only. The reply streams back as Server-Sent Events. The first message opens the incident. A message over 4,000 characters gets 413, and a message while a turn is still running gets 409 |
| `POST /agents/incident-agent/:id/roles` | Confirm or Reject on a role the Guide proposed: `role` (`commander`, `comms` or `ops`), `decision` (`confirm` or `reject`) and `author` (a name). 403 unless the author is the person named, 409 when nobody is waiting ([#37](https://github.com/tacomaboy/cf_ai_incident_guide/issues/37)) |
| `POST /agents/incident-agent/:id/suspects` | Confirm, Rule out or Undo on a change worth a look: the change's `url`, a `decision` (`confirm`, `rule_out` or `reopen`) and the `author`. 409 once the incident is resolved |
| `POST /agents/incident-agent/:id/pending` | Confirm or Dismiss on a change the judge held for confirmation: its `id`, a `decision` (`confirm` or `dismiss`) and the `author`. 409 once it is no longer waiting |
| `POST /agents/incident-agent/:id/channels` | Retry on a channel that is out of sync: sends what was waiting, in order |
| `POST /agents/incident-agent/:id/opening` | Retries failed setup from the original report on the same incident |
| `POST /agents/incident-agent/:id/join` | Queues Slack channel membership and Jira watching for the supplied work email, and returns each service's status |
| `POST /agents/incident-agent/:id/respond` | Acknowledges pending calls to join for the supplied display name |
| `POST /agents/incident-agent/:id/postmortem` | Runs the postmortem again. It needs the incident resolved and no postmortem running (409 otherwise), so it also reruns a finished one. The app has no button for it; the first run starts by itself when the incident resolves |
| `GET /agents/incident-agent/:id/jobs` | How the Workflows engine sees this incident's runs. It also settles any run whose callback was missed |
| `GET /agents/team-agent/:id` | That workspace's `TeamAgent`: its incidents. The main page polls it every five seconds |
| `GET /agents/team-agent/:id/similar?text=…&service=…` | How each resolved incident in the workspace scores against a description, a window into its memory. `text` is cut to 2,000 characters; `service` is optional |
| `POST /api/workspaces/dashboard-link` | Returns the shareable dashboard token for the workspace in `X-Workspace`. It returns the same token each time |
| `GET /api/workspace-dashboards/:token` | Lists the incidents and pending calls to join for a shared dashboard |
| `DELETE /api/incidents/:id` | Deletes an incident, only from the workspace that opened it (`X-Workspace` header) |
| `DELETE /api/workspaces/:id` | Deletes a workspace and every incident in it (`X-Workspace` must match), and revokes its dashboard link, which is the only way to revoke one |
| `POST /webhooks/slack`, `POST /webhooks/jira` | The Worker: Slack's Events API and Jira's webhooks, live once their secrets and `CHANNELS_WORKSPACE` are set (404 until then) |
| Any other `/api/*`, `/agents/*` or `/webhooks/*` path | 404 from the Worker |
| Anything else | A file from Workers static assets or, failing that, the app's `index.html` |

The Worker answers WebSocket upgrades to `/agents/*` with 403, and both agents reject any state change their own code didn't make ([why](DESIGN.md#web-app-transport-http-in-sse-out)).

## Rate limits

The deployed app is public, and every chat turn spends the free account's Workers AI allowance, so it is guarded in layers ([#7](https://github.com/tacomaboy/cf_ai_incident_guide/issues/7)):

| Limit | Counts | What it stops |
|---|---|---|
| `AI_LIMITER`: 6 a minute per client IP | Requests to `/chat`, `/opening` and `/postmortem` on an incident, and to `/similar` on a workspace | One visitor using up the day's allowance |
| `OPEN_LIMITER`: 3 a minute per client IP | An incident's first chat message, which also counts against `AI_LIMITER` | Flooding the workspace index and starting Workflows in bulk |
| `DECISION_LIMITER`: 10 a minute per client IP | Every `POST` to `/roles`, `/suspects` and `/pending`: confirming or rejecting a role, confirming, ruling out or undoing a change worth a look, and confirming or dismissing a held change | Flooding the team's Slack channel and Jira ticket, since every decision is posted to both |
| One chat turn at a time per incident | A second message while the Guide is still answering gets a 409 | Bursts on one incident. Exact, because an incident's agent handles its requests one at a time |

The three limiters answer 429 with `retry-after: 60`, and the message shows in the chat or beside the button that was pressed. Cloudflare's rate limiting counts per location and syncs eventually, so a fast burst can get a few extra requests through before the limit holds. That is why the per-incident guard exists.

On top of these:

- A message is capped at 4,000 characters (413).
- A turn makes at most ten Llama 3.3 steps. The judge adds one Gemma call for each change in the turn that the wording rules refuse, so a turn can make more than ten Workers AI calls in all.
- Model calls started from Slack (reading a batch, replying to a mention) arrive over the signed `/webhooks` routes and aren't counted by `AI_LIMITER`. Slack's signature check bounds them instead.
- When the free daily allowance (10,000 neurons) runs out, the Guide says so plainly instead of failing, and answers again after midnight UTC.

## Tests

`npm test` needs no Cloudflare login or network. It runs three Vitest projects ([#8](https://github.com/tacomaboy/cf_ai_incident_guide/issues/8)), then the scripts' tests:

| Project | Runs | Covers |
|---|---|---|
| `unit` | `src/**/*.test.ts`, in Node | The pure logic. What a message states (severity, roles, asking to resolve, a status move, follow-up work, a decision on a change), role matching, recovering tool calls written as text, the chat middleware, and the Slack and Jira signature checks and adapters. Recent changes: the service-to-repository map, the GET-only GitHub client against a stubbed `fetch`, scoring and merging, each lead's confidence level, commit link and suggested fix ([#63](https://github.com/tacomaboy/cf_ai_incident_guide/issues/63)), and the reasons prompt. Cloudflare metrics ([#19](https://github.com/tacomaboy/cf_ai_incident_guide/issues/19)): the onset, recovery and impact rules, the findings' texts and redaction, the watch's cadence, the read-only client's allow-list, the GraphQL and Workers Logs parsers, the Cloudflare change source, the version factor and the fold, the real 2026-12-13 run replayed (`recorded.test.ts`), and the scripts' copies of the queries. Held changes and decisions on changes (`src/shared`), the postmortem document and its measured impact, and the React app's pure parts (the alert bar, Markdown, the record panel, the metrics section). The judge ([#57](https://github.com/tacomaboy/cf_ai_incident_guide/issues/57)): how code scores what it read, and the replay of its recorded answers on the 300-case sample against CI's limits |
| `workers` | `test/*.test.ts` except `test/signals.test.ts`, in `workerd` through [`@cloudflare/vitest-plugin`](https://developers.cloudflare.com/workers/testing/vitest-integration/), with simulated Slack, Jira and GitHub | The Worker's routes, both agents' state through chat turns and role decisions, reminders, rate limits, deletion, the live event stream, and both Workflows on the local Workflows engine. The channel layer: delivery in order through failures and Retry, signed webhooks taken once and never echoed, and a channel added through the registry alone. Slack listening, extraction and held-change replies, Jira requests in `workerd`, the judge's held changes over `POST /pending` and `@Incident Guide confirm`, and the shared dashboard. Recent changes end to end against the simulated history: the opening step, a booked scan once the service is known, Confirm, Rule out and Undo over `POST /suspects`, a rescan after the start moves, and the postmortem's table |
| `workers-cloudflare` | `test/signals.test.ts`, in `workerd`, with simulated Cloudflare on as in `wrangler.jsonc` | The metrics watch end to end: the onset found at open and the start moved to it, each finding posted once per channel, the change scan anchored at the onset with the Worker's deploy folded into PR #48, the recovery after a rollback with the status left to people, `query_metrics`, the postmortem's measured impact, and restarts. It is its own project because the onset moves the start and anchors the change scan, while the `workers` tests move the start and expect the change window to follow |
| scripts | `npm run test:scripts`: `scripts/check-cloudflare.test.mjs`, with `node:test` | `check:cloudflare` and `record:cloudflare` against a stubbed `fetch`: the deploy token refused, the fallback to the documented analytics fields, no write or unlisted request, the token never printed, and scrubbed fixtures. Also the audit-log rules the recorder shares with the ranking ([#68](https://github.com/tacomaboy/cf_ai_incident_guide/issues/68)): which entries are kept, at most the 20 nearest the fault, tail sessions, the settings patch, and account and zone scope. And reading zoneless Workers Logs times as UTC, and refusing to record when Workers Logs return no request groups |

Both Workers-runtime projects replace Workers AI with a scripted fake ([`test/fake-ai.ts`](../test/fake-ai.ts)): each test lists the model's replies, tool calls included, so the tests are fast and free and check what the code does with an answer, including the wrong ones the guards must refuse. See [Testing](DESIGN.md#testing-8) in the design doc for what the test runtime can't do.

## Project layout

| Path | What it is |
|---|---|
| `src/worker/index.ts` | Worker entry: the health check, webhook routes, the shared-dashboard and deletion routes, the AI and decision rate limits, then `routeAgentRequest` for the agents, with WebSocket upgrades refused |
| `src/worker/agents/` | `IncidentAgent` (one per incident) and `TeamAgent` (one per workspace) |
| `src/worker/workflows/` | `IncidentOpenWorkflow` and `PostmortemWorkflow`, the base class that reports each step's progress, and the postmortem's Markdown template |
| `src/worker/llm/` | The chat model (defined once, in `model.ts`, with its middlewares), the system prompt, the record tools with their validation, the strings the record tools send the model (`tool-text.ts`), the wording rules (`stated.ts`), the judge (`judge.ts`, [#57](https://github.com/tacomaboy/cf_ai_incident_guide/issues/57)) with its eval set in `judge-eval/`, recovering tool calls written as text (`text-tool-calls.ts`), Slack extraction, the change reasons prompt, the Workflows' prompts, and text embeddings (`embeddings.ts`, `@cf/baai/bge-base-en-v1.5`) for finding similar past incidents |
| `src/worker/events.ts` | Server-Sent Events from an agent to every open browser |
| `src/worker/activity.ts` | An incident's activity feed in SQLite: chat messages, the Guide's replies and notices |
| `src/worker/webhooks.ts` | `/webhooks/<channel>`: checks the signature, answers at once, then routes the events to their incident |
| `src/worker/channels/` | The adapter interface and registry, the outbox, real and simulated Slack and Jira adapters, and their webhook receivers |
| `src/worker/changes/` | Recent changes ([#17](https://github.com/tacomaboy/cf_ai_incident_guide/issues/17)): which repositories a service maps to, the GitHub client (GET requests only), the simulated history, the Worker's Cloudflare deployments and audit-log entries as changes ([#19](https://github.com/tacomaboy/cf_ai_incident_guide/issues/19)), scoring with the Worker-version factor, the scan that merges into the record, and each lead's confidence level with its evidence, commit link and suggested fix ([#63](https://github.com/tacomaboy/cf_ai_incident_guide/issues/63)). `audit-rules.mjs` is plain JavaScript so `record:cloudflare` can share it ([#68](https://github.com/tacomaboy/cf_ai_incident_guide/issues/68)) |
| `src/worker/signals/` | Cloudflare metrics ([#19](https://github.com/tacomaboy/cf_ai_incident_guide/issues/19)): the read-only API client and its allow-list, the GraphQL analytics and Workers Logs readers, onset, recovery and impact worked out in code, the findings' texts and dashboard links, the record reducer and the watch's cadence, the settings gate, and the simulated source. `fixtures/` holds the hand-made `checkout-5xx.json` the demo replays and the real 2026-12-13 run, `checkout-5xx-recorded.json`. `log-time.mjs` is shared with the recorder |
| `src/worker/dashboard-share.ts` | The shared-dashboard routes |
| `src/worker/responder-requests.ts` | Calls to join: `@mentions` and roles waiting for the person named, acknowledged by `/respond` |
| `src/worker/deletion.ts` | Deleting an incident or a whole workspace |
| `src/worker/limits.ts` | Rate limits for the routes that spend Workers AI, for opening incidents, and for decisions every channel hears about |
| `src/shared/` | The incident record type and the logic the Worker and the React app share: role matching and confirmation (`roles.ts`, [#37](https://github.com/tacomaboy/cf_ai_incident_guide/issues/37)), decisions on changes worth a look (`suspects.ts`), held changes (`pending.ts`) and Slack times |
| `src/client/` | The React app: the workspace page and dashboard, the incident page (feed, composer, record panel, alert bar), and the hook that keeps the live record and feed |
| `test/` | Tests in the Workers runtime, the Workers AI fake they share, the web app's requests as helpers, and made-up secrets for the webhook tests |
| `scripts/check-channels.mjs` | `npm run check:channels`: checks the Slack and Jira setup |
| `scripts/check-github.mjs` | `npm run check:github`: checks the GitHub token and repositories, reading only |
| `scripts/check-cloudflare.mjs` | `npm run check:cloudflare`: checks the Cloudflare read token, account and Workers, reading only. Its tests are `scripts/check-cloudflare.test.mjs` |
| `scripts/record-cloudflare.mjs` | `npm run record:cloudflare`: records a real fault and rollback as a fixture |
| `scripts/dev-channels.mjs` | `npm run dev:channels`: the dev server plus a quick tunnel for Slack and Jira's webhooks |
| `scripts/setup-channels.mjs` | `npm run setup:channels`: sets the deployed Worker's Slack, Jira, GitHub and Cloudflare secrets, checking each value |
| `scripts/judge-eval/` | `npm run judge:cases` and `npm run record:judge`, with the Vitest configs the recording runs under |
| `tools/log-prompt.mjs`, `.claude/settings.json` | The Claude Code `UserPromptSubmit` hook that appends prompts to `PROMPTS.md` |
| `.github/workflows/ci.yml` | CI: typecheck, tests and build on every PR and push to `main`, then deploy on every push to `main` |
| `.github/workflows/claude-code-review.yml`, `.github/workflows/claude.yml` | Claude Code reviews each PR when it is opened or marked ready, and answers `@claude` mentions in comments |
| `docs/DESIGN.md` | The design reference: what each piece does and why |
| `docs/demo-setup.md`, `docs/slack-app-manifest.yaml` | Setting up the demo Slack workspace, Jira site, GitHub token and Cloudflare read token, the demo checkout service with its traffic and fault, and the Slack app's manifest |
| `AGENTS.md`, `CLAUDE.md` | Project notes and review rules for Codex and Claude Code |
| `.dev.vars.example` | Every integration setting, by name, with what it is |
| `wrangler.jsonc` | Bindings: Workers AI, the two agents' Durable Objects, the two Workflows, the three rate limiters and static assets, plus the `DEMO_MODE` and `SIMULATED_CHANNELS` vars |
| `vite.config.ts` | Vite with React, the Agents SDK plugin and the Cloudflare plugin |
| `vitest.config.ts` | The three test projects: `unit` in Node, and `workers` and `workers-cloudflare` in `workerd` |
