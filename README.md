# Incident Guide

> An AI teammate for whoever is running an outage, built on Cloudflare Workers AI, Agents and Workflows.
>
> **Live: https://cf-ai-incident-guide.jmdiaz.workers.dev**

During an outage the incident commander is fixing the problem, coordinating people and keeping the record, and the record suffers first. Incident Guide keeps it for them: responders talk in the web chat or the incident's Slack channel, and the Guide keeps one structured record (severity, status, roles, impact, timeline, action items) in step across Slack, Jira and the web view. It reads the service's Cloudflare metrics and logs to find when errors started, ranks recent GitHub and Cloudflare changes against that minute for people to confirm or rule out, reminds them when a status update is due, drafts a blameless postmortem when the incident resolves, and recalls similar past incidents.

[Design](docs/DESIGN.md) | [Reference](docs/REFERENCE.md) | [Issues](https://github.com/tacomaboy/cf_ai_incident_guide/issues)

## Try it (about 10 minutes)

Open the live link in a fresh browser window (a private one works); nothing needs installing. Each browser gets its own random workspace, so Slack, Jira, GitHub and Cloudflare are simulated there and labelled so: Slack and Jira posts appear in the feed, and a simulated change history and simulated Cloudflare metrics exist for the service `checkout` only. The deployed app runs in demo mode (`DEMO_MODE`), which shortens the waits: a status update falls due every minute for SEV1 and SEV2, the commander nudge comes after one minute, and the metrics watch reads every 30 seconds while errors are rising, elevated or recovering.

1. **Set a name.** Enter a display name (say, Sam) and choose **Continue** → "Posting as Sam" and the **New incident** button appear. The button only shows once a name is saved. There is no sign-in: the name is taken as given.
2. **Open an incident.** Choose **New incident** and send `The checkout service is throwing 5xx errors, started about 10 minutes ago. SEV2, I'm IC.` → The Guide's reply streams in with a chip for each thing it recorded. The record shows INC-1, SEV2, Investigating and the service `checkout`, and the **Opening** steps tick by (Jira and Slack show as simulated). A bar asks "Are you incident commander?": choose **Confirm**, since the Guide only proposes a role and the person named confirms it. The message states the severity because the Guide sets one only when someone says it, and it gives a time that has passed because a start in the future is refused. If Service shows anything but `checkout`, send `The service is checkout.`
3. **See when it really started.** Look under **What the metrics say** (the right-hand column, or the **Record** tab on a narrow screen) → An onset finding, marked simulated: errors on the `acme-checkout` Worker rose at a minute four minutes before the time you gave, on `/checkout`, carried by one Worker version, with the top exception from Workers Logs. The start moves to that minute, marked "(from Cloudflare metrics)". The feed's notice links the Metrics, Logs and Deployments views; in the simulation they open the fixture file on GitHub.
4. **Check the leads.** Look under **Changes worth a look** → PR #48, "checkout: lower payment provider timeout to 2s", comes first at **High confidence**, with its evidence (deployed 2 minutes before the onset, and its Worker version carries the failures), a suggested fix (roll back, then revert the PR), a hedged one-line reason from the model, and **Confirm as a cause** and **Rule out**. Cloudflare's deployment of that version is folded into the PR. Code computes the level, and no score is shown.
5. **Roll back.** Send `Rolled back PR #48, errors stopped.` → The status moves to Monitoring, because a person said a rollback is in place (the metrics never move the status). The simulated data now has a rollback deployment at that minute, and about nine minutes later a **Recovered** finding appears under **What the metrics say**, with the impact ("N of M requests failed"). Carry on meanwhile. Asking `What do the metrics say?` gets the numbers code measured, quoted rather than worked out by the model.
6. **Bring in a second person.** Open the incident's URL in another browser or profile and enter another name (say, Ana) → The same incident; from now on both pages change together. Choose **Confirm as a cause** on PR #48 in one and **Rule out** on commit 3f9a2c1 in the other → Both pages update, the feed names who decided, and the simulated Slack and Jira each post the decision.
7. **Answer the reminder.** About a minute after SEV2 was set, a **Status update due** bar appeared on both pages. Tell the Guide one went out, for example `Posted an update to the status page.` → It should record a comms entry, which clears the bar until the next update falls due a minute later.
8. **Resolve.** Once the recovery finding is in, send `Resolve the incident.` (if the Guide asks first, answer yes) → The Guide replies that INC-1 is resolved and the postmortem draft is being written, and the **Postmortem** steps tick by within a minute (Freeze the record, Timeline and response times, Impact and causes, Action items, Assemble the document, Publish). The draft has response times and impact from the metrics, a "Changes looked at" table with PR #48 as a confirmed cause and who confirmed it, the timeline and action items. The simulated Slack and Jira announce it.
9. **Open a similar one.** Go back to the main page (INC-1 now shows Resolved), choose **New incident** and send `Checkout is throwing 5xx errors again. SEV2.` → The **Similar past incidents** step finds INC-1, a feed notice says "This looks like incidents the team has had before", and the Guide brings it up (in its first reply, or in the next one if the search finishes after it) and asks whether the same cause could be at work. That is the workspace's memory: INC-1's summary and open action items were filed when its postmortem was published.

**Also try:** **Copy workspace link** on the main page gives a teammate a live dashboard of the workspace's incidents. Mention `@Ana` in an incident's chat, and Ana, with that dashboard open, sees a red **Join incident** alert. When a message is unclear about a change, the Guide may hold the change rather than make it: a bar shows it with **Confirm** and **Dismiss**, and anyone can decide. **Delete workspace and all its incidents** removes everything.

**Limits.** The demo is public, so requests that use the model are limited per IP address (6 chat messages, setup retries, postmortem reruns or similarity searches a minute, plus 3 new incidents and 10 decisions a minute; two browsers on one network share them), and the Guide answers one message at a time per incident. It runs on a free account: if the day's Workers AI allowance runs out, the Guide says so and answers again after midnight UTC. [All limits](docs/REFERENCE.md#rate-limits)

**What's real.** The real Slack, Jira, GitHub and Cloudflare integrations serve one connected workspace, which visitors can't join. The Cloudflare part was exercised against a real Worker, `acme-checkout` (its code is in a private repository), with a real fault and rollback on 2026-12-13. That run was recorded as a scrubbed fixture, and a test replays it: the onset lands in the fault minute, the bad deploy is the top lead at High confidence, and the recovery is found ([#20](https://github.com/tacomaboy/cf_ai_incident_guide/issues/20), [#69](https://github.com/tacomaboy/cf_ai_incident_guide/issues/69)). The change scan reads the Worker's deployments and the account's audit log, including account and zone changes such as DNS or WAF rules ([#68](https://github.com/tacomaboy/cf_ai_incident_guide/issues/68)).

## Architecture

```mermaid
flowchart LR
  B["Browser: React app<br/>(Workers static assets)"]
  SJ["Slack and Jira<br/>(or simulated stand-ins)"]
  W["Worker<br/>routing, rate limits,<br/>webhook checks"]
  IA["IncidentAgent<br/>Durable Object, one per incident:<br/>record, feed, outbox, scheduler"]
  TA["TeamAgent<br/>Durable Object, one per workspace:<br/>numbers, routing, memory"]
  OW[IncidentOpenWorkflow]
  PW[PostmortemWorkflow]
  AI["Workers AI<br/>Llama 3.3 70B, Gemma judge,<br/>bge embeddings"]
  GH["GitHub REST API<br/>GET only"]
  CF["Cloudflare API, read-only<br/>GraphQL Analytics, Workers Logs,<br/>deployments, audit log"]

  B -->|"HTTP POST: chat, decisions"| W
  B -.->|"GET /events (SSE)"| W
  SJ -->|"signed webhooks"| W
  W --> IA
  W --> TA
  IA -->|"first message"| OW
  IA -->|"resolved"| PW
  OW -->|"step progress (RPC)"| IA
  PW -->|"step progress, draft (RPC)"| IA
  OW -->|"number, routes, similar"| TA
  PW -->|"learnings"| TA
  IA <-->|"similar incidents, calls to join"| TA
  OW -->|"create ticket + channel"| SJ
  IA -->|"outbox: in order, retried"| SJ
  IA -->|"chat, judge, change reasons"| AI
  OW -->|"title"| AI
  PW -->|"analysis, action items"| AI
  TA -->|"embeddings"| AI
  IA -->|"change scans"| GH
  IA -->|"metrics watch, change scans"| CF
```

Workspaces other than the one connected workspace get stand-ins for Slack, Jira, GitHub and Cloudflare: simulated posts in the feed, and for `checkout` a change history and API-shaped Cloudflare responses that run through the real parsers.

| Piece | Kind | Why that kind |
|---|---|---|
| The web app | React, served by Workers static assets | One Worker serves the app and its API: one deploy, one domain, no cross-origin requests. Cloudflare now points new projects to Workers static assets rather than Pages. `run_worker_first` sends `/api/*`, `/agents/*` and `/webhooks/*` to the Worker; every other path is a file or the app's `index.html`. |
| Worker | Plain Worker code | Holds no state. It checks a request (rate limits, webhook signatures, who may delete), then hands it to the right agent. It also does the deleting, because `Agent.destroy()` ends the agent's isolate, so the agent couldn't answer the request that asked for it. |
| `IncidentAgent` | Agent (Durable Object), one per incident | An incident's record needs exactly one owner. Chat turns, Slack and Jira events, buttons, Workflow progress, the metrics watch and reminders all change it. A single Durable Object applies those changes one at a time, keeps the record, feed and outbox in its own storage, and holds the SSE streams that push each change to every browser. Its scheduler runs the reminders, the metrics watch, change scans, Slack batches and outbox retries, which all depend on the record. |
| `TeamAgent` | Agent (Durable Object), one per workspace | Incident numbers must never repeat, and webhook routing and the memory of past incidents outlive any one incident, so the workspace gets its own single owner. It also holds the shared-dashboard token and the pending calls to join. |
| `IncidentOpenWorkflow`, `PostmortemWorkflow` | Workflows | Multi-step jobs that call the model and outside systems over tens of seconds. Each step's result is saved and retried on its own (three times, with backoff), so a timeout or a redeploy resumes from the last finished step. The agent starts them and records their progress; when it restarts, it asks the engine how its runs stand. |
| Llama 3.3 70B, Gemma 4 26B A4B, bge-base | Workers AI models | Llama 3.3 (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) writes chat replies and tool calls, incident titles, change reasons and the postmortem. The judge, Gemma 4 26B A4B (`@cf/google/gemma-4-26b-a4b-it`), is a different model on purpose, so the two don't share blind spots. `@cf/baai/bge-base-en-v1.5` embeds incidents for the memory. |
| GitHub and Cloudflare clients | Read-only clients inside the agent, not channels | They only read, so they provision and deliver nothing. The agent runs them one scan or check at a time, never inside a Workflow step (10 ms of CPU on Workers Free) or a chat turn. |

**How a run flows.** The first chat message on a new incident makes the agent start `IncidentOpenWorkflow`; code decides this, not the model. Its steps register the incident, create and link the Jira ticket and Slack channel, take a first look at the Cloudflare metrics, rank recent changes against the onset, and look for similar past incidents. Each step reports `running`, then `done`, `skipped` or `failed`, to the agent over RPC. The agent writes that into the record, and its SSE stream pushes the record to every open browser. Any move to resolved (from the web chat, Slack, Jira or a confirmed held change) starts `PostmortemWorkflow` the same way. Its last step hands the draft to the agent and files the incident's learnings with the `TeamAgent`; the agent's outbox then posts the draft to Slack and Jira.

The project is hand-built on the Agents SDK rather than generated from Cloudflare's `agents-starter` template: the starter's chat runs over WebSockets (`useAgentChat`), while this app uses plain HTTP in and Server-Sent Events out. Both agents extend the SDK's `Agent` class.

## Key decisions

Each links to the part of [DESIGN.md](docs/DESIGN.md) with the detail and the testing behind it.

1. **HTTP in, Server-Sent Events out; WebSockets refused.** The page only needs server push, and SSE is plain HTTP that passes proxies, can be read with `curl`, and replays missed events on reconnect. A test on 2026-12-01 showed one WebSocket message could replace an incident's state, so the Worker answers WebSocket upgrades with 403. The cost: an agent can't hibernate while a page holds its stream, so hidden tabs close it. Rejected: the Agents SDK's WebSocket state sync (`useAgent`, `useAgentChat`). [Design](docs/DESIGN.md#web-app-transport-http-in-sse-out)
2. **Hand-built on the `Agent` class, one Worker for the app and the API.** The Workflow integration this relies on (`AgentWorkflow`, `runWorkflow`, progress callbacks) is documented for `Agent`. Rejected: the SDK's Lifecycle on a plain Durable Object. [Design](docs/DESIGN.md#architecture)
3. **One agent per incident, one per workspace.** One owner applies every change in order, which also makes "one chat turn at a time" exact. Incident ids are random UUIDs, so links can't be guessed. Rejected: one shared store for all incidents, or keeping workspace routing and memory inside each incident. [Design](docs/DESIGN.md#architecture)
4. **Workflows for provisioning and the postmortem; the agent for scans and checks.** Steps are saved and retried on their own: a production deploy on 2026-12-03 landed mid-postmortem and every step still ran once. Scans and metrics checks stay in the agent, because a Workflow step on Workers Free gets 10 ms of CPU and a chat turn's time belongs to the model. Rejected: long jobs held in the agent's memory or inside a chat turn. [Design](docs/DESIGN.md#opening-an-incident-incidentopenworkflow)
5. **Code computes the numbers; the model quotes them.** Onset, recovery, impact, time to detect and to mitigate, change scores and confidence levels are all code. In a live check Llama copied the metrics into the impact and got them wrong. The score is never shown, since it would read as a probability. Rejected: letting the model compute or estimate numbers and times. [Design](docs/DESIGN.md#as-built-19-cloudflare-signals-and-changes)
6. **People decide; wording rules gate the model.** In testing Llama resolved incidents after hearing a fix worked, set SEV1 and made the sender IC from "The payments page is down for everyone", and moved the status on "lines up". So resolving, severity, status, action items and decisions on changes go through only when the latest message states them, or when the judge in decision 7 reads them in it ([#31](https://github.com/tacomaboy/cf_ai_incident_guide/issues/31), [#53](https://github.com/tacomaboy/cf_ai_incident_guide/issues/53)), a role is only proposed until the person named confirms it ([#37](https://github.com/tacomaboy/cf_ai_incident_guide/issues/37)), and tool calls the model writes out as text are recovered ([#33](https://github.com/tacomaboy/cf_ai_incident_guide/issues/33)). A change of severity records the level it moves to ("downgrade from SEV1 to SEV2" records SEV2). Otherwise a message naming two levels records neither and the Guide asks which of the two, and one naming a level off the scale (SEV0, SEV4, P0) records nothing and the Guide asks which of SEV1, SEV2 or SEV3. Neither goes to the judge ([#13](https://github.com/tacomaboy/cf_ai_incident_guide/issues/13)). Rejected: rules in the prompt alone, which Llama kept only some of the time. [Design](docs/DESIGN.md#how-the-llm-updates-the-record)
7. **A different model judges what the rules miss.** Plain wording the rules refuse ("we're good to call it") goes to Gemma 4 26B A4B, which is told which part of the record a change touches but never the proposed value. Code scores its reading: above 90 the change is applied, from 50 to 90 it is held for anyone to confirm with one click (a role, from 50 up, is instead proposed to the person named, who alone confirms it), and below 50 the Guide asks. Gemma beat `@cf/openai/gpt-oss-20b` on a 300-case recorded eval that CI replays (it applied 5 of 194 changes nobody stated; gpt-oss applied 32). Rejected: gpt-oss-20b, and a judge shown the proposal, which both models talked themselves into ([#57](https://github.com/tacomaboy/cf_ai_incident_guide/issues/57)). [Design](docs/DESIGN.md#how-the-llm-updates-the-record)
8. **Read-only integrations with tokens of their own.** The GitHub client has one GET function and accepts only fine-grained tokens. The Cloudflare client has an allow-list of read endpoints and its own read token, and `check:cloudflare` fails if that token is the deploy token. Rolling back stays a human decision. Rejected: reusing the deploy token or a classic GitHub token, and commenting on PRs, which needs write access. [Design](docs/DESIGN.md#root-cause-help-signals-and-changes)
9. **Direct APIs and a small tool set, not MCP.** Opening the ticket and channel and posting updates are code paths, and the model gets eleven validated tools. Cloudflare's per-product MCP servers for observability, GraphQL and the audit log are deprecated, the API server runs model-written JavaScript where finding the onset needs fixed queries, and `addMcpServer` stores the Bearer header in plain text. Rejected: vendors' MCP servers as the model's tools. [Design](docs/DESIGN.md#code-does-what-must-happen-the-model-gets-a-small-tool-set), [why not MCP](docs/DESIGN.md#as-built-19-cloudflare-signals-and-changes)
10. **An outbox keeps every channel in step.** A record change and its per-channel deliveries are written in one SQLite transaction, then sent in order and retried (from 5 seconds up to 10 minutes). A channel that keeps failing is parked with "Jira out of sync" and a Retry button rather than skipped. Rejected: posting straight from tools without retries, or leaving posting to the model. [Design](docs/DESIGN.md#keeping-channels-in-step-the-outbox)
11. **Unconnected workspaces get simulated stand-ins.** Reviewers can't join the demo Slack, Jira or Cloudflare account, and public visitors must not cause real posts or reads. The stand-ins use the same paths as the real systems (the outbox, and the real parsers on API-shaped responses) and are labelled wherever they show. Rejected: a demo-only code path, or asking reviewers to connect their own accounts. [Design](docs/DESIGN.md#channels)
12. **Past incidents matched by embeddings in code, not Vectorize.** A workspace holds hundreds of incidents at most, so an index would be one more resource to keep in step. The score is cosine similarity plus small boosts for shared keywords and the same service, counted as similar at 0.70, a threshold calibrated on 2026-12-01. Rejected: Vectorize, and keyword-only matching. [Design](docs/DESIGN.md#memory-6)
13. **Per-IP rate limits plus one turn per incident.** The browser makes up its workspace id, so limits are per IP. The rate-limit binding syncs eventually (a burst of ten got through in production), so one chat turn at a time per incident is the exact guard. Rejected: per-workspace limits, or the binding alone. [Design](docs/DESIGN.md#scope)
14. **Names are identities; no sign-in.** A "Posting as" name is taken as given: role confirmation trusts it, and the browser's random workspace id is the credential for deleting data. A production version would tie names to signed-in users. Rejected: sign-in, which is out of scope for the submission ([#37](https://github.com/tacomaboy/cf_ai_incident_guide/issues/37)). [Design](docs/DESIGN.md#web-app-transport-http-in-sse-out)

## How it uses Cloudflare

| Component | How | Issues |
|---|---|---|
| LLM | Llama 3.3 70B on Workers AI: chat with eleven validated tools, incident titles, change reasons and the postmortem. Gemma 4 26B A4B as the judge, and bge-base embeddings for memory | [#3](https://github.com/tacomaboy/cf_ai_incident_guide/issues/3), [#4](https://github.com/tacomaboy/cf_ai_incident_guide/issues/4), [#17](https://github.com/tacomaboy/cf_ai_incident_guide/issues/17), [#57](https://github.com/tacomaboy/cf_ai_incident_guide/issues/57) |
| Workflows and coordination | An agent (Durable Object) per incident and per workspace, `IncidentOpenWorkflow` and `PostmortemWorkflow`, an outbox that keeps Slack, Jira and the web view in step, and the agent's scheduler for reminders, the metrics watch and change scans | [#4](https://github.com/tacomaboy/cf_ai_incident_guide/issues/4), [#14](https://github.com/tacomaboy/cf_ai_incident_guide/issues/14), [#17](https://github.com/tacomaboy/cf_ai_incident_guide/issues/17), [#19](https://github.com/tacomaboy/cf_ai_incident_guide/issues/19) |
| User input | The web chat (HTTP in, SSE out) and the incident's Slack channel ([Slack commands](docs/REFERENCE.md#slack-commands)). Voice input is an open stretch goal | [#5](https://github.com/tacomaboy/cf_ai_incident_guide/issues/5), [#15](https://github.com/tacomaboy/cf_ai_incident_guide/issues/15), [#12](https://github.com/tacomaboy/cf_ai_incident_guide/issues/12) |
| Memory and state | Per incident: the record in the agent's state, and the activity feed and outbox in its SQLite. Per workspace: incident numbers, webhook routing, past incidents with their summaries, open action items and embeddings, the dashboard token and calls to join | [#6](https://github.com/tacomaboy/cf_ai_incident_guide/issues/6) |

## Run it locally

You need Node.js 22.12 or newer (Wrangler 4.170 requires it; CI uses Node 24) and a Cloudflare account. Workers AI always runs on Cloudflare, even in local development, so sign Wrangler in once; model calls are billed to that account.

```sh
npm install
npx wrangler login
npm run dev
```

Open the address Vite prints (usually http://localhost:5173). The Worker, both agents and both Workflows run locally in `workerd` through the Cloudflare Vite plugin, with `DEMO_MODE` and the simulated integrations from `wrangler.jsonc`, so [the walkthrough above](#try-it-about-10-minutes) works the same way.

**Optional integrations.** Each stays simulated until its settings are present, and only the workspace named by `CHANNELS_WORKSPACE` uses the real ones. Settings go in `.dev.vars` (copy [`.dev.vars.example`](.dev.vars.example)); the full list is in [REFERENCE.md](docs/REFERENCE.md#settings).

- **Slack and Jira** ([#15](https://github.com/tacomaboy/cf_ai_incident_guide/issues/15), [#16](https://github.com/tacomaboy/cf_ai_incident_guide/issues/16)): create the Slack app from [its manifest](docs/slack-app-manifest.yaml) and set up a Jira project ([Slack](docs/demo-setup.md#2-slack), [Jira](docs/demo-setup.md#3-jira)). `npm run dev:channels` runs the dev server behind a Cloudflare quick tunnel for their webhooks, and needs `cloudflared`. A saved work email on the main page adds you to the Slack channel and Jira watch list of a connected incident ([setup](docs/demo-setup.md#7-joining-an-incident-from-the-portal)).
- **GitHub** ([#17](https://github.com/tacomaboy/cf_ai_incident_guide/issues/17)): a read-only fine-grained token and the repositories each service lives in. `npm run check:github` checks them by reading ([setup](docs/demo-setup.md#8-github-17)).
- **Cloudflare** ([#19](https://github.com/tacomaboy/cf_ai_incident_guide/issues/19)): a read-only account token of its own and the Worker each service runs as. `npm run check:cloudflare` checks them by reading ([setup](docs/demo-setup.md#9-cloudflare-19)).

## Tests

`npm test` needs no Cloudflare login or network. It runs about 2,200 tests in about 20 seconds: three Vitest projects, then the scripts' tests.

| Project | Runs in | Covers |
|---|---|---|
| `unit` | Node | The pure logic: the wording rules, role matching, scoring and confidence levels, the onset and recovery rules, the API parsers, the judge's scoring and the replay of its recorded eval, and the real 2026-12-13 Cloudflare run replayed |
| `workers` | `workerd` | The Worker, both agents and both Workflows on the real runtime: routes, chat turns, decisions, reminders, rate limits, deletion, the event stream, the outbox and webhooks, with simulated Slack, Jira and GitHub |
| `workers-cloudflare` | `workerd` | The metrics watch end to end with simulated Cloudflare: the onset, the change scan anchored at it, the recovery, and the postmortem's measured impact |
| scripts | `node:test` | `check:cloudflare` and `record:cloudflare` against a stubbed `fetch`, and the audit-log rules they share with the ranking |

Workers AI is replaced by a scripted fake ([`test/fake-ai.ts`](test/fake-ai.ts)), so the tests check what the code does with an answer, including the wrong ones the guards must refuse. The real models were checked by hand, as written up in DESIGN.md. [Tests in detail](docs/REFERENCE.md#tests)

## Deploy

`npm run deploy` builds the app and deploys it to your account's `workers.dev` subdomain with the Wrangler login above. The first deploy creates both agents' Durable Objects, both Workflows and the rate limiters from `wrangler.jsonc`. No secrets are needed until an integration is connected; `npm run setup:channels -- --url <app>` then checks and uploads them all.

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml), on Node 24) type-checks, tests and builds every pull request and every push to `main`, then deploys each push to `main`. The live link is deployed this way. Deploying from CI needs two repository secrets (Settings → Secrets and variables → Actions); until they exist, the deploy job skips with a warning:

| Secret | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | An API token made from Cloudflare's **Edit Cloudflare Workers** template (My Profile → API Tokens), limited to this account |
| `CLOUDFLARE_ACCOUNT_ID` | The account id, from `npx wrangler whoami` or the dashboard's Workers overview |

These are Wrangler's deploy credentials, not the Guide's. The Guide reads Cloudflare with its own read-only token, `CLOUDFLARE_READ_TOKEN` with `CLOUDFLARE_READ_ACCOUNT_ID`, set as Worker secrets. The Worker never reads `CLOUDFLARE_API_TOKEN`, and `npm run check:cloudflare` fails if the read token is the deploy token, since the deploy token can edit Workers.

Two more workflows run Claude Code on the repository: a review of each pull request when it opens, and answers to `@claude` mentions.

## Reference

[docs/REFERENCE.md](docs/REFERENCE.md) has the scripts, settings, Slack commands, routes, the rate limits in full, the tests in detail and the project layout. [docs/DESIGN.md](docs/DESIGN.md) is the design reference: what each piece does, why, and what testing showed. [docs/demo-setup.md](docs/demo-setup.md) sets up the real Slack workspace, Jira site, GitHub and Cloudflare tokens, and the demo service.

## Prompt history

[PROMPTS.md](PROMPTS.md) holds every prompt typed to the AI coding agents while building this, verbatim and oldest first. Claude Code did most of the work, and a `UserPromptSubmit` hook ([`tools/log-prompt.mjs`](tools/log-prompt.mjs)) appends each prompt as it is submitted. Codex built PRs #45 to #51; its prompts were copied in from its session file at their own times. The file's header says what is left out and which private details were masked.

The app's own prompts to Workers AI are in [`src/worker/llm/prompt.ts`](src/worker/llm/prompt.ts) (the chat), [`workflow-prompts.ts`](src/worker/llm/workflow-prompts.ts) (titles and the postmortem), [`change-reasons.ts`](src/worker/llm/change-reasons.ts) and [`judge.ts`](src/worker/llm/judge.ts).
