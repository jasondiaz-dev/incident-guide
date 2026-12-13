# Incident Guide

> An AI teammate for whoever is running an outage, working across Slack, Jira, GitHub, Cloudflare dashboards and the web. Built on Cloudflare Workers AI, Agents and Workflows for Cloudflare's AI application assignment.

**Try it: https://cf-ai-incident-guide.jmdiaz.workers.dev** (choose **New incident** and describe an outage). It runs on a free Cloudflare account, so if the day's Workers AI allowance is used up the Guide says so and replies again after midnight UTC.

Opening an incident sets up the room: a Jira ticket and a dedicated Slack channel, linked to each other and to a live web view. The Guide listens to the Slack channel and the web chat and keeps one structured record (severity, status, roles, impact, timeline, action items), then keeps Slack, Jira and the web view in step as the incident moves. It reads the service's Cloudflare analytics and logs to pin down what is failing and exactly when it started, checks GitHub and the Cloudflare audit log for changes that line up with that moment, reminds the channel when a status update is due, and, once the incident is resolved, a durable Workflow drafts a blameless postmortem. It also remembers past incidents, so it can tell you when this one looks familiar.

**Status.** The web app keeps a live incident record from chat with Llama 3.3, shows both Workflows as they run, and flags overdue status updates. Saved conversation survives reloads, and the Guide recalls similar incidents from the workspace. When Slack and Jira are configured, each new incident gets a dedicated Slack channel and a Jira ticket. Slack messages and Jira comments appear in the web feed, and Jira status, priority and assignee changes update the record. Once the affected service is known, the Guide reads its GitHub repositories (read-only) for recent changes, ranks them in code, and lists the best few as changes worth a look, each with a one-line reason from Llama 3.3. People confirm or rule them out from the web app, the chat or Slack, and confirmed causes feed the postmortem. The Guide also reads the affected Worker's Cloudflare metrics and logs (read-only): code finds when errors left their baseline and moves the start time to that minute, names the failing path and Worker version, notices recovery, and measures the impact for the postmortem. The Worker's deployments and the account's audit log join GitHub's changes in the ranking. Other workspaces get simulated channels, a simulated change history and simulated Cloudflare data for the `checkout` service. [Design](docs/DESIGN.md) · [GitHub issues](https://github.com/tacomaboy/cf_ai_incident_guide/issues)

## How it meets the assignment

| Component | How Incident Guide covers it | Status |
|---|---|---|
| LLM | Llama 3.3 70B on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`): chat, turning conversation into record updates, explaining suspected changes, writing the postmortem | Working: chat replies stream from Llama 3.3 and update the record through eleven validated tools ([#3](https://github.com/tacomaboy/cf_ai_incident_guide/issues/3)), among them `query_metrics`, which answers what the Cloudflare metrics say with the numbers code measured, for the model to quote and never compute ([#19](https://github.com/tacomaboy/cf_ai_incident_guide/issues/19)); a role it records waits for the person named to confirm or reject it ([#37](https://github.com/tacomaboy/cf_ai_incident_guide/issues/37)); it also titles each incident and writes the postmortem's analysis and action items ([#4](https://github.com/tacomaboy/cf_ai_incident_guide/issues/4)). It writes a one-line reason for each recent change worth a look. Code drops a reason that claims a cause or a time, and a change is only marked as a cause when a person says so ([#17](https://github.com/tacomaboy/cf_ai_incident_guide/issues/17)). Each change worth a look also carries a High, Medium or Low level that code computes, with its evidence, commit link and suggested fix; the model quotes the level as a word and never changes it ([#63](https://github.com/tacomaboy/cf_ai_incident_guide/issues/63)). Likewise, the status moves to identified or monitoring, and an action item is added, only when a person says so ([#53](https://github.com/tacomaboy/cf_ai_incident_guide/issues/53)). Wording rules catch the plain statements; what they refuse goes to a judge model, which makes the change when it is sure, holds it for anyone to confirm with one click (or `@Incident Guide confirm` in Slack) when it is fairly sure, and otherwise leaves the Guide to ask ([#57](https://github.com/tacomaboy/cf_ai_incident_guide/issues/57)) |
| Workflow / coordination | An `IncidentAgent` Durable Object per incident (Agents SDK) with an outbox that keeps every channel in step; `IncidentOpenWorkflow` and `PostmortemWorkflow` (Workflows) for multi-step work across Slack, Jira, GitHub and Cloudflare | The opening Workflow creates and links the Jira ticket and Slack channel. Resolving starts the postmortem Workflow, which sends a summary to Slack and publishes the draft and linked follow-up tasks in Jira. The outbox delivers updates in order with retries. The web view shows Workflow progress, overdue updates, and a Retry button if a channel falls out of sync. The opening's `changes` step has the incident's agent look for recent changes in GitHub and in the Worker's Cloudflare deployments and audit log. The agent also looks again when the service, the start or the metric onset changes, one look at a time, and posts new leads to every channel through the outbox ([#17](https://github.com/tacomaboy/cf_ai_incident_guide/issues/17)). The opening's `signals` step has the agent read the Worker's Cloudflare metrics before the changes are ranked, and the agent keeps watching them on its scheduler (every 30 to 60 seconds while errors are elevated or recovering, with a cap) to post the recovery and suggest Monitoring or Resolved, never changing the status itself. The postmortem's first step makes one final read of the impact ([#19](https://github.com/tacomaboy/cf_ai_incident_guide/issues/19)). [#14](https://github.com/tacomaboy/cf_ai_incident_guide/issues/14) · [#15](https://github.com/tacomaboy/cf_ai_incident_guide/issues/15) · [#16](https://github.com/tacomaboy/cf_ai_incident_guide/issues/16) · [#19](https://github.com/tacomaboy/cf_ai_incident_guide/issues/19) · [#17](https://github.com/tacomaboy/cf_ai_incident_guide/issues/17) |
| User input (chat or voice) | Web chat beside a live incident panel (HTTP in, SSE streaming out), and the incident's own Slack channel | Web chat and Slack share an activity feed. Slack messages appear as they arrive, and the Guide uses them to update the record in batches after 15 seconds of quiet or 10 messages. Mention the Guide to get a reply, or send `@Incident Guide resolve` to resolve the incident. A browser reconnect replays what it missed. [#5](https://github.com/tacomaboy/cf_ai_incident_guide/issues/5) · [#15](https://github.com/tacomaboy/cf_ai_incident_guide/issues/15) |
| Memory or state | Incident record, activity feed and outbox per incident in the agent's SQLite storage; a `TeamAgent` per workspace holds routing, past incidents and their learnings | Working: each incident's record lives in its agent's state and its conversation in the agent's SQLite activity feed, surviving reloads and restarts. Across incidents, the `TeamAgent` keeps each resolved incident's postmortem summary, open action items and an embedding of its meaning; a new incident that resembles one is linked, and the Guide brings it up in the chat ("This incident resembles INC-1 … an open action item from INC-1 is …"). Incidents and whole workspaces can be deleted ([#6](https://github.com/tacomaboy/cf_ai_incident_guide/issues/6)) |

## How it's built

```mermaid
flowchart LR
  B[Browser] -->|"POST /chat"| W[Worker]
  B -.->|"GET /events (SSE)"| W
  W --> IA["IncidentAgent<br/>one per incident"]
  IA -->|"first message"| OW[IncidentOpenWorkflow]
  IA -->|"resolved"| PW[PostmortemWorkflow]
  OW -->|"step progress (RPC)"| IA
  PW -->|"step progress (RPC)"| IA
  OW --> TA["TeamAgent<br/>one per workspace"]
  PW --> TA
  IA -->|Llama 3.3| AI[Workers AI]
  PW -->|Llama 3.3| AI
```

Every piece is one of three kinds, chosen by what it has to guarantee:

| Piece | Kind | Why that kind |
|---|---|---|
| Routing, webhooks, the React app's files | Plain Worker code | Holds no state, so it needs no coordination: it checks a request, then hands it to the right agent or serves a file. |
| `IncidentAgent` | Agent (Durable Object) | An incident's record needs exactly one owner. The web chat, Workflow progress and scheduled reminders all change it, and a single Durable Object applies those changes one at a time, keeps the record in its own storage, and holds the open SSE streams that push each change to every browser. Reminders use the agent's scheduler, because they depend on the record (severity, the last status update) and are moved or cancelled as it changes. |
| `TeamAgent` | Agent (Durable Object) | Incident numbers must never repeat, and the index of past incidents outlives any one incident, so the workspace gets its own single owner. It is the workspace's memory: what each resolved incident taught, searched by meaning when a new one opens. |
| Deleting data | Plain Worker code | `Agent.destroy()` wipes an agent and ends its isolate, so it can't answer the request that asked for it. The Worker checks who is asking, has the agent stop its runs and reminders, then destroys it. |
| `IncidentOpenWorkflow`, `PostmortemWorkflow` | Workflows | Multi-step jobs that call the model and outside systems and take tens of seconds. Each step's result is saved, and a failed step is retried on its own (three times, with backoff), so a timeout or a redeploy resumes the job from the last finished step instead of starting over or losing it. The agent starts them and only records their progress; it never holds a long job in memory. When it restarts, it asks the engine how its runs stand, so a callback missed during a redeploy doesn't leave a job showing "running". |

**How a run flows.** The first chat message on a new incident makes the agent start `IncidentOpenWorkflow` (code decides this, not the model). Each step reports `running` and then `done`, `skipped` or `failed` back to the agent over RPC. The agent writes that into the record, and its SSE stream pushes the record to every open browser, so the web view ticks through the steps live. Resolving the incident from the chat starts `PostmortemWorkflow` the same way, and its last step saves the draft to the record and files the incident's learnings with the `TeamAgent`, which later incidents use to find similar ones.

## Running it

**Deployed app:** https://cf-ai-incident-guide.jmdiaz.workers.dev, deployed from `main` by CI (see [Deploying](#deploying)).

**Locally.** You need Node.js 20 or newer and a Cloudflare account. Workers AI always runs on Cloudflare, even in local development, so sign Wrangler in once; model calls are billed to that account.

```sh
npm install
npx wrangler login
npm run dev
```

Then open http://localhost:5173, enter your display name, and choose **New incident**. Tell the Guide what's happening ("Checkout API is throwing 5xx since 14:05. I'm IC.") and watch the record fill in and the opening steps tick by. For `checkout`, the simulated Cloudflare metrics put the onset four minutes before the time you gave (about five minutes before your report when you give no time) and move the start there; say "Rolled back PR #48, errors stopped" and the recovery finding follows under **What the metrics say** after five minutes back at baseline plus the data's lag, about nine minutes in all. Open the same link in a second browser to see both stay in step. Say it's resolved to watch the postmortem being written. For a SEV1 or SEV2 incident, a bar at the top of the page shows when a status update is due and goes away once one is posted; in demo mode (`DEMO_MODE` in `wrangler.jsonc`) one is due every minute. The Worker, both agents and both Workflows run locally in `workerd` through the Cloudflare Vite plugin.

The integrations are optional. To connect Slack, install the Slack app and set `CHANNELS_WORKSPACE`, `SLACK_BOT_TOKEN` and `SLACK_SIGNING_SECRET`. Jira uses the same workspace ID and its own site, project, API credentials, integration account ID and webhook secret. GitHub needs a read-only, fine-grained token (`GITHUB_TOKEN`) and the repositories each service lives in (`GITHUB_REPOSITORIES`, with `CHANGE_WINDOW_HOURS` optional). Check them with `npm run check:github`, which only reads. Cloudflare needs its own read-only account token (`CLOUDFLARE_READ_TOKEN`), the account id (`CLOUDFLARE_READ_ACCOUNT_ID`) and the Worker each service runs as (`CLOUDFLARE_WORKERS`, such as `checkout=acme-checkout`); check them with `npm run check:cloudflare`, which also only reads. The named workspace gets real tickets and channels for new incidents, and its incidents read the mapped repositories and Workers, once the integrations are configured. Other workspaces use simulated posts in the web feed, a simulated change history and simulated Cloudflare metrics for the `checkout` service. For local development, use `npm run dev:channels` to connect webhooks through a Cloudflare quick tunnel, add `-- --jira` to enable outbound Jira, or copy the example settings to `.dev.vars`. `dev:channels` passes the GitHub and Cloudflare read settings to the dev server from the terminal's environment. Use `npm run setup:channels` or `npx wrangler secret put NAME` for deployed settings. [Example settings](.dev.vars.example) · [Demo setup](docs/demo-setup.md) · [GitHub token](docs/demo-setup.md#8-github-17) · [Cloudflare token](docs/demo-setup.md#9-cloudflare-19)

Set your display name and optional work email on the main page. Use **Edit profile** to update them. When you open a connected incident, the Guide uses your saved email to add you to the Slack channel and Jira watch list. The incident page shows each result and lets you retry. [Portal membership setup](docs/demo-setup.md#7-joining-an-incident-from-the-portal)

Use **Copy workspace link** on the main page to give teammates a dashboard that checks for new incidents every five seconds. In an incident, mention `@Sam` or `@{Sam Lee}` in chat to show that responder a red **Join incident** alert on their dashboard until they open the incident or it resolves.

| Script | Does |
|---|---|
| `npm run dev` | Vite dev server with the Worker running in `workerd` |
| `npm run build` | Builds the React app and the Worker into `dist/` |
| `npm run typecheck` | Type-checks the app, the Worker, the tests and the Vite config |
| `npm test` | All the tests: the Vitest projects (unit tests in Node, then the Worker, agents and Workflows inside the Workers runtime, with and without simulated Cloudflare), then `npm run test:scripts` (see [Testing](#testing)) |
| `npm run test:scripts` | The scripts' own tests (`node:test`): `check:cloudflare` and `record:cloudflare` against a stubbed `fetch` |
| `npm run types` | Regenerates `worker-configuration.d.ts` after a binding changes in `wrangler.jsonc` |
| `npm run deploy` | Builds and deploys to Cloudflare |
| `npm run dev:channels` | Runs the dev server with a Cloudflare quick tunnel for Slack and Jira webhooks. Prompts for the local workspace id and optional dev Slack credentials without echoing them. Run `npm run dev:channels -- --jira` to enter Jira credentials for outbound work. The dev Jira webhook secret stays the same between runs for the same workspace id. [Setup instructions](docs/demo-setup.md#4-webhooks-during-local-development) |
| `npm run setup:channels -- --url <app>` | Sets the deployed Worker's Slack, Jira, GitHub and Cloudflare secrets: asks for each value (secrets hidden), checks it with Slack, Jira, GitHub or Cloudflare (GitHub and Cloudflare only by reading), makes the Jira webhook's secret, then uploads them all with `wrangler secret bulk`, nothing saved to disk ([docs/demo-setup.md](docs/demo-setup.md)) |
| `npm run check:channels` | Checks the Slack and Jira settings in `.dev.vars`, or with `-- --ask` the ones you paste in (secrets hidden, nothing saved): the tokens, scopes, the `INC` project's statuses and priorities; with `-- --url <app>`, that the deployment's webhook routes are live ([docs/demo-setup.md](docs/demo-setup.md)) |
| `npm run check:github` | Checks the GitHub token and `GITHUB_REPOSITORIES` in `.dev.vars`, or with `-- --ask` the ones you paste in. It refuses a classic token, then reads every endpoint the Guide uses for each repository with GET requests only. It prints the permission GitHub says each one needs, and never sends a write or prints the token ([docs/demo-setup.md](docs/demo-setup.md#8-github-17)) |
| `npm run check:cloudflare` | Checks `CLOUDFLARE_READ_TOKEN`, `CLOUDFLARE_READ_ACCOUNT_ID` and `CLOUDFLARE_WORKERS` in `.dev.vars`, or with `-- --ask` the ones you paste in (`-- --vars <file>` for another file). It fails if the read token is the deploy token, verifies the token, then reads what the Guide reads for each Worker: deployments, versions, the audit log, the GraphQL analytics queries (saying which optional fields the schema refused) and the Workers Logs keys. It prints the dashboard links to open by hand, never sends a write or prints the token, and exits 1 on a FIX ([docs/demo-setup.md](docs/demo-setup.md#9-cloudflare-19)) |
| `npm run record:cloudflare -- --worker <name> --fault <ISO> --rollback <ISO>` | After a real fault and rollback (#20), reads the Worker's metrics, logs, deployments and audit log around them and writes a scrubbed fixture to `src/worker/signals/fixtures/checkout-5xx-recorded.json`, never over the demo's hand-made `checkout-5xx.json`. The 2026-12-13 run is saved there and replayed by a test. Review a new recording before committing |
| `npm run judge:cases` | Rebuilds the judge eval (#57), `src/worker/llm/judge-eval/cases.json`, from the phrasings in `stated.test.ts` and the hand-labelled cases |
| `npm run record:judge -- --model gemma` | Records a judge model's verdicts on the eval's 300 sampled cases through Workers AI (it spends the account's neurons; `--model gpt-oss` for the other candidate). CI replays the recording |

### Testing

`npm test` needs no Cloudflare login or network. It runs three Vitest projects ([#8](https://github.com/tacomaboy/cf_ai_incident_guide/issues/8)), then the scripts' tests:

| Project | Runs | Covers |
|---|---|---|
| `unit` | `src/**/*.test.ts`, in Node | The pure logic: what a message states (severity, roles, asking to resolve, a status move, follow-up work), role matching, recovering tool calls written as text, the chat middleware, the Slack and Jira signature checks, which channel events a record change makes, and recent changes: the service-to-repository map, the GET-only GitHub client against a stubbed `fetch`, scoring and merging, and the reasons prompt. For the Cloudflare metrics (#19): the onset, recovery and impact rules, the findings' texts and redaction, the watch's cadence, the read-only client's allow-list against a stubbed `fetch`, the GraphQL and Workers Logs parsers, the Cloudflare change source, the Worker-version factor and the fold into GitHub changes, the real 2026-12-13 run replayed against those checks (`recorded.test.ts`), and the scripts' copies of the queries, and the judge (#57): how code scores what it read, and the replay of its recorded verdicts on the eval sample |
| `workers` | `test/*.test.ts` except `test/signals.test.ts`, in `workerd` through [`@cloudflare/vitest-plugin`](https://developers.cloudflare.com/workers/testing/vitest-integration/), with simulated Slack, Jira and GitHub | The Worker's routes, both agents' state through chat turns and role decisions, reminders, rate limits, deletion, the live event stream, both Workflows run by the local Workflows engine, and the channel layer: delivery in order through failures and Retry, signed webhooks taken once and never echoed, and a channel added through the registry alone. Recent changes run end to end against the simulated history: the opening step, a booked scan once the service is known, Confirm, Rule out and Undo over `POST /suspects`, a rescan after the start moves, and the postmortem's table |
| `workers-cloudflare` | `test/signals.test.ts`, in `workerd`, with simulated Cloudflare on as in `wrangler.jsonc` | The metrics watch end to end: the onset found at open and the start moved to it, each finding posted once per channel, the change scan anchored at the onset with the Worker's deploy folded into PR #48, the recovery after a rollback with the status left to people, `query_metrics`, the postmortem's measured impact, and restarts. It is its own project because the onset moves the start and anchors the change scan, while the `workers` tests move the start and expect the change window to follow |
| scripts | `npm run test:scripts`: `scripts/check-cloudflare.test.mjs`, with `node:test` | `check:cloudflare` and `record:cloudflare` against a stubbed `fetch`: the deploy token refused, the fallback to the documented analytics fields, no write or unlisted request, the token never printed, and scrubbed fixtures |

The `workers` tests replace Workers AI with a scripted fake ([`test/fake-ai.ts`](test/fake-ai.ts)): each test lists the model's replies, tool calls included, so the tests are fast and free and check what the code does with an answer, including the wrong ones the guards must refuse. See [Testing](docs/DESIGN.md#testing-8) in the design doc for what the test runtime can't do.

### Deploying

`npm run deploy` builds the app and deploys it to your account's `workers.dev` subdomain with the Wrangler login above. The first deploy creates both agents' Durable Objects, both Workflows and the rate limiters from `wrangler.jsonc`; no secrets are needed until Slack, Jira, GitHub or Cloudflare are connected.

CI (`.github/workflows/ci.yml`) type-checks, tests and builds every pull request and every push to `main`, then deploys each push to `main`. Deploying from CI needs two repository secrets (Settings → Secrets and variables → Actions); until they exist, the deploy job skips with a warning:

| Secret | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | An API token made from Cloudflare's **Edit Cloudflare Workers** template (My Profile → API Tokens), limited to this account |
| `CLOUDFLARE_ACCOUNT_ID` | The account id, from `npx wrangler whoami` or the dashboard's Workers overview |

These are Wrangler's deploy credentials, not the Guide's. The Guide reads Cloudflare metrics with its own read-only token, `CLOUDFLARE_READ_TOKEN` with `CLOUDFLARE_READ_ACCOUNT_ID`, set as Worker secrets ([Cloudflare token](docs/demo-setup.md#9-cloudflare-19)). The Worker never reads `CLOUDFLARE_API_TOKEN`, and `npm run check:cloudflare` fails if the read token is the deploy token, since the deploy token can edit Workers.

### Rate limits

The deployed app is public and every chat turn spends the account's Workers AI allowance, so it is guarded in layers:

| Limit | What it stops |
|---|---|
| 6 model requests a minute per client IP (`AI_LIMITER`): chat turns, postmortem reruns and similarity searches | One visitor using up the day's allowance. Cloudflare's rate limiting counts per location and syncs eventually, so a fast burst can get a few extra requests through before the limit holds. |
| 3 new incidents a minute per client IP (`OPEN_LIMITER`) | Flooding the workspace index and starting Workflows in bulk |
| 10 decisions a minute per client IP (`DECISION_LIMITER`): confirming a role, confirming, ruling out or undoing a change worth a look, and confirming or dismissing a change held for confirmation | Flooding the team's Slack channel and Jira ticket, since every decision is posted to both |
| One chat turn at a time per incident | Bursts on one incident; exact, because an incident's agent handles its requests one at a time |

On top of these, messages are capped at 4,000 characters, a turn makes at most ten model calls, and when the free daily allowance (10,000 neurons) runs out the Guide says so plainly instead of failing. Requests over a limit get a 429 whose message shows in the chat, or beside the button that was pressed.

### Project layout

The project is hand-built on the Agents SDK rather than generated from Cloudflare's `agents-starter` template: the starter's chat runs over WebSockets (`useAgentChat`), while this app uses plain HTTP in and Server-Sent Events out (see [Web app transport](docs/DESIGN.md#web-app-transport-http-in-sse-out)).

The React app is served by the same Worker as [static assets](https://developers.cloudflare.com/workers/static-assets/), not by Cloudflare Pages: Cloudflare now points new projects to Workers static assets, and one Worker serving both the app and its API means one deploy, one domain and no cross-origin requests. `run_worker_first` in `wrangler.jsonc` sends `/api/*`, `/agents/*` and `/webhooks/*` to the Worker; every other path is a file or, failing that, the app's `index.html`.

| Path | What it is |
|---|---|
| `src/worker/index.ts` | Worker entry: health check, webhook routes, and `routeAgentRequest` for the agents |
| `src/worker/agents/` | `IncidentAgent` (one per incident) and `TeamAgent` (one per workspace) |
| `src/worker/workflows/` | `IncidentOpenWorkflow` and `PostmortemWorkflow`, the base class that reports each step's progress, and the postmortem's Markdown template |
| `src/worker/llm/` | The chat model (defined once, in `model.ts`), the system prompt, the record tools with their validation, and the Workflows' prompts |
| `src/worker/events.ts` | Server-Sent Events from an agent to every open browser |
| `src/shared/` | The incident record type, shared by the Worker and the React app |
| `src/worker/webhooks.ts` | `/webhooks/<channel>`: checks the signature, answers at once, then routes the events to their incident |
| `src/worker/changes/` | Recent changes (#17): which repositories a service maps to, the GitHub client (GET requests only), the simulated history, the Worker's Cloudflare deployments and audit-log entries as changes (#19), scoring with the Worker-version factor, the scan that merges into the record, and each lead's confidence level with its evidence, commit link and suggested fix (#63) |
| `src/worker/signals/` | Cloudflare metrics (#19): the read-only API client and its allow-list, the GraphQL analytics and Workers Logs readers, onset, recovery and impact detection in code, the findings' texts and dashboard links, the record reducer and the watch's cadence, the settings gate, and the simulated source with its fixture |
| `src/worker/channels/` | The adapter interface and registry, the outbox, real and simulated Slack and Jira adapters, and their webhook receivers |
| `src/client/` | The React app: the workspace page, the incident page (feed, composer, record panel), and the hook that keeps the live record and feed |
| `src/worker/activity.ts` | An incident's activity feed in SQLite: chat messages, the Guide's replies and notices |
| `src/worker/deletion.ts` | Deleting an incident or a whole workspace |
| `src/worker/limits.ts` | Rate limits for the routes that spend Workers AI, for opening incidents, and for decisions every channel hears about |
| `.github/workflows/ci.yml` | CI: typecheck, tests and build on every PR, deploy on every push to `main` |
| `docs/demo-setup.md`, `docs/slack-app-manifest.yaml` | Setting up the demo Slack workspace, Jira site, GitHub token and Cloudflare read token, the demo checkout service with its traffic and fault, and the Slack app's manifest |
| `scripts/check-channels.mjs` | `npm run check:channels`: checks the Slack and Jira setup |
| `scripts/check-github.mjs` | `npm run check:github`: checks the GitHub token and repositories, reading only |
| `scripts/check-cloudflare.mjs` | `npm run check:cloudflare`: checks the Cloudflare read token, account and Workers, reading only; its tests are `scripts/check-cloudflare.test.mjs` |
| `scripts/record-cloudflare.mjs` | `npm run record:cloudflare`: records a real fault and rollback as the simulated source's fixture |
| `scripts/dev-channels.mjs` | `npm run dev:channels`: the dev server plus a quick tunnel for Slack and Jira's webhooks |
| `scripts/setup-channels.mjs` | `npm run setup:channels`: sets the deployed Worker's Slack, Jira, GitHub and Cloudflare secrets, checking each value |
| `test/` | Tests in the Workers runtime, the Workers AI fake they share, and the web app's requests as helpers |
| `vitest.config.ts` | The three test projects: `unit` in Node, and `workers` and `workers-cloudflare` in `workerd` |
| `src/worker/llm/embeddings.ts` | Text embeddings (Workers AI, `@cf/baai/bge-base-en-v1.5`) for finding similar past incidents |
| `wrangler.jsonc` | Bindings: Workers AI, the two agents' Durable Objects, the two Workflows, static assets |

| Route | Handled by |
|---|---|
| `/api/health` | The Worker |
| `GET /agents/incident-agent/:id` | That incident's `IncidentAgent`: the record |
| `GET /agents/incident-agent/:id/events` | Live record and activity, as Server-Sent Events; replays what a reconnecting browser missed |
| `POST /agents/incident-agent/:id/chat` | A chat turn: the new message only; the reply streams back as Server-Sent Events |
| `POST /agents/incident-agent/:id/postmortem` | Runs the postmortem again after a failure |
| `POST /agents/incident-agent/:id/opening` | Retries failed setup from the original report on the same incident |
| `POST /agents/incident-agent/:id/join` | Queues Slack channel membership and Jira watching for the supplied work email and returns each service's status |
| `POST /agents/incident-agent/:id/suspects` | Confirm, Rule out or Undo on a change worth a look: the change's `url`, a `decision` (`confirm`, `rule_out` or `reopen`) and the `author` (a name); 409 once the incident is resolved |
| `POST /agents/incident-agent/:id/pending` | Confirm or Dismiss on a change the judge held for confirmation: its `id`, a `decision` (`confirm` or `dismiss`) and the `author` (a name); 409 once it is no longer waiting |
| `POST /agents/incident-agent/:id/channels` | Retry on a channel that is out of sync: sends what was waiting, in order |
| `GET /agents/incident-agent/:id/jobs` | How the Workflows engine sees this incident's runs; also settles any run whose callback was missed |
| `GET /agents/team-agent/:id` | That workspace's `TeamAgent`: its incidents |
| `POST /api/workspaces/dashboard-link` | Returns a shareable dashboard token for the owner workspace in `X-Workspace` |
| `GET /api/workspace-dashboards/:token` | Lists incidents and pending callouts for the shared dashboard |
| `POST /agents/incident-agent/:id/respond` | Acknowledges pending calls to join for the supplied display name |
| `GET /agents/team-agent/:id/similar?text=…` | How each resolved incident in the workspace scores against a description: a window into its memory |
| `DELETE /api/incidents/:id` | Deletes an incident; only from the workspace that opened it (`X-Workspace` header) |
| `DELETE /api/workspaces/:id` | Deletes a workspace and every incident in it (`X-Workspace` must match) |
| `POST /webhooks/slack`, `POST /webhooks/jira` | The Worker: Slack's Events API and Jira's webhooks, live once their secrets and `CHANNELS_WORKSPACE` are set (404 until then) |
| anything else | The React app |

## Prompt history

[PROMPTS.md](PROMPTS.md) holds every prompt given to the AI coding agent, verbatim. A Claude Code hook appends each one as it is submitted.
