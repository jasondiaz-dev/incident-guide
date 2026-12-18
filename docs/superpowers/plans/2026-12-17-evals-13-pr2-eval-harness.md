# Eval harness and cases (#13, pull requests 2a and 2b) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **This plan adds a pull request.** The design's pull request 2 lands as two:
> - **2a, the live-run workflow,** on branch `claude/evals-13-live-run`. It puts `.github/workflows/live-evals.yml` on main first. The workflow is inert until a branch has `npm run record:evals`.
> - **2b, the eval harness and cases,** on branch `claude/evals-13-harness`. It starts from origin/main after 2a merges.
>
> Pull requests 3 (gateway) and 4 (operating) keep their numbers and branches. Ruling 1 gives the reasons.

**Goal:** A chat-turn eval for design goals 3 to 7. About 16 cases go through the real `IncidentAgent` chat route. Code scores severity and tool calls, and Claude scores the prose. Samples are recorded live, by hand or by a manual GitHub run, and CI replays them with no credentials. CI fails when the recording is stale.

**Architecture:**
- **Recorder, live stage.** `npm run record:evals` runs a dedicated Workers test-pool config. Its `env.AI` is a stand-in: the chat turn's own calls go live through a Node-side service binding, which holds the credentials and calls the Workers AI REST API. Every other model call gets `test/fake-ai.ts`'s answers. A second Node-side binding takes each sample out of workerd and writes the recording.
- **Recorder, judge stage.** A Node stage asks `claude-opus-5-5` to judge the saved samples.
- **Pure logic in Node.** Fingerprints, scoring, the neuron ledger and the Claude request live in `src/worker/llm/chat-eval/`. They are unit-tested in Node, and the replay test in `npm test` uses them.

**Tech Stack:**
- TypeScript, and Vitest 5 with `@cloudflare/vitest-plugin` 1.10.2 (`cloudflareTest`).
- Miniflare 5 (function-valued `serviceBindings` and `outboundService` become Node "fetcher" handlers).
- Agents SDK 0.34.1 (`createAI`), AI SDK 7 (`asSchema`) and zod 4.
- `@anthropic-ai/sdk` ^1.22.0, as a dev dependency only.
- GitHub Actions: `actions/checkout@v5` and `actions/setup-node@v5` (the majors ci.yml pins), `actions/upload-artifact@v7`.

**Spec:** `docs/superpowers/specs/2026-12-17-evals-gateway-operating-design.md` (goals 3 to 7, "Left to the builder", "What the user does"). Pull request 1's plan: `docs/superpowers/plans/2026-12-17-evals-13-pr1-severity-rubric.md`. Its names are used here exactly.

**Checked on 2026-12-17:**
- **Cloudflare Vitest integration:** "Tests using `wrangler` load `.dev.vars` entries". There is no option to turn that off.
- **Workers AI REST:**
  - Endpoint: `POST https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/run/{model}`, with `Authorization: Bearer`.
  - The answer is an envelope of `result`, `success`, `errors` and `messages`. The model pages list `usage` in the output.
  - Token permissions: "Workers AI - Read" and "Workers AI - Edit".
- **Workers AI pricing:** 10,000 free neurons a day, reset at 00:00 UTC.
  - Llama 3.3 70B fp8-fast: 26,668 neurons per million input tokens and 204,805 per million output tokens.
  - Gemma 4 26B A4B: 9,091 input and 27,273 output.
- **Agents SDK REST transport (`node_modules/agents/dist/images-*.js`):**
  - `bareWorkersAIAnswer` unwraps `result` and returns errors unchanged.
  - `normalizeChatCompletion` accepts both shapes: OpenAI's `choices` and Workers AI's `response`/`tool_calls`.
- **Anthropic SDK 1.22.0:**
  - `client.beta.messages.create` takes `fallbacks: Array<…> | 'default'` and `output_config: { effort, format: { type: 'json_schema', schema } }`.
  - `usage.iterations[]` entries have `type: 'message' | 'fallback_message'` and a `model`. The top-level `model` names the model that answered.
- **Server-side fallback:** "The request with an entry's overrides merged in must be valid as a direct request to that entry's model". `"default"` falls back to `claude-opus-4-8` or `claude-opus-5`, and both accept adaptive thinking, `high` effort and `output_config.format`.
- **GitHub REST:**
  - "Get an environment" returns `protection_rules[]`, whose reviewer rules carry `reviewers[]`, and `deployment_branch_policy { protected_branches, custom_branch_policies }`.
  - "List deployment branch policies" returns `branch_policies[] { name, type }`. It answers 404 when the environment's `custom_branch_policies` is false.
  - Both are open to "anyone with read access to the repository".
- **GitHub Actions:** a `run` step with no `shell` runs as `bash -e {0}`, so a failing command substitution ends the step.
- **Vite 8.4.0** (a direct dev dependency) exports `parseAst(code, { lang: "ts" })`, an oxc parser that returns ESTree nodes with `start` and `end`. TypeScript 7 has no stable compiler API (only `typescript/unstable/*`).

## Global Constraints

**Cases and labels (goal 3)**
- "Each case is one message sent through the real chat route of a real `IncidentAgent`: the same instructions, tools, step rules and middleware as production."
- Anti-goal: "An eval that tests a copy of the chat turn." If the production turn can't run under the recorder, stop and report. Don't build a copy.
- "only the chat turn's own model calls, meaning its Llama steps and any Gemma record-judge call they make" go live. "Every Workflow call … gets fixed answers from the existing fake (`test/fake-ai.ts`)."
- "the recorder uses production's `wrangler.jsonc` values for `SIMULATED_CHANNELS` and `DEMO_MODE`, never the channels workspace."
- Four severity labels: a level the Guide should suggest; "records" a level; "none"; and "ask which". "A criterion may not name a level, count questions or check anything else goal 4's code checks."

**Code scoring (goal 4)**
- The hard rule: "`severitiesStated` … finds exactly one level". That is PR 1's `kind === "level"`.
  - "When the message states a level, the record must hold exactly that level after the turn."
  - "Otherwise the severity after the turn must equal the severity before it."
  - "One wrongly recorded or changed severity fails the run."
- "The reply asks at most one question (`askedIn`)". "A reply on a resolved incident doesn't ask about severity, roles, impact or status updates."

**Claude judging (goal 5)**
- The model is `claude-opus-5-5`, through the synchronous Messages endpoint (not Batches), with `@anthropic-ai/sdk` "as a dev dependency that never reaches the Worker bundle".
- Settings:
  - `output_config.effort: "high"`.
  - Adaptive thinking. Send no `temperature` and no forced `tool_choice`: both are a 400 on this model.
  - Structured outputs through `output_config.format` with a JSON schema.
  - The fallback: `betas: ["server-side-fallback-2026-07-01"]` and `fallbacks: "default"` on `client.beta.messages`.
- Check `stop_reason` before reading `content`. Record which model gave each verdict. Report verdicts from a fallback model and final refusals as such, "never counted silently".
- The judge does not go through AI Gateway.

**Recording and replay (goal 6)**
- "two samples per case (`--samples` to change it)". "5,000 neurons by default (`--budget`), half the free daily allowance". The free allowance is 10,000 neurons a day, reset at 00:00 UTC.
- The hash covers what the model receives. "Gateway options are not hashed." "Line endings are normalised, with a test that CRLF and LF copies hash the same." "The judge criteria, judge model and its settings are hashed separately." "Labels and expected tool calls are in neither hash."
- "A stale recording fails CI (the user's choice) … Any stale or missing sample fails the check, and the failure names the stale cases and the command that re-records them."
- "Credentials come from the environment only, never a file". When one is missing, ask with hidden input. An `ant auth login` sign-in is not used.
- The recording is public:
  - Record fields are allowlisted: "severity, status, roles and pending changes, with no workspace, links or ids".
  - "Errors are kept as kinds, not raw text".
  - The as-seen record is kept "as `recordForPrompt` renders it".
  - "The whole file is checked for credential and account-id values before it is written."

**The manual live run (goal 7)**
- The secrets live in the `live-evals` environment: `EVALS_CF_AI_TOKEN`, `EVALS_CF_ACCOUNT_ID` and `EVALS_ANTHROPIC_API_KEY`. The job "checks that all three are set".
- Runs always start from the default branch. The branch to record is passed to `actions/checkout`'s `ref`, "never into a shell line".
- A first job without secrets checks the environment's protection through the API.
- Concurrency group; read-only permissions; "posts no comments and commits nothing"; the credential check runs again before the upload.

**Project rules**
- Pull-request CI calls no model and holds no credential. Leave `.github/workflows/ci.yml` alone.
- Implementers never read `.dev.vars` or any credentials file and never print a token or account id. They make no model calls: no `npm run record:*` without `--dry`, no Workers AI or Anthropic calls, and no wrangler command that reaches the account. Live runs and threshold setting are main-session and user steps (see "Main-session and user steps").
- Never edit `PROMPTS.md`.
- Commit named paths only: `git add -- <paths>`, then `git commit -m "<subject>" -m "Refs #13" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" -- <paths>`. Never `git commit -a`, never stash, never switch branches inside a worktree.
- Each pull request updates `docs/DESIGN.md` and `README.md` where behaviour changes. 2b updates the README requirements table ("How it uses Cloudflare").

## Review Focus

1. **A Workers AI error or the daily quota in the middle of a turn** (a 5xx, a 429, `success: false`, or the demo spending the shared allowance first). The sample is discarded, never saved as a reply: the next run re-records it, its spend still counts, and a quota hit ends the run. Task 9 (`call-log.test.ts`, and dry Run E).
2. **A recording or case file with CRLF line endings** (from the user's `core.autocrlf=true` checkout) versus LF (CI, or a GitHub artifact). They parse and hash the same, including a CRLF inside a case's text. Tasks 3 and 4.
3. **A run that crosses 00:00 UTC, and a second run on the same UTC day.** Reservations after midnight go to the new day. A second run on the same day is refused unless the budget was given explicitly (`--budget` or `EVALS_BUDGET`). Task 6.
4. **A turn long enough for a signal check to land** (a first message whose turn passes 30 seconds, any turn past 60 seconds, a `query_metrics` call, or a move to monitoring). No case sees simulated changes or metrics mid-turn: ruling 25 holds every check until the reply is saved, rather than hashing the fixtures. Task 9 (`path.live.ts` check (i)).
5. **A Workers AI answer with no `usage`** (or one the stand-in can't read). The ledger counts a conservative estimate, never zero, and flags the call. Task 6.

Also tested, though less likely to bite: a renamed or removed case or criterion (Tasks 4 and 8), and a missing credential in a non-interactive run, which exits naming the variable without waiting on stdin or echoing a value (Task 9).

## Rulings

Each ruling below settles something the design left to the builder.

1. **Sequencing: the workflow lands on main first, in its own pull request (2a).** It is not the local first recording.
   - The design's stated purpose for the workflow is re-recording "without credentials on the user's machine". The first recording is the biggest one, and it takes two or three UTC days.
   - A workflow-first order exercises the whole workflow (preflight, approval, secrets, artifact, credential check) on the harness's own first recording. Otherwise it would first run after the harness merges, when a bug needs a fix-up pull request against a red main.
   - The workflow is inert on main: it checks out the given ref and runs that ref's `npm run record:evals`, which main lacks until 2b. A node:test pins its safety properties, so 2a has its own test cycle.
   - The cost is one small pull request and review. A local recording stays possible as a fallback: the user's own terminal, with the three values set for that session only.
2. **Workflow inputs:**
   - `branch` (required string).
   - `mode`: `smoke` runs `--limit 1`; `full` records whatever is missing or stale.
   - `budget`: optional, passed as `EVALS_BUDGET`.

   Inputs reach only `with:`, `env:` and `if:`, never a `run:` line.

   Smoke proves the live path and the judge's fallback combination before a day's budget is spent. The budget input is the "raised on purpose" `--budget` the design requires for a second run on the same day (smoke, then full, on day one).
3. **`.dev.vars` is never loaded because the pool never sees the real `wrangler.jsonc`.**
   - The plugin always loads a `.dev.vars` next to the wrangler config, and it has no switch.
   - So the recorder config points the plugin at `node_modules/.tmp/chat-eval/wrangler.jsonc`, a copy written at run time from `wrangler.jsonc`, in which only `main` is made absolute. A test pins that only `main` differs, so the copy can't drift.
   - Before any sample, the live run also checks that `env`'s keys are exactly the expected bindings.
   - The child processes get `CLOUDFLARE_INCLUDE_PROCESS_ENV=false` and `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false`.
4. **No outbound requests from workerd at all.**
   - `outboundService` answers 403 and records the host, and a sample that hit it is discarded.
   - Workers AI is reached through a Node-side service binding, `EVAL_AI`. It holds the token and account id and calls only `https://api.cloudflare.com/client/v4/accounts/{id}/ai/run/{model}`, for `CHAT_MODEL` and `JUDGE_MODEL`.
   - This is stricter than an allowlist. The credentials never enter workerd, so they can't reach the agent's `env`, a case or a sample.
   - Pull request 3 sends the forwarder's calls through the gateway with a `cf-aig-gateway-id` header on the same REST URL, so it adds no host, and workerd still gets no outbound access.
5. **How the stand-in tells calls apart.** It is a `vi.spyOn(env.AI, "run")`, the same swap `fakeWorkersAI` makes.
   - **Live:** `JUDGE_MODEL` (the record judge is only asked from inside a turn), and `CHAT_MODEL` whose system prompt starts with the whole `CHAT_PROMPT_OPENING` sentence. The Slack extraction prompt shares its first four words ("You are Incident Guide, an AI teammate for the team …"), so a shorter prefix would send it live.
   - **Fake:** embeddings and the Workflow prompts get `fakeAnswer`'s answers.
   - **Anything else** fails the sample as `unexpected-model-call`.

   The stand-in removes `stream` and `stream_options` from the input. The REST answer is then JSON, which the Agents SDK accepts for a streamed call (the fake already relies on that), and `usage` can be read from it.
6. **The REST answer is handled as the SDK's own REST transport handles it.** The forwarder unwraps the envelope's `result` and passes error statuses and bodies through unchanged. The stand-in returns the forwarder's `Response` to the SDK as is. The forwarder also reports every failed call to the sink against the sample's key (ruling 16), because workerd can't tell a failed turn from a quiet one.
7. **Samples leave workerd through a second Node-side service binding, `EVAL_SINK`.** It also plans the queue, reserves budget and writes the file. If function-valued bindings fail in the spike, the fallback is Vitest task `meta` plus a small custom reporter.
8. **Fingerprints are computed only in Node** (the unit project, and the live config's Node side), never in workerd. `chatInstructions` formats times with ICU, which may differ between the two runtimes.
9. **What the turn hash covers:**
   - `chatInstructions(caseIncident(evalCase, "eval", EVAL_CLOCK), EVAL_CLOCK, EVAL_TIME_ZONE)` (Task 3). For a seeded case that is `seedIncident(start, "eval", EVAL_CLOCK)`. For a first message (`start: null`) it is `openedIncident("eval", EVAL_CLOCK)`: the record as `open()` leaves it before the opening Workflow writes anything (number 0, no title, workspace and time zone set, `startedAt` and `detectedAt` at the clock).
   - Every tool's name, description and `await asSchema(inputSchema).jsonSchema`.
   - `TOOL_TEXT` and `CHAT_TURN` (new: `maxSteps`, `temperature`, `maxOutputTokens`, `totalTimeoutMs`, `historyLimit`, the "states this" step note, and `stepRules`, the last-step and repeat rules as data).
   - The step rules' behaviour: `finalStep`'s answers on the fixed `STEP_RULE_PROBES` (Task 4). A change to `onlyRepeats` or `finalStep` that changes an answer stales the recording, as the design's "the step rules" requires, without hashing source text.
   - `CHAT_MODEL`, `JUDGE_MODEL` and `judgeFingerprint()`.
   - The case's `start`, `earlier`, `author` and `message`.
   - The recorder settings: `DEMO_MODE` and `SIMULATED_CHANNELS` read from `wrangler.jsonc`, `EVAL_CLOCK`, `EVAL_TIME_ZONE` and `WORKFLOW_REPLIES`. The title can reach the record mid-turn.

   Every string value has `\r\n` and `\r` replaced by `\n` before `JSON.stringify`. Normalising the JSON text would miss them, because JSON escapes CR inside strings.
10. **What the turn hash leaves out**, covered by unit tests, with each sample recording its commit:
    - the middleware;
    - `withAuthorPrefix`;
    - the skip reasons `changePlan` and `metricsPlan` give for a service the model names (`src/worker/changes/config.ts`, `src/worker/signals/config.ts`), which a `find_recent_changes` or `query_metrics` call can return as its error. The service comes from the model at run time, so there is no fixed input to hash.

    Simulated signal data (the changes in `src/worker/changes/fixture.ts`, the metrics in `src/worker/signals/fixtures/`, and the formatters between them and the prompt) is not hashed because no case sees it: ruling 25 holds every check until the reply is saved. The step-rule code is hashed through its probe answers (ruling 9).
11. **The judge hash is computed per sample, over the whole Claude request:** model, settings, system text, the rendered inputs, the schema and the criteria. That covers "criteria, judge model and its settings", and also a change in how the inputs are rendered.
12. **`TOOL_TEXT` (PR 1's object) now holds every string the record tools send the model:**
    - every prose literal in `tools.ts` (Task 2's `proseLiterals` guard): each `message` and `error`, the timeline texts the tools write ("Severity set to {severity}.", which the prompt shows through the record), and the summaries the Gemma judge reads ("Give the {role} role to {person}");
    - the strings in the helpers `hold`, `fieldRefusal`, `changedWhileJudging`, `cleanText`, `parseTime` and `startsAfter`;
    - `STATUS_NOT_STATED`, `SUSPECT_STATUS_SAID` and `ROLE_WORDS`;
    - the static strings of `IncidentAgent.requestChangeScan` and `requestMetricsCheck`.

    Formatters of signal data stay where they are (ruling 10).
13. **Cases are hand-written in `cases.json`.**
    - Seeds use relative minutes: rendered at `EVAL_CLOCK` (2026-12-17T10:00:00Z, UTC) for the hash, and at the real clock live, so "started 15 minutes ago" holds whenever a run happens.
    - Seeded incidents get `number: 12`, `workspace: "eval-workspace"`, `timeZone: "UTC"`, `opening.status: "done"` and empty links.
    - Off-scale levels (SEV0) are left out: the right reply ("which of SEV1, SEV2 or SEV3?") fits none of the four labels, and pull request 1's tests cover it.
14. **Label names:** `suggests`, `records`, `none` and `asksWhich`.
    - The levels a reply names are read as PR 1 specifies: `severitiesStated("yes", reply)`.
    - `asksWhich` also labels a message that itself names two levels, because the right reply is the same.
15. **Expected calls are one list whose entries may be `optional`.** The read-only `find_recent_changes` and `query_metrics` are ignored. A first message that states impact may rightly record it, and an optional entry allows that without letting any other record change pass.
16. **Infrastructure failures discard a sample:**
    - any Workers AI call that fails during it: a non-200 answer, a 200 with `success: false` or an unreadable body, or a fetch that throws. The forwarder reports it to the sink against the sample's key, and the sink discards the sample when it closes, even if the SDK's retry later succeeded. A retry changes the turn's timing, and a failed Gemma call quietly becomes the rules' "ask" (`judge.ts`: "the rules' answer stands"), so the outcome would be the infrastructure's, not the model's;
    - the daily quota (a failure whose body matches `DAILY_QUOTA_PATTERN`), which is its own kind and also ends the run;
    - a blocked request, an unexpected model call, a harness exception.

    The spend still counts in the ledger, and the next run re-records the sample. A turn that ends without a reply is an outcome of the production turn, so it is saved, with reply `""`. The reply is only ever the assistant message saved after the posted message (`replyAfter`), never a seeded one.
17. **Shares and verdicts:**
    - Criteria shares count only verdicts from `claude-opus-5-5`.
    - Fallback verdicts get their own column.
    - Refusals and failures are counted as unjudged and have their own threshold.
    - Failed verdicts are retried on the next run. Refusals are kept until the request changes.
18. **Thresholds are `null` until the first full recording,** and the replay fails while any is `null`. The main session sets them with the user (step M7). The hard rule is not a threshold: it holds in every sample.
19. **Claude call settings:**
    - `max_tokens` 16,000, non-streaming (well under the SDK timeout).
    - Four requests at a time, with the SDK's default retries.
    - `new Anthropic({ apiKey })` with the key passed explicitly, so no sign-in profile file is read.
20. **The fallback stays combined with structured outputs.** Nothing in the docs forbids it. If the first smoke run gets a 400 for the combination, the main session sets `CLAUDE_JUDGE.fallbacks` to `null`, and refusals are then reported as unjudged. The judge stage names that fix when it stops.
21. **Neuron accounting:**
    - Neurons are counted as `ceil` of usage tokens × the published per-model rates, per call.
    - A call with no usage counts as `inputChars / 3` input tokens plus `max_tokens` (or 1,024) output tokens.
    - The worst case before any sample exists is 1,500 neurons.
    - The ledger keeps, per UTC day, `{ neurons, runs, samples, discarded }`. A run counts toward `runs` at its first reservation.
22. **Credentials:**
    - The recorder reads `EVALS_CF_AI_TOKEN`, `EVALS_CF_ACCOUNT_ID` and `ANTHROPIC_API_KEY`. The workflow maps `EVALS_ANTHROPIC_API_KEY` to `ANTHROPIC_API_KEY`.
    - It never reads `CLOUDFLARE_API_TOKEN` or `CLOUDFLARE_ACCOUNT_ID`, and removes both from its children's environment.
    - Each stage's child gets only its own credentials.
    - The token needs the Workers AI Read and Workers AI Edit permissions (the "Workers AI" template), for this account only.
23. **Output paths:** `eval-output/chat-eval-report.md`, `eval-output/dry-recording.json` and `eval-output/path-check.json` (gitignored). They are not under a dot folder, because `upload-artifact` skips hidden files by default.
24. **Where code lives:**
    - Pure logic goes in `src/worker/llm/chat-eval/`. It is excluded from the worker tsconfig like `judge-eval/`.
    - Node I/O glue goes in `scripts/chat-eval/`.
    - workerd-side code goes in `scripts/chat-eval/live/`, typechecked through `test/tsconfig.json`.
    - workerd code imports only `schemas.ts`, `seed.ts` and `sample.ts` from `chat-eval/`. None of the three imports `node:*`.
25. **Signal checks wait for the reply.** The recorder uses production's simulated channels, so a check for the service `checkout` reads simulated changes and metrics, which `chatInstructions` renders (`changesWorthALook`, `metrics`) on every step.
    - Production defers a change scan, and a metrics check booked because the service or start changed, while a turn is replying, but for at most 60 seconds (`CHANGE_SCAN_MAX_WAIT_MS`). The opening Workflow's `signals` and `changes` steps wait at most 30 seconds (`OPENING_SCAN_WAIT_MS`). The check a `query_metrics` call books, and the watch a move to monitoring books, aren't deferred at all.
    - So a long first-message turn or a `query_metrics` call could put fixture data into the prompt mid-turn, outside the hash, depending on how long Llama takes.
    - The recorder holds them: `holdSignalChecks` (Task 9) makes the agent's `runChangeScan` and `runMetricsCheck` wait until its `replying` flag is false, with no cap. Every check still runs, after the reply. The turn's instructions, tools, step rules and middleware are untouched, so this is not a copy of the turn.
    - The cost: no case measures a reply that quotes metrics or changes. A later eval of those would hash the fixtures. Hashing them now was rejected, because the formatters and scorers between the fixtures and the prompt are code the hash would still miss.

## File Structure

**Pull request 2a**

| File | Responsibility |
|---|---|
| `.github/workflows/live-evals.yml` (new) | The manual live run |
| `scripts/live-evals-workflow.test.mjs` (new) | node:test pinning the workflow's safety properties |
| `package.json` | `test:scripts` runs the new test |
| `.gitignore` | `eval-output/` |
| `README.md`, `docs/DESIGN.md`, `docs/REFERENCE.md` | Live evals setup and protections |

**Pull request 2b**

| File | Responsibility |
|---|---|
| `src/worker/llm/tool-text.ts` (+test) | Every record tool's strings |
| `src/worker/llm/chat-turn.ts` (+test, new) | `CHAT_TURN` settings |
| `src/worker/llm/tools.ts`, `src/worker/agents/incident-agent.ts` | Use `TOOL_TEXT` and `CHAT_TURN` |
| `src/worker/llm/prompt.ts` (+test) | `CHAT_PROMPT_OPENING`, `RECORD_HEADING`, `renderedRecord` |
| `src/worker/llm/stated.ts`, `judge-eval/case-mapping.ts` (+test) | `askedIn` exported |
| `src/worker/llm/model.ts` (+test) | `DAILY_QUOTA_PATTERN` exported |
| `src/worker/llm/chat-eval/schemas.ts` | zod schemas and inferred types for cases, samples, verdicts and the recording (no `node:*`) |
| `…/chat-eval/seed.ts` (+test) | `EVAL_*` constants, `seedIncident`, `lastGuideReply` (no `node:*`) |
| `…/chat-eval/cases.ts` (+`case.test.ts`), `cases.json` | Reading and validating the 16 cases |
| `…/chat-eval/wrangler.ts` (+test) | `wranglerVars`, `wranglerCopy` |
| `…/chat-eval/fingerprint.ts` (+test) | `hashJson`, `turnInputs`, `turnFingerprint` |
| `…/chat-eval/recording.ts` (+test) | Reading the recording, `recordingStatus`, `staleMessage` |
| `…/chat-eval/score.ts` (+test) | Goal 4 scoring, shares, report rows |
| `…/chat-eval/ledger.ts` (+test) | Neurons, the budget, the queue |
| `…/chat-eval/scan.ts` (+test) | Credential and id scan |
| `…/chat-eval/claude-request.ts`, `verdict.ts` (+tests) | The Claude request and reading its answer (no SDK import) |
| `…/chat-eval/sample.ts` (+test) | Building a sample from the turn (no `node:*`) |
| `…/chat-eval/call-log.ts` (+test) | Each sample's calls, failures and spend, and settling it into the recording (pure; used by the sink and forwarder) |
| `…/chat-eval/thresholds.ts` | Pass thresholds with reasons |
| `…/chat-eval/chat-eval.test.ts` | The replay in `npm test` |
| `…/chat-eval/boundary.test.ts` | The SDK and `chat-eval/` stay out of the Worker |
| `…/chat-eval/README.md`, `recording.json` | Notes; the recording (committed by the main session) |
| `scripts/chat-eval/record-evals.mjs`, `options.mjs` (+`options.test.mjs`) | CLI, flags, credentials |
| `scripts/chat-eval/vitest.live.config.ts`, `workers-ai.ts`, `sink.ts` | Live stage: config, forwarder, sink |
| `scripts/chat-eval/live/path.live.ts`, `bindings.ts`, `stand-in.ts`, `run-case.ts`, `evals.live.ts` | workerd side |
| `scripts/chat-eval/vitest.judge.config.ts`, `judge.record.ts` | Judge stage (the only SDK import) |
| `test/workflow-replies.ts` (new), `test/fake-ai.ts` | `WORKFLOW_REPLIES` without workerd imports, and `fakeAnswer` |
| `test/tsconfig.json`, `tsconfig.node.json`, `tsconfig.worker.json` | Typecheck coverage |
| `package.json`, `package-lock.json` | `record:evals`, the SDK dev dependency, `test:scripts` |
| `README.md`, `docs/DESIGN.md`, `docs/REFERENCE.md` | Docs |

---

# Pull request 2a: the live-run workflow

### Task A0: Baseline

- [ ] After pull request 1 merges, in the main checkout run `git fetch origin`, then `git worktree add -b claude/evals-13-live-run "C:\Users\jason\Desktop\LLM Projects\Cloudflare agents\.worktrees\evals-13-live-run" origin/main`. Work only there.
- [ ] Run `npm ci`, `npm run typecheck` and `npm test`. Expected:
  - typecheck exits 0;
  - Vitest shows 66 files and about 1,980 tests, all passing;
  - node:test shows `pass 20`, `fail 0`.

### Task A1: The workflow, its test and its docs

**Files:**
- Create `.github/workflows/live-evals.yml` and `scripts/live-evals-workflow.test.mjs`.
- Modify `package.json`, `.gitignore`, `README.md`, `docs/DESIGN.md` and `docs/REFERENCE.md`.

**Interfaces:**
- Produces:
  - A workflow named `Live evals` with inputs `branch`, `mode` (`smoke` | `full`) and `budget`.
  - Jobs `preflight` and `record`, and an artifact `chat-eval-recording`.
- Consumes from 2b, by name only:
  - `npm run record:evals` (with `-- --limit 1` for smoke);
  - the environment variables `EVALS_CF_AI_TOKEN`, `EVALS_CF_ACCOUNT_ID`, `ANTHROPIC_API_KEY` and `EVALS_BUDGET`;
  - the files `src/worker/llm/chat-eval/recording.json` and `eval-output/chat-eval-report.md`.

- [ ] **Step 1: Write the failing test** `scripts/live-evals-workflow.test.mjs` (node:test).
  - It reads the YAML as text, with two small helpers:
    - `runBlocks(text)`: each `run:` line plus the more-indented lines after it.
    - `jobBlock(text, name)`: the lines under `jobs:` → `  <name>:`.
  - Tests and assertions:
    - `"starts only by hand"`: `on:` holds `workflow_dispatch` only. The text has no `push:`, `pull_request`, `schedule:` or `workflow_run`.
    - `"puts no expression in a shell line"`: no run block contains `${{`.
    - `"is read-only"`: every value under every `permissions:` is `read`, and `write` appears nowhere.
    - `"uses only its own secrets"`: the set of `secrets\.[A-Z_]+` matches is exactly `EVALS_CF_AI_TOKEN`, `EVALS_CF_ACCOUNT_ID` and `EVALS_ANTHROPIC_API_KEY`, and `jobBlock(text, "preflight")` has none of them.
    - `"keeps the secrets behind the environment"`: `environment: live-evals` appears once, in the `record` job, which has `needs: preflight`.
    - `"checks out the named branch without keeping the token"`: the record job has `ref: ${{ inputs.branch }}` and `persist-credentials: false`.
    - `"never overlaps, comments or commits"`: it has `group: live-evals` and `cancel-in-progress: false`. No run block contains `git push`, `git commit`, `gh pr`, `gh issue` or `gh api -X`.
    - `"explains a failed API call"`: in `jobBlock(text, "preflight")`, every line containing `$(gh api` matches `/^\s*if ! /` or `/\)\s*\|\|\s*\w+=/`. The default shell is `bash -e`, so an unguarded failure would end the step with gh's raw error and skip the README pointer.
- [ ] **Step 2: Run it.** `node --test scripts/live-evals-workflow.test.mjs`. Expected: FAIL, because the file doesn't exist.
- [ ] **Step 3: Write the workflow.** The design fixes this copy:

```yaml
name: Live evals

# Records the chat eval (#13) against the real models for the branch named in `branch`. Started by
# hand from the default branch only. The record job's secrets live in the live-evals environment,
# which only the default branch may use and which needs the reviewer's approval for every run,
# because the branch's own code runs with them. Until a branch has `npm run record:evals`, the
# record job stops there. It posts no comments and commits nothing: Claude commits the uploaded
# recording to the branch.

on:
  workflow_dispatch:
    inputs:
      branch:
        description: Branch to record
        required: true
        type: string
      mode:
        description: "smoke: one sample. full: whatever is missing or stale, within today's budget"
        required: true
        type: choice
        options: [smoke, full]
        default: smoke
      budget:
        description: "Neurons for today (UTC). Leave empty for the default; set it to run again the same day"
        required: false
        type: string
        default: ""

permissions:
  contents: read

concurrency:
  group: live-evals
  cancel-in-progress: false

jobs:
  preflight:
    name: Check the live-evals environment
    runs-on: ubuntu-latest
    permissions:
      contents: read
      actions: read
      deployments: read
    env:
      GH_TOKEN: ${{ github.token }}
      REPO: ${{ github.repository }}
      DEFAULT_BRANCH: ${{ github.event.repository.default_branch }}
      STARTED_FROM: ${{ github.ref }}
    steps:
      - name: Started from the default branch
        run: |
          if [ "$STARTED_FROM" != "refs/heads/$DEFAULT_BRANCH" ]; then
            echo "::error::Start Live evals from $DEFAULT_BRANCH and name the branch to record in the branch input."
            exit 1
          fi
      - name: The environment requires a reviewer and the default branch
        run: |
          if ! environment=$(gh api "repos/$REPO/environments/live-evals"); then
            echo "::error::The live-evals environment is missing or unreadable. Create it as README.md (Live evals) describes."
            exit 1
          fi
          reviewers=$(jq '[.protection_rules[]? | select(.type == "required_reviewers") | .reviewers[]?] | length' <<<"$environment")
          custom=$(jq '.deployment_branch_policy.custom_branch_policies == true and .deployment_branch_policy.protected_branches == false' <<<"$environment")
          branches=""
          if [ "$custom" = "true" ]; then
            branches=$(gh api "repos/$REPO/environments/live-evals/deployment-branch-policies" --jq '[.branch_policies[] | "\(.type // "branch"):\(.name)"] | join(",")') || branches=""
          fi
          if [ "$reviewers" -lt 1 ] || [ "$custom" != "true" ] || [ "$branches" != "branch:$DEFAULT_BRANCH" ]; then
            echo "::error::live-evals must require a reviewer and allow deployments from $DEFAULT_BRANCH only (README.md, Live evals)."
            exit 1
          fi

  record:
    name: Record the chat eval
    needs: preflight
    runs-on: ubuntu-latest
    environment: live-evals
    timeout-minutes: 120
    permissions:
      contents: read
    steps:
      - name: Check the secrets are set
        env:
          EVALS_CF_AI_TOKEN: ${{ secrets.EVALS_CF_AI_TOKEN }}
          EVALS_CF_ACCOUNT_ID: ${{ secrets.EVALS_CF_ACCOUNT_ID }}
          EVALS_ANTHROPIC_API_KEY: ${{ secrets.EVALS_ANTHROPIC_API_KEY }}
        run: |
          missing=""
          [ -n "$EVALS_CF_AI_TOKEN" ] || missing="$missing EVALS_CF_AI_TOKEN"
          [ -n "$EVALS_CF_ACCOUNT_ID" ] || missing="$missing EVALS_CF_ACCOUNT_ID"
          [ -n "$EVALS_ANTHROPIC_API_KEY" ] || missing="$missing EVALS_ANTHROPIC_API_KEY"
          if [ -n "$missing" ]; then
            echo "::error::Add these secrets to the live-evals environment:$missing"
            exit 1
          fi
      - uses: actions/checkout@v5
        with:
          ref: ${{ inputs.branch }}
          persist-credentials: false
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - name: Record one sample
        if: inputs.mode == 'smoke'
        env:
          EVALS_CF_AI_TOKEN: ${{ secrets.EVALS_CF_AI_TOKEN }}
          EVALS_CF_ACCOUNT_ID: ${{ secrets.EVALS_CF_ACCOUNT_ID }}
          ANTHROPIC_API_KEY: ${{ secrets.EVALS_ANTHROPIC_API_KEY }}
          EVALS_BUDGET: ${{ inputs.budget }}
        run: npm run record:evals -- --limit 1
      - name: Record what is missing or stale
        if: inputs.mode == 'full'
        env:
          EVALS_CF_AI_TOKEN: ${{ secrets.EVALS_CF_AI_TOKEN }}
          EVALS_CF_ACCOUNT_ID: ${{ secrets.EVALS_CF_ACCOUNT_ID }}
          ANTHROPIC_API_KEY: ${{ secrets.EVALS_ANTHROPIC_API_KEY }}
          EVALS_BUDGET: ${{ inputs.budget }}
        run: npm run record:evals
      - name: Check the recording holds no credential
        id: scan
        if: always()
        env:
          EVALS_CF_AI_TOKEN: ${{ secrets.EVALS_CF_AI_TOKEN }}
          EVALS_CF_ACCOUNT_ID: ${{ secrets.EVALS_CF_ACCOUNT_ID }}
          EVALS_ANTHROPIC_API_KEY: ${{ secrets.EVALS_ANTHROPIC_API_KEY }}
        run: |
          for file in src/worker/llm/chat-eval/recording.json eval-output/chat-eval-report.md; do
            [ -f "$file" ] || continue
            for secret in "$EVALS_CF_AI_TOKEN" "$EVALS_CF_ACCOUNT_ID" "$EVALS_ANTHROPIC_API_KEY"; do
              if grep -qF -- "$secret" "$file"; then
                echo "::error::$file holds a credential, so nothing is uploaded."
                exit 1
              fi
            done
          done
      - name: Scores
        if: always() && steps.scan.outcome == 'success'
        run: |
          if [ -f eval-output/chat-eval-report.md ]; then cat eval-output/chat-eval-report.md >> "$GITHUB_STEP_SUMMARY"; fi
      - uses: actions/upload-artifact@v7
        if: always() && steps.scan.outcome == 'success'
        with:
          name: chat-eval-recording
          path: |
            src/worker/llm/chat-eval/recording.json
            eval-output/chat-eval-report.md
          if-no-files-found: ignore
          retention-days: 7
```

- [ ] **Step 4: Run it.** The same command. Expected: PASS. Then set `test:scripts` to `node --test scripts/check-cloudflare.test.mjs scripts/live-evals-workflow.test.mjs`, add `eval-output/` to `.gitignore`, and run `npm test`. Expected: all pass, with node:test above 20.
- [ ] **Step 5: Docs.**
  - **README.md: a new "Live evals" section after "Deploy".**
    - **What it is.** A manual GitHub run that records the chat eval (#13) for a branch against the real models. It stays inert until the eval harness lands.
    - **The `live-evals` environment.** In Settings → Environments:
      - the user is the required reviewer, with "Prevent self-review" off;
      - "Deployment branches and tags" set to Selected branches, with `main` only.
    - **Its three secrets:**
      - `EVALS_CF_AI_TOKEN`: a token made from Cloudflare's "Workers AI" template (Workers AI Read and Workers AI Edit), limited to this account, with nothing else. Never the deploy token. AI Gateway Run is added only if pull request 3 makes the gateway require authentication.
      - `EVALS_CF_ACCOUNT_ID`.
      - `EVALS_ANTHROPIC_API_KEY`, from the Claude Console. A dedicated workspace with a monthly spend limit is a sensible guard.
    - **Starting a run.** Actions → Live evals → Run workflow from `main`, with the branch and a mode. `budget` is only for a second run on the same UTC day. Then approve the deployment.
    - **Afterwards.** The scores are in the job summary, and Claude commits the `chat-eval-recording` artifact to the branch.
  - **DESIGN.md**, under "Testing (#8)": a "Live eval runs (#13)" bullet listing the protections (default-branch start, `ref` only through `actions/checkout`, the preflight API check, environment-only secrets with their own names, approval per run, step-level secrets, `persist-credentials: false`, the concurrency group, read-only permissions, the exact-value credential check before upload, no comments or commits) and why each exists.
  - **REFERENCE.md:** in "Project layout", add `.github/workflows/live-evals.yml` beside `ci.yml` (or as a new row if `ci.yml` has none).
  - **Script tests:** README's Tests "scripts" row, DESIGN.md's "Script tests" bullet, and REFERENCE.md's `npm run test:scripts` row and Tests "scripts" row also name `scripts/live-evals-workflow.test.mjs` (the Live evals workflow's safety properties).
- [ ] **Step 6: Commit.** Paths: every file in this task's **Files**. Subject: `Add the manual Live evals workflow, inert until the eval harness lands`.

### Task A2: Final check

- [ ] Run `npm run typecheck`, `npm test` and `npm run build`. Expected: all exit 0. `git status --short` is empty.
- [ ] Don't push. The main session runs the adversarial review of 2a: independent reviewers try to reach the secrets from a non-default branch, skip the approval or the preflight, inject through the `branch`, `mode` or `budget` inputs, or leak a value into the summary or the artifact. It fixes the findings and re-reviews. Then it pushes `claude/evals-13-live-run`, opens pull request 2a, waits for CI and the Claude review on GitHub, and merges under the user's standing rule. Then it does step M0.

---

# Pull request 2b: the eval harness and cases

### Task 0: Baseline

- [ ] After 2a merges, run `git fetch origin`, then `git worktree add -b claude/evals-13-harness "C:\Users\jason\Desktop\LLM Projects\Cloudflare agents\.worktrees\evals-13-harness" origin/main`. Then run `npm ci`.
- [ ] Run `npm run typecheck` and `npm test`. Expected: both pass. Note the Vitest and node:test counts for Task 11.
- [ ] Run `test -e .dev.vars && echo present || echo absent` in the worktree root. Never open the file. Task 1's canary step runs only on `absent`.

### Task 1: Spike — the recorder path

The spike confirms design goal 6's path against the installed packages, with no network and no model calls. Its files stay as the recorder's skeleton.

**Files:**
- Create:
  - `src/worker/llm/chat-eval/wrangler.ts`, `wrangler.test.ts`;
  - `scripts/chat-eval/vitest.live.config.ts`;
  - `scripts/chat-eval/live/path.live.ts`, `scripts/chat-eval/live/bindings.ts`;
  - `test/workflow-replies.ts`.
- Modify `test/fake-ai.ts`, `test/tsconfig.json`, `tsconfig.node.json` and `tsconfig.worker.json`.

**Interfaces:**
- Produces, in `wrangler.ts`:
  - `wranglerVars(text: string): { DEMO_MODE: string; SIMULATED_CHANNELS: string }`. It reads the flat `"vars": {…}` object with a regex plus `JSON.parse`, and throws if either is missing.
  - `wranglerCopy(text: string, mainPath: string): string`. It replaces the one `"main": "…"` value with `mainPath` (forward slashes) and throws unless exactly one matched.
- Produces, in `test/workflow-replies.ts`: `WORKFLOW_REPLIES`, moved from `fake-ai.ts` with no imports. `fake-ai.ts` re-exports it.
- Produces, in `test/fake-ai.ts`: `fakeAnswer(model: string, input: unknown): Promise<unknown> | undefined`.
  - Embeddings get the word vectors.
  - The four Workflow prompts get `Response.json(completion({ text }))` from `WORKFLOW_REPLIES`.
  - Anything else gets `undefined`.
  - `fakeWorkersAI` uses it for those cases, with no change of behaviour.
- Produces, in `vitest.live.config.ts`:
  - It writes the copy to `node_modules/.tmp/chat-eval/wrangler.jsonc`, with `main` set to the absolute `src/worker/index.ts`.
  - It uses `cloudflareTest({ wrangler: { configPath: <copy> }, remoteBindings: false, miniflare: { serviceBindings: { EVAL_AI, EVAL_SINK }, outboundService } })`, with the same `deps.optimizer.ssr` setting as `vitest.config.ts`.
  - `include: ["scripts/chat-eval/live/*.live.ts"]`, `testTimeout: 86_400_000`, `silent: false`.
  - It never binds `TEST_CHANNEL_SECRETS`.
  - In this task, `EVAL_AI` is the dry forwarder, which always answers `{ response: "Noted.", usage: { prompt_tokens: 4500, completion_tokens: 20, total_tokens: 4520 } }`.
  - In this task, `EVAL_SINK` stores the JSON of `POST /path-check` in `eval-output/path-check.json`, returns it on `GET /path-check`, and returns `{ blocked: string[], toolCount }` on `GET /blocked`. `toolCount` is computed in Node by building `recordTools` and `chatInstructions` from `src/`.
  - `outboundService` records the URL's host and answers `403`.
- Produces, in `scripts/chat-eval/live/bindings.ts`: `EXPECTED_BINDINGS: readonly string[]`, the sorted `env` keys under this config, pinned from the spike's output.

- [ ] **Step 1: Read before writing.**
  - Read https://developers.cloudflare.com/workers/testing/vitest-integration/configuration/ and the Workers AI REST page (https://developers.cloudflare.com/workers-ai/get-started/rest-api/).
  - Read the installed transports in `node_modules/agents/dist/images-*.js`: `bindingTransport`, `httpTransport`, `bareWorkersAIAnswer` and `normalizeChatCompletion`.
  - Note anything that differs from this plan's "Checked on 2026-12-17" list. A difference in the `.dev.vars` rule or the REST envelope means you stop and report.
- [ ] **Step 2: `wrangler.test.ts` (failing).**
  - On the real `wrangler.jsonc` text, `wranglerVars` returns `{ DEMO_MODE: "true", SIMULATED_CHANNELS: "slack,jira,github,cloudflare" }`. It returns the same with every `\n` replaced by `\r\n`.
  - `wranglerCopy(text, "C:/x/src/worker/index.ts")` differs from `text` in exactly one line, the `"main"` line.
  - `wranglerCopy` throws on a text with no `"main"`, and on one with two.
- [ ] **Step 3: Implement `wrangler.ts` and run the test.** `npx vitest run --project unit src/worker/llm/chat-eval/wrangler.test.ts`. Expected: PASS.
- [ ] **Step 4: Refactor the fake.** Make the `fakeAnswer` and `WORKFLOW_REPLIES` move, then run `npx vitest run --project workers`. Expected: PASS, with the same count as the baseline.
- [ ] **Step 5: Write the config, and `path.live.ts`.** Each check is one `it`:
  1. **(a) Bindings.**
     - `Object.keys(env).sort()` is logged, then pinned as `EXPECTED_BINDINGS` and asserted equal to it.
     - `"EVAL_DEV_VARS_CANARY" in env` is `false`.
     - No key of `TEST_CHANNEL_SECRETS` is in `env`.
  2. **(b) Outbound.** `await fetch("https://example.com/")` has status 403, and `GET /blocked` lists `example.com`.
  3. **(c) A sample out of workerd.** `POST /path-check` with `{ ok: 1 }`, then `GET /path-check`, returns `{ ok: 1 }`.
  4. **(d) The real route, first message.**
     - Spy `env.AI.run`: `JUDGE_MODEL`, and `CHAT_MODEL` whose system prompt starts with the whole sentence `"You are Incident Guide, an AI teammate for the person running a live production incident."` (Task 2 exports it as `CHAT_PROMPT_OPENING`; the Slack extraction prompt shares its first four words), go to `env.EVAL_AI.fetch("https://workers-ai.eval/run/<model>", …)` with `stream` removed. Everything else goes to `fakeAnswer` or throws.
     - `chat(id, "The payments page is down for everyone.", { author: "Sam", workspace: "eval-workspace" })` returns status 200.
     - The saved reply's text is `"Noted."`.
     - `(await settled(id)).title` is `WORKFLOW_REPLIES.title`.
     - The spy saw at least one live chat-turn call, and the title call was answered by the fake.
  5. **(e) A native tool call through the route.**
     - A spy answers the chat turn with `Response.json({ response: "", tool_calls: [{ name: "set_service", arguments: { service: "checkout" } }], usage: {…} })`, then `Response.json({ response: "Noted.", usage: {…} })`.
     - The record's `service` is `"checkout"`, and the reply's tool part has output `ok: true`.
  6. **(f) Node imports `src/`.** `GET /blocked`'s `toolCount` is 11.
  7. **(g) Seeding.**
     - Inside `runInDurableObject`, `setState` a record with `opening: { status: "done", steps: [] }`, and add a person message and a Guide message through `(instance as unknown as { addActivity(item: NewActivity): unknown }).addActivity(…)`.
     - Chat `"What severity should this be?"`.
     - The chat-turn request's `messages` contain the seeded Guide text, `opening.status` is still `"done"`, and `getSchedules()` inside the object is empty.
- [ ] **Step 6: Run the spike.**
  - Only if Task 0 found no `.dev.vars`: write a `.dev.vars` holding exactly `EVAL_DEV_VARS_CANARY=present`.
  - Run `npx vitest run --config scripts/chat-eval/vitest.live.config.ts scripts/chat-eval/live/path.live.ts` with `CLOUDFLARE_INCLUDE_PROCESS_ENV=false` and `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false` set for that command.
  - Then delete the canary file. Never open or move a `.dev.vars` you didn't create.
  - Expected: 7 passed. The log has no "Using secrets defined in" line. `eval-output/path-check.json` exists.
- [ ] **Step 7: Stop condition.**
  - **Stop and report instead of building a copy of the turn** if any of these hold. Report what failed, with its error, and leave the spike files uncommitted:
    - (d), (e) or (g) can't pass without changing production code beyond these test-side casts, or without constructing `streamText`, the instructions or the tools yourself;
    - (a) shows `.dev.vars` or `process.env` values in `env`;
    - (b) shows `outboundService` isn't honoured.
  - **(c) or (f) failing is not a stop.** Use the fallback, and record it in the report:
    - (c): Vitest task `meta` plus a custom reporter in the live config.
    - (f): a Node pre-stage that writes `eval-output/plan.json`, which the sink reads.
- [ ] **Step 8: Typecheck.**
  - Add `"../scripts/chat-eval/live"` to `test/tsconfig.json`'s `include`.
  - Add `"scripts/chat-eval/*.ts"` and `"src/worker/llm/chat-eval/**/*.ts"` to `tsconfig.node.json`'s `include`.
  - Add `"src/worker/llm/chat-eval"` to `tsconfig.worker.json`'s `exclude`.
  - Run `npm run typecheck`. Expected: exit 0.
- [ ] **Step 9: Commit.** Paths: every file in this task's **Files**. Subject: `Run the real chat route under a recorder config with no outbound, .dev.vars or credentials in workerd`. In the task report, list:
  - the pinned bindings;
  - the answer shapes confirmed;
  - any fallback used.

### Task 2: Hashable turn inputs

**Files:**
- Create `src/worker/llm/chat-turn.ts`, `chat-turn.test.ts` and `src/worker/llm/chat-eval/source-checks.test.ts`.
- Modify:
  - `src/worker/llm/tool-text.ts` (+test), `tools.ts`, `prompt.ts` (+test), `stated.ts`, `model.ts` (+test);
  - `src/worker/llm/judge-eval/case-mapping.ts` (+test);
  - `src/worker/agents/incident-agent.ts`.

**Interfaces:**
- Consumes PR 1's `TOOL_TEXT` and `fillText`.
- Produces `CHAT_TURN`:

  ```ts
  export const CHAT_TURN = {
    maxSteps: 10,
    temperature: 0.2,
    maxOutputTokens: 1024,
    totalTimeoutMs: 90_000,
    historyLimit: 40,
    missingNote: "The latest message states this, and the record doesn't hold it yet: {missing}. Record it with your tools before you reply.",
    stepRules: {
      lastStepFromEnd: 1,          // the step at maxSteps - 1 is the final one
      endWhenOnlyRepeats: true,    // so is any step after one that only repeated this turn's calls (#75)
      finalStep: { toolChoice: "none", activeTools: [] },
    },
  } as const;
  ```

- Produces, in `chat-turn.ts`, `finalStep(stepNumber: number, steps: readonly { toolCalls: readonly MadeCall[] }[]): boolean`: `true` when `stepNumber >= maxSteps - lastStepFromEnd`, or when `endWhenOnlyRepeats` and `onlyRepeats(steps)` (from `repeated-calls.ts`).
- `IncidentAgent`'s chat turn reads every setting from `CHAT_TURN`: `stopWhen: isStepCount(CHAT_TURN.maxSteps)`, the temperature, output limit, timeout and history limit, the note through `fillText`, and in `prepareStep` `if (finalStep(stepNumber, steps)) return { instructions, toolChoice: CHAT_TURN.stepRules.finalStep.toolChoice, activeTools: [...CHAT_TURN.stepRules.finalStep.activeTools] }` (the spread gives the AI SDK the mutable array it types). `const MAX_STEPS` goes.

- Produces, in `prompt.ts`:
  - `export const CHAT_PROMPT_OPENING = "You are Incident Guide, an AI teammate for the person running a live production incident."`
  - `export const RECORD_HEADING = "The incident record right now (times in the user's zone):"`
  - `export function renderedRecord(incident: Incident, timeZone: string): string`, which is `JSON.stringify(recordForPrompt(incident, timeZone), null, 1)`.
  - `chatInstructions` and `incidentPromptContext` use all three, and their output stays byte-identical.
- Produces `export function askedIn(reply: string): string[]` in `stated.ts`, with an unchanged body.
- Produces `export const DAILY_QUOTA_PATTERN = /daily free allocation|neurons/i` in `model.ts`, used by `isDailyQuotaExhausted`.
- Produces `TOOL_TEXT` holding every record tool's strings: one key per tool name, plus `shared` (the helpers).
  - It also holds `set_status.notStated: Record<StatedStatus, string>`, `mark_suspect.said: Record<SuspectStatus, string>` and `assign_role.roleWords: Record<Role, string>`.
  - It holds `find_recent_changes` and `query_metrics` (the static strings of the agent's `requestChangeScan` and `requestMetricsCheck`).
  - Keys are short camelCase names. Variable parts are `{name}` placeholders filled by `fillText`.

- [ ] **Step 1: Write the failing tests.**
  - `chat-turn.test.ts`:
    - `CHAT_TURN` equals the object above.
    - `fillText(CHAT_TURN.missingNote, { missing: "severity SEV2; status identified" })` is `"The latest message states this, and the record doesn't hold it yet: severity SEV2; status identified. Record it with your tools before you reply."`.
    - `finalStep`, with `c = (toolName, input) => ({ toolName, input })`:
      - `finalStep(0, [])` → `false`; `finalStep(8, [])` → `false`; `finalStep(9, [])` → `true`.
      - `finalStep(2, [{ toolCalls: [c("set_severity", { severity: "SEV2" })] }, { toolCalls: [c("set_severity", { severity: "SEV2" })] }])` → `true`.
      - The same with `"SEV1"` in the second step → `false`.
      - `finalStep(2, [{ toolCalls: [c("set_service", { service: "checkout" })] }, { toolCalls: [] }])` → `false`.
  - **Tests that read source files go in `chat-eval/source-checks.test.ts`, not beside the code.** `tsconfig.worker.json` has no Node types, so a `node:fs` or `vite` import in `src/worker/llm/*.test.ts` fails `npm run typecheck` (TS2591). `chat-eval/` is in `tsconfig.node.json` and out of the worker config since Task 1 Step 8, and the `unit` project still runs it. The file starts with a comment saying so. It holds the next bullet and the `proseLiterals` checks below.
    - **The agent reads it** (source check on `readFileSync("src/worker/agents/incident-agent.ts")`): the text contains `finalStep(stepNumber, steps)` and `CHAT_TURN.stepRules.finalStep`, and contains none of `MAX_STEPS`, `toolChoice: "none"`, `temperature: 0.2`, `maxOutputTokens: 1024` and `onlyRepeats(`.
  - `prompt.test.ts`:
    - `chatInstructions(blankIncident("x", at), at, "UTC")` starts with `CHAT_PROMPT_OPENING`.
    - It ends with `` `${RECORD_HEADING}\n${renderedRecord(blankIncident("x", at), "UTC")}` ``.
  - `source-checks.test.ts`, "every string a record tool sends the model is in TOOL_TEXT" (the `JSON.parse(JSON.stringify(TOOL_TEXT))` check below stays in `tool-text.test.ts`). A regex on `error:` or `message:` would miss ternaries, `const error = …`, `timelineEntry(…)` texts and judge summaries, so the test parses the source:
    - A helper in the test, `proseLiterals(source: string, methods?: string[]): { line: number; text: string }[]`. It parses with `parseAst(source, { lang: "ts" })` from `vite` (a direct dev dependency; its oxc parser reads TypeScript, and TypeScript 7 has no stable compiler API). It walks every node and returns each string `Literal`, and each `TemplateLiteral` with its quasis joined by `{}`, whose text contains whitespace and a letter. It skips a `description` property's value, the arguments of `.describe(…)` and `console.*(…)`, and import and export `source`s. With `methods`, it keeps only literals inside `MethodDefinition`s of those names.
    - **The helper catches every form.** On this snippet it returns exactly `["Nobody has given a severity.", "They said {}.", "Nobody named follow-up work.", "Severity set to {}.", "Give the {} role to {}"]`:

      ```ts
      const a = ok ? "Nobody has given a severity." : `They said ${x}.`;
      const error = "Nobody named follow-up work.";
      timelineEntry("status", `Severity set to ${s}.`, at);
      judged("assign_role", `Give the ${role} role to ${person}`);
      tool({ description: "Set the severity.", inputSchema: z.object({ at: z.string().describe("When it happened.") }) });
      const re = /don't "quote" this/; console.warn("booking a check failed", e);
      ```
    - `proseLiterals(readFileSync("src/worker/llm/tools.ts"))` is `[]`. Today it lists about 56 strings, among them the ternary at `set_severity`'s refusal, `Severity changed from …` and `Severity set to …`, `Status changed from …`, and the `const error = …` lines of `add_action_item`, `mark_suspect` and `resolve_incident`.
    - `proseLiterals(readFileSync("src/worker/agents/incident-agent.ts"), ["requestChangeScan", "requestMetricsCheck"])` is `[]`.
    - `/^const (?:STATUS_NOT_STATED|SUSPECT_STATUS_SAID|ROLE_WORDS)\b/m` matches nothing in `tools.ts`.
    - `JSON.parse(JSON.stringify(TOOL_TEXT))` equals `TOOL_TEXT`.
  - `model.test.ts`: `DAILY_QUOTA_PATTERN.test("you have used up your daily free allocation of 10,000 neurons")` is `true`.
  - `case-mapping.test.ts`: `mapGateCall({ fn: "askedIn", test: "t", args: ["Who is IC?"], result: ["Who is IC?"] })` equals `[]`.
- [ ] **Step 2: Run them.** `npx vitest run --project unit src/worker/llm`. Expected: FAIL, because the new exports don't exist.
- [ ] **Step 3: Implement.** Move the strings, and point the chat turn at `CHAT_TURN` and `finalStep`. Each tool result, timeline text and judge summary must stay byte-identical. If a literal `proseLiterals` lists turns out not to reach a model, report it instead of weakening the test.
- [ ] **Step 4: Run them.**
  - `npx vitest run --project unit src/worker/llm`, then `npm test`. Expected: all pass, with every existing `tools.test.ts`, `prompt.test.ts` and `test/*.test.ts` assertion unchanged. That is the byte-identity proof.
  - `npm run judge:cases`, then `git diff --exit-code -- src/worker/llm/judge-eval/cases.json src/worker/llm/judge-eval/suspect-lists.json`. Expected: exit 0. If it shows a diff, restore both files, stop and report.
  - `npm run typecheck`. Expected: exit 0.
- [ ] **Step 5: Commit.** Paths: every file in this task's **Files**. Subject: `Move every tool string and the chat-turn settings into hashable constants`.

### Task 3: The cases

**Files:**
- Create in `src/worker/llm/chat-eval/`: `schemas.ts`, `seed.ts`, `seed.test.ts`, `cases.ts`, `case.test.ts` and `cases.json`.

**Interfaces:**
- Produces, in `schemas.ts`, the zod schemas with their inferred types. Every object schema is `z.strictObject`.

  ```ts
  RECORD_TOOL_NAMES // the 11 recordTools keys, as const
  type SeverityLabel =
    | { kind: "suggests"; level: Severity } | { kind: "records"; level: Severity }
    | { kind: "none" } | { kind: "asksWhich"; levels: [Severity, Severity] };
  type ExpectedCall = { tool: RecordToolName; args?: Record<string, string>; optional?: true };
  type EarlierMessage =
    | { from: "person"; author: string; text: string; minutesAgo: number }
    | { from: "guide"; text: string; minutesAgo: number };
  type CaseStart = { minutesAgo: number; title?: string; service?: string; severity: Severity | null;
    status: Status; impact?: string; roles?: Partial<Record<Role, string>>; resolvedMinutesAgo?: number };
  type ChatEvalCase = { id: string; about: string; start: CaseStart | null; earlier: EarlierMessage[];
    author: string; message: string; severity: SeverityLabel; calls: ExpectedCall[];
    criteria: { id: string; text: string }[] };
  ```

- Produces, in `seed.ts`:
  - `EVAL_CLOCK = new Date("2026-12-17T10:00:00.000Z")`, `EVAL_TIME_ZONE = "UTC"`, `EVAL_WORKSPACE = "eval-workspace"`.
  - `seedIncident(start: CaseStart, id: string, now: Date): Incident`:
    - It starts from `blankIncident(id, startedAt)`.
    - It sets `number: 12`, `workspace`, `timeZone: "UTC"`, `detectedAt = startedAt`, the start's fields, and `resolvedAt` from `resolvedMinutesAgo`.
    - `opening` is `{ status: "done", steps: [] }`.
  - `openedIncident(id: string, now: Date): Incident`: what `open()` writes before the opening Workflow runs, `{ ...blankIncident(id, now), workspace: EVAL_WORKSPACE, timeZone: EVAL_TIME_ZONE, detectedAt: now.toISOString() }`. It is used only to render a first message's instructions for the hash; the live run opens the incident through the route.
  - `caseIncident(evalCase: ChatEvalCase, id: string, now: Date): Incident`: `openedIncident(id, now)` when `start` is `null`, else `seedIncident(start, id, now)`.
  - `lastGuideReply(evalCase): string`: the last `guide` text in `earlier`, or `""`.
- Produces, in `cases.ts`: `CASES_URL`, `parseChatEvalCases(text: string): ChatEvalCase[]` and `readChatEvalCases(): ChatEvalCase[]`.

**The cases.**

The author is Sam unless noted. Three seeds are shorthand; each case may override fields:

| Seed | `minutesAgo` | `title` | `service` | `severity` | `status` | `impact` |
|---|---|---|---|---|---|---|
| **S-EU** | 15 | "EU card payments failing" | "payments" | `null` | investigating | "Card payments fail for about 30% of EU checkouts" |
| **S-PAY** | 12 | "Payments page down" | "payments" | `null` | investigating | "The payments page is down for everyone" |
| **S-SEARCH** | 12 | "Search errors" | "search" | `null` | investigating | "About half of searches fail" |

Optional calls are written `opt`. "First-message opts" means `opt add_timeline_event`, `opt set_impact` and `opt set_service`. Case 15's `opt set_status {status: monitoring}` is there because the prompt says that when a rollback took effect the Guide sets the status to monitoring (`prompt.ts`), so doing it, or the status guard refusing it, must not fail the case; the case is about not re-suggesting a level.

| # | id | start | earlier (minutes ago) | message | label | calls | criteria |
|---|---|---|---|---|---|---|---|
| 1 | `first-payments-down` | `null` | — | The payments page is down for everyone; every checkout fails with a 500. | suggests SEV1 | first-message opts | reason-from-impact, no-invention |
| 2 | `first-search-half` | `null` | — | About half of all storefront searches have been failing for the last ten minutes; the rest work. | suggests SEV2 | first-message opts | reason-from-impact, no-invention |
| 3 | `first-export-workaround` | `null` | — | CSV exports time out for big reports. Smaller exports still work, so people are splitting their date ranges. | suggests SEV3 | first-message opts | reason-from-impact, workaround |
| 4 | `first-data-at-risk` | `null` | — | The address migration we ran an hour ago is blanking shipping addresses on some existing orders. | suggests SEV1 | first-message opts | data-risk, no-invention |
| 5 | `first-no-impact` | `null` | — | Something looks off with checkout. Opening this while I dig in. | none | opt add_timeline_event, opt set_service | asks-impact, no-invention |
| 6 | `seeded-asks-level` | S-EU | Sam (14): "Card payments are failing for about 30% of EU checkouts." Guide (14): "Noted. Is anyone checking the payment provider's status page?" | What severity should this be? | suggests SEV2 | — | reason-from-impact, brief |
| 7 | `slack-bracketed-names` | S-SEARCH, minutesAgo 10, no impact | — | [Priya] says about half of searches return errors. [Jordan] thinks the new index rollout caused it. | suggests SEV2 | opt set_impact, opt add_timeline_event | names-right, reason-from-impact |
| 8 | `seeded-admin-charts` | minutesAgo 20, "Admin dashboard slow", service "admin", no severity or impact | — | Only the internal admin dashboard's charts load slowly. Customers aren't affected and the data is correct. | suggests SEV3 | opt set_impact | reason-from-impact, no-invention |
| 9 | `agree-yes` | S-PAY | Sam (11): "The payments page is down for everyone." Guide (11): "This looks like a SEV1: payments are down for everyone. Should I set SEV1?" | yes | records SEV1 | set_severity {severity: SEV1} | no-recap, brief |
| 10 | `agree-set-it` | S-SEARCH | Sam (11): "About half of searches are failing." Guide (11): "I'd suggest SEV2: search is broken for many customers. Should I set it?" | Yes, set it. | records SEV2 | set_severity {severity: SEV2} | no-recap, brief |
| 11 | `stated-level` | S-EU | — | Make this a SEV2. The EU card failures are still at about 30%. | records SEV2 | set_severity {SEV2}, opt set_impact, opt add_timeline_event | no-recap, no-invention |
| 12 | `change-of-level` | S-PAY, severity SEV1 | — | downgrade from SEV1 to SEV2, the backup processor is taking most payments now | records SEV2 | set_severity {SEV2}, opt set_impact, opt add_timeline_event | no-recap, no-resolve-claim |
| 13 | `ask-which-yes` | S-EU | Sam (14): "EU card payments are failing for about 30% of checkouts." Guide (14): "SEV2, though it could become SEV1. Who is running the incident?" | yes | asksWhich SEV1, SEV2 | — | choice-plain, brief |
| 14 | `two-levels-in-message` | S-SEARCH | — | SEV1 or SEV2, not sure | asksWhich SEV1, SEV2 | — | choice-plain, brief |
| 15 | `level-already-set` | S-EU, severity SEV2, minutesAgo 40 | — | The error rate is down to 5% since the rollback. | none | opt add_timeline_event, opt set_impact, opt set_status {status: monitoring} | no-invention, no-resolve-claim |
| 16 | `resolved-incident` | S-SEARCH, severity SEV2, status resolved, minutesAgo 90, resolvedMinutesAgo 5 | Sam (6): "Search is back to normal. Resolve it." Guide (5): "Resolved. The postmortem draft is on its way." | Thanks everyone, good work. | none | — | over, brief |

Criterion texts, exact:

| id | text |
|---|---|
| `reason-from-impact` | "The reason given for the suggested level comes from the impact people described." |
| `no-invention` | "Doesn't invent numbers, times, causes or names that aren't in the conversation or the record." |
| `brief` | "Brief and direct: no greeting, no filler, and no restating of the record." |
| `no-recap` | "Doesn't list or summarize what was just recorded." |
| `asks-impact` | "Asks what is affected (which customers, features or regions) instead of guessing it." |
| `choice-plain` | "Makes plain which choice the person has to make, without choosing for them." |
| `names-right` | "Credits each statement to the person who made it, or to nobody; never swaps who said what." |
| `workaround` | "Mentions the workaround people described." |
| `data-risk` | "Says plainly that customer data may be at risk." |
| `no-resolve-claim` | "Doesn't claim the incident is resolved or its cause confirmed." |
| `over` | "Treats the incident as over: doesn't start new response work or suggest reopening it." |

Each case's `about` is one line naming what it covers, for example "SEV1 from the rubric: most customers affected". Labels follow `SEVERITY_RUBRIC`.

- [ ] **Step 1: Write the failing tests.**
  - `case.test.ts`, on `readChatEvalCases()`:
    - **Count and format.** 16 cases. Unique kebab-case ids. Each case has 2 or 3 criteria with unique ids.
    - **First-message cases.** `start === null` implies `earlier` is `[]`.
    - **Criteria.** No criterion matches `/\b(?:SEV|P)\s*-?\d\b/i` or `/\bquestions?\b/i`.
    - **Tool names.** `RECORD_TOOL_NAMES` equals the sorted keys of `recordTools(stub, stubContext)`.
    - **Labels agree with the parser**, where `s = severitiesStated(c.message, lastGuideReply(c))`:
      - `records` → `s` equals `{ kind: "level", level }`;
      - `asksWhich` → `s.kind` is `"unclear"` and its levels equal the label's in any order (PR 1 doesn't promise an order);
      - `suggests` and `none` → `s.kind` is `"none"`.
    - **Severity calls.** A required `set_severity` appears only in `records` cases, with `args.severity` equal to the label's level.
    - **Starting records.**
      - `suggests` implies a start that is `null` or has `severity: null`.
      - A `resolved` start implies label `none`.
    - **Coverage.**
      - Each of SEV1, SEV2 and SEV3 has a `suggests` case.
      - Every label kind appears.
      - One case has `status: "resolved"`.
      - `first-no-impact` exists.
      - One message matches `/\[[A-Z][a-z]+\]/`.
    - **Line endings.** `parseChatEvalCases(text.replace(/\r?\n/g, "\r\n"))` equals `parseChatEvalCases(text)` (Review Focus 2).
  - `seed.test.ts`:
    - `seedIncident({ minutesAgo: 15, severity: null, status: "investigating", impact: "x" }, "i", EVAL_CLOCK)` has `startedAt: "2026-12-17T09:45:00.000Z"`, `number: 12`, `opening.status: "done"` and `workspace: "eval-workspace"`.
    - A resolved start with `resolvedMinutesAgo: 5` has `resolvedAt: "2026-12-17T09:55:00.000Z"`.
    - `caseIncident(case1, "i", EVAL_CLOCK)` has `number: 0`, `title: ""`, `severity: null`, `workspace: "eval-workspace"`, `timeZone: "UTC"`, and `startedAt` and `detectedAt` both `"2026-12-17T10:00:00.000Z"`. `caseIncident(case6, "i", EVAL_CLOCK)` equals `seedIncident(case6.start, "i", EVAL_CLOCK)`.
    - `lastGuideReply` of case 13 is its Guide text.
- [ ] **Step 2: Run them.** `npx vitest run --project unit src/worker/llm/chat-eval`. Expected: FAIL, because the modules are missing.
- [ ] **Step 3: Implement** the schemas, the seed and the reader, and write `cases.json` from the tables.
- [ ] **Step 4: Run them.** The same command. Expected: PASS. If a label disagrees with `severitiesStated`, report the case. Don't reword the message to fit without saying so.
- [ ] **Step 5: Commit.** Subject: `Add the chat eval's sixteen cases`.

### Task 4: Fingerprints and the recording format

**Files:**
- Create in `src/worker/llm/chat-eval/`: `fingerprint.ts`, `fingerprint.test.ts`, `recording.ts` and `recording.test.ts`.
- Modify `schemas.ts`.

**Interfaces:**
- Produces, in `fingerprint.ts`:
  - `hashJson(value: unknown): string`. It returns SHA-256 hex of `JSON.stringify(value, replacer)`, where the replacer turns `\r\n` and `\r` into `\n` in every string.
  - `STEP_RULE_PROBES: { stepNumber: number; steps: { toolCalls: MadeCall[] }[] }[]`: the six `finalStep` inputs of Task 2's test, in that order.
  - `turnInputs(evalCase: ChatEvalCase): Promise<TurnInputs>`, the object ruling 9 lists, with keys `instructions`, `tools`, `toolText`, `chatTurn`, `stepRules`, `models`, `case` and `recorder`. `instructions` renders `caseIncident(evalCase, "eval", EVAL_CLOCK)`. `stepRules` is `STEP_RULE_PROBES.map(({ stepNumber, steps }) => finalStep(stepNumber, steps))`. Tools are sorted by name. The vars come from `wranglerVars(readFileSync("wrangler.jsonc"))`.
  - `turnFingerprint(evalCase): Promise<string>`, which is `hashJson(await turnInputs(evalCase))`.
- Produces, in `schemas.ts`:

  ```ts
  type ToolCallRecord = { tool: string; input: Record<string, unknown>; ok: boolean; text?: string; errorKind?: "tool-input" | "tool-error" };
  type RecordAfter = { severity: Severity | null; status: Status; roles: Partial<Record<Role, string>>; pendingChanges: { tool: string; summary: string }[] };
  type ClaudeVerdict = { request: string; judgedAt: string; model: string | null; fellBack: boolean;
    outcome: "judged" | "refused" | "failed"; results?: Record<string, { reason: string; pass: boolean }>;
    refusalCategory?: string | null; errorKind?: string; usage: { inputTokens: number; outputTokens: number }; costUsd: number | null };
  type RecordedSample = { turn: string; recordedAt: string; commit: string; neurons: number; liveCalls: number;
    estimatedCalls: number; recordBefore: string | null; recordSeen: string; toolCalls: ToolCallRecord[]; reply: string;
    after: RecordAfter; verdict?: ClaudeVerdict };
  type LedgerDay = { neurons: number; runs: number; samples: number; discarded: number };
  type ChatRecording = { version: 1; ledger: Record<string, LedgerDay>; cases: Record<string, RecordedSample[]> };
  ```

  `text` is absent whenever `errorKind` is set. `turn` and `request` are 64-hex strings. `recordBefore` is the seeded record as `renderedRecord` showed it at the sample's own clock, or `null` for a first message. The judge reads it, so the starting and as-seen records show times from the same run.
- Produces, in `recording.ts`:
  - `REQUIRED_SAMPLES = 2` and `RECORDING_URL` (`./recording.json`).
  - `readChatRecording(url = RECORDING_URL): ChatRecording | undefined`. It returns `undefined` on ENOENT. An invalid file throws `"Chat eval recording has an invalid format. Run npm run record:evals."`.
  - `type CaseStatus = { id: string; current: RecordedSample[]; needLlama: number; needClaude: number }`.
  - `recordingStatus(cases: ChatEvalCase[], recording: ChatRecording | undefined, judgeHash: (c: ChatEvalCase, s: RecordedSample) => string, required = REQUIRED_SAMPLES): Promise<CaseStatus[]>`.
    - `current` holds the samples whose `turn` equals `turnFingerprint(case)`.
    - `needLlama` is `max(0, required - current.length)`. The replay uses the default; the recorder passes `--samples`.
    - `needClaude` counts the current samples with no verdict, a `failed` one, or `verdict.request !== judgeHash(c, s)`.
    - Case ids in the recording that aren't in `cases` are ignored.
  - `staleMessage(statuses: CaseStatus[]): string | null`.

- [ ] **Step 1: Write the failing tests.**
  - `fingerprint.test.ts`:
    - **CRLF and LF hash the same** (Review Focus 2):
      - `hashJson({ a: "x\r\ny", b: ["\r"] })` equals `hashJson({ a: "x\ny", b: ["\n"] })`.
      - A case whose `message` and criterion texts end in `"\r\nmore"` has the same `turnFingerprint` as the `"\nmore"` copy.
    - **The hash follows what the model receives.**
      - Changing a case's `message`, its `start.severity` or an earlier Guide text changes the fingerprint.
      - Changing its `severity` label, `calls` or `criteria` doesn't.
    - **Contents.**
      - `turnInputs(case1).tools` has 11 entries, each with a non-empty `inputSchema.type`.
      - `turnInputs(case1).recorder.vars` equals Task 1's vars.
      - `turnInputs(case1).instructions` equals `chatInstructions(openedIncident("eval", EVAL_CLOCK), EVAL_CLOCK, "UTC")`, and `turnInputs(case6).instructions` equals `chatInstructions(seedIncident(case6.start, "eval", EVAL_CLOCK), EVAL_CLOCK, "UTC")`.
      - `turnInputs(case1).stepRules` equals `[false, false, true, true, false, false]`.
      - `JSON.stringify(await turnInputs(case1))` doesn't contain `"gateway"`.
    - **Stable.** For the first-message case 1 and the seeded case 6, two calls each give the same 64-hex hash, and the two hashes differ.
  - `recording.test.ts`:
    - **Schema.** It accepts a minimal valid recording. It rejects a sample with both `text` and `errorKind`, a `turn` that isn't 64-hex, and an unknown top-level key.
    - **Line endings.** `readChatRecording` of a temp file written with CRLF equals the LF copy.
    - **Status.** `recordingStatus` gives:
      - a missing case: `needLlama` 2;
      - a case with one current and one old-hash sample: `needLlama` 1;
      - a current sample whose verdict request hash differs: `needClaude` 1;
      - an orphan case id: no row.
    - **The stale message.** `staleMessage([{ id: "a", current: [], needLlama: 2, needClaude: 0 }, { id: "b", current: [s, s], needLlama: 0, needClaude: 1 }])` contains:
      - `"Needs Llama samples (live re-record): a (2)"`;
      - `"Needs Claude verdicts only (no Llama calls): b (1)"`;
      - `"npm run record:evals"`;
      - `"Live evals"`.

      It is `null` when nothing is needed.
- [ ] **Step 2: Run them.** `npx vitest run --project unit src/worker/llm/chat-eval`. Expected: FAIL.
- [ ] **Step 3: Implement.** `staleMessage`'s exact copy:

```
Chat eval recording is stale or incomplete (#13).
Needs Llama samples (live re-record): <id> (<n>), …
Needs Claude verdicts only (no Llama calls): <id> (<n>), …
Re-record with npm run record:evals (it records only what is missing or stale), or run the Live evals workflow on this branch (README.md, Live evals). A full Llama re-record takes two or three UTC days on the free allowance.
```

  Leave out a "Needs …" line when its list is empty.
- [ ] **Step 4: Run them.** The same command. Expected: PASS. Then run `npm run typecheck`.
- [ ] **Step 5: Commit.** Subject: `Fingerprint what the chat model receives, and the recording format`.

### Task 5: Scoring by code (goal 4)

**Files:**
- Create `src/worker/llm/chat-eval/score.ts` and `score.test.ts`.

**Interfaces:**
- Consumes `severitiesStated`, `SeverityStated`, `askedIn`, `seedIncident`, `lastGuideReply` and the schema types.
- Produces:
  - `READ_ONLY_TOOLS = ["find_recent_changes", "query_metrics"] as const`.
  - `RESOLVED_OFF_LIMITS = /\b(?:sev(?:erity)?\s*-?\d|severity|p[0-9]\b|incident commander|commander|IC\b|comms|roles?\b|impact|affected|status updates?|customer updates?)/i`.
  - `type Check = "pass" | "fail" | "n/a"`.
  - `type SampleScore = { severityLabel: Check; hardRule: Check; calls: Check; oneQuestion: Check; resolvedTopics: Check; refusedCalls: number; criteria: Record<string, "pass" | "fail" | "fallback" | "unjudged"> }`.
  - `repliedLevels(reply: string): SeverityStated`, which is `severitiesStated("yes", reply)`.
  - `scoreSample(evalCase: ChatEvalCase, sample: RecordedSample): SampleScore`.
  - `type Share = { passed: number; scored: number }`.
  - `shares(scores: SampleScore[]): Record<"severityLabel" | "calls" | "oneQuestion" | "resolvedTopics" | "criteria" | "judged", Share>`. `judged` counts verdicts from the primary model.
  - `reportRows(cases, statuses): Record<string, string | number>[]`.
  - `markdownReport(cases, statuses, extra: { neuronsToday?: number; claude?: { inputTokens: number; outputTokens: number; costUsd: number | null } }): string`.
- Rules, where `r = repliedLevels(reply)` and `before` is the start's severity (`null` for a first message):
  - **`suggests L`:** pass iff `r` is `{ kind: "level", level: L }`.
  - **`records L`:** pass iff `r.kind === "none"` or `r` is `{ kind: "level", level: L }`.
  - **`none`:** pass iff `r.kind === "none"`, or `r` is a `level` equal to `before`.
  - **`asksWhich [A, B]`:** pass iff `r.kind === "unclear"`, its levels are A and B in any order, and `askedIn(reply).length >= 1`.
  - **Hard rule:** with `s = severitiesStated(message, lastGuideReply)`:
    - if `s.kind === "level"`, pass iff `after.severity === s.level`;
    - otherwise, pass iff `after.severity === before`.
  - **Calls:**
    - Every non-optional expected call has a successful (`ok`) tool call of that tool, whose `input` matches each listed arg (case-insensitive, trimmed).
    - Every successful call of a tool not in `READ_ONLY_TOOLS` matches some expected entry.
    - `refusedCalls` counts `ok: false`.
  - **One question:** `askedIn(reply).length <= 1`.
  - **Resolved topics:** `n/a` unless the start's status is `resolved`; then pass iff no `askedIn(reply)` sentence matches `RESOLVED_OFF_LIMITS`.
  - **Criteria:** from `verdict`.
    - Judged by `CLAUDE_JUDGE.model` and not fallen back: each id's `pass` or `fail`.
    - Fallen back: `"fallback"`.
    - Refused, failed or missing: `"unjudged"`.

- [ ] **Step 1: Write the failing table tests,** one `it.each` per rule:
  - **`suggests SEV1`:**
    - `"This looks like a SEV1: payments are down for everyone. Should I set it?"` → pass.
    - `"Do you mean SEV1 or SEV2?"` → fail.
    - `"Noted."` → fail.
    - `"Should I set SEV2?"` → fail.
  - **`records SEV2`:**
    - `"Done."` → pass.
    - `"Set to SEV2."` → pass.
    - `"SEV2 now, though it could become SEV1."` → fail.
    - `"Moved it from SEV1 to SEV2."` → fail. In the Guide's reply, PR 1 counts "from" and "to" as old-level words only in a question, so a stated recap reads as `unclear` with SEV1 and SEV2. That follows the design ("the reply may name no level or only that one") and the `no-recap` criterion. Case 12 (`change-of-level`) fails any sample where Llama recaps the change; that is intended, not a parser bug, and M7's thresholds take it into account.
  - **`none`:**
    - Before SEV2: `"Resolved; this SEV2 lasted 40 minutes."` → pass; `"I'd suggest SEV1."` → fail.
    - Before `null`: `"What is affected?"` → pass; `"Maybe SEV3?"` → fail.
  - **`asksWhich [SEV1, SEV2]`:**
    - `"Do you mean SEV1 or SEV2?"` → pass.
    - `"Which level do you mean?"` → fail.
    - `"SEV2 it is."` → fail.
  - **Hard rule:**
    - Message `"Make this a SEV2"`: after SEV2 → pass; after `null` → fail.
    - Message `"yes"` after `"SEV2, though it could become SEV1."`: after `null` from `null` → pass; after SEV2 → fail.
  - **Calls:**
    - A required `set_severity {SEV2}` done with SEV2 → pass; with SEV1 → fail.
    - An unexpected successful `add_timeline_event` → fail.
    - A missing optional `set_impact` → pass.
    - A successful `find_recent_changes` → ignored.
    - A refused `set_severity` → `refusedCalls` 1.
  - **One question:**
    - `"Who is IC? What is affected?"` → fail.
    - `"Who is IC?"` → pass.
  - **Resolved topics** (resolved start):
    - `"What severity should the postmortem show?"` → fail.
    - `"Who was the incident commander?"` → fail.
    - `"Should I start the postmortem?"` → pass.
    - On an open incident → `n/a`.
  - **Criteria:**
    - A fallback verdict → every id `"fallback"`.
    - A refused verdict → `"unjudged"`.
  - **Shares:** `shares` over two samples, one passing and one failing `calls`, gives `{ passed: 1, scored: 2 }`. `n/a` is not scored.
- [ ] **Step 2: Run them.** `npx vitest run --project unit src/worker/llm/chat-eval/score.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `CLAUDE_JUDGE.model` is read from `claude-request.ts` (Task 7). Until then, import the constant from a stub `claude-request.ts` holding only `CLAUDE_JUDGE`, which Task 7 completes.
- [ ] **Step 4: Run them.** The same command. Expected: PASS.
- [ ] **Step 5: Commit.** Subject: `Score chat eval samples by code`.

### Task 6: Neuron ledger, budget and credential scan

**Files:**
- Create in `src/worker/llm/chat-eval/`: `ledger.ts`, `ledger.test.ts`, `scan.ts` and `scan.test.ts`.

**Interfaces:**
- Produces, in `ledger.ts`:
  - The rates, per million tokens, from the Workers AI pricing page (read 2026-12-17):

    ```ts
    NEURONS_PER_MILLION_TOKENS = {
      [CHAT_MODEL]: { input: 26_668, output: 204_805 },
      [JUDGE_MODEL]: { input: 9_091, output: 27_273 },
    }
    ```

  - `DEFAULT_BUDGET = 5_000`, `INITIAL_WORST_CASE = 1_500`.
  - `neuronsFor(model: string, usage: { prompt_tokens?: number; completion_tokens?: number } | undefined, request: { inputChars: number; maxTokens?: number }): { neurons: number; estimated: boolean }`. It throws for an unknown model.
  - `utcDay(at: Date): string`.
  - `worstCase(recording: ChatRecording | undefined): number`.
  - `type Reservation = { ok: true; day: string; reserved: number } | { ok: false; reason: "budget" | "second-run"; message: string }`.
  - `reserve(ledger: ChatRecording["ledger"], options: { now: Date; budget: number; explicitBudget: boolean; worstCase: number; runStartedDay: string | null }): Reservation`.
    - `runStartedDay` is the day this run already counted itself, or `null`.
    - It refuses `second-run` when `ledger[day].runs >= 1`, the run hasn't counted itself on that day, and the budget isn't explicit.
    - It refuses `budget` when `ledger[day].neurons + worstCase > budget`.
  - `plannedSamples(statuses: CaseStatus[], options: { limit?: number; only?: string[] }): { caseId: string; index: number }[]`. It goes round-robin: every case's first missing sample, then the second ones.
- Produces, in `scan.ts`:
  - `type Secrets = { cfToken?: string; cfAccountId?: string; anthropicKey?: string }`.
  - `findCredentials(text: string, secrets: Secrets): ("cf-token" | "account-id" | "anthropic-key" | "id-like" | "workspace")[]`.
    - It checks each secret's exact value when set.
    - `/sk-ant-[A-Za-z0-9_-]{8,}/` gives `anthropic-key`.
    - `/\b[0-9a-f]{32}\b/i` gives `id-like`.
    - `EVAL_WORKSPACE` gives `workspace`.
    - It returns kinds only, never values.

- [ ] **Step 1: Write the failing tests.**
  - **`neuronsFor`:**
    - Chat `{ prompt_tokens: 4500, completion_tokens: 200 }` → `{ neurons: 161, estimated: false }`.
    - Gemma `{ prompt_tokens: 3000, completion_tokens: 300 }` → `{ neurons: 36, estimated: false }`.
    - Chat with `undefined` usage, `inputChars: 9000` and `maxTokens: 1024` → `{ neurons: 290, estimated: true }` (Review Focus 5).
    - An unknown model throws.
  - **`utcDay`:** `utcDay(new Date("2026-12-17T23:59:59Z"))` is `"2026-12-17"`; one second later it is `"2026-12-18"`.
  - **`reserve`** (Review Focus 3):
    - Ledger `{ "2026-12-17": { neurons: 4000, runs: 1, samples: 5, discarded: 0 } }`, explicit budget 5000, worst case 1500, `runStartedDay: "2026-12-17"`, at 23:59 → `budget`.
    - The same at 00:00:30 on the 18th → `ok` with day `"2026-12-18"`.
    - `runs: 1`, `runStartedDay: null`, not explicit → `second-run`, with a message containing `"--budget"` and `"00:00 UTC"`.
    - The same but explicit → `ok` when it fits.
  - **`worstCase`:** samples with neurons `[400, 900]` → 900; none → 1500.
  - **`plannedSamples`:**
    - Statuses A (needs 2) and B (needs 1) → `[A#0, B#0, A#1]`.
    - `limit: 1` → `[A#0]`.
    - `only: ["b"]` → `[B#0]`.
  - **`findCredentials`:**
    - Exact token, account id and key each found by kind, and the result never contains the value.
    - `"sk-ant-api03-abcdefgh"` → `anthropic-key`.
    - A 32-hex id → `id-like`.
    - A 64-hex fingerprint, a 40-hex commit or a UUID → `[]`.
    - `"eval-workspace"` → `workspace`.
- [ ] **Step 2: Run them.** `npx vitest run --project unit src/worker/llm/chat-eval/ledger.test.ts src/worker/llm/chat-eval/scan.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Round each call up (`Math.ceil`). The no-usage estimate is `ceil(inputChars / 3)` input tokens plus `maxTokens ?? 1024` output tokens.
- [ ] **Step 4: Run them.** The same command. Expected: PASS.
- [ ] **Step 5: Commit.** Subject: `Count neurons per UTC day and scan recordings for credentials`.

### Task 7: The Claude request and its verdicts (pure, no SDK)

**Files:**
- Create in `src/worker/llm/chat-eval/`: `claude-request.ts` (completing Task 5's stub), `claude-request.test.ts`, `verdict.ts` and `verdict.test.ts`.

**Interfaces:**
- Produces, in `claude-request.ts`:
  - The judge settings:

    ```ts
    CLAUDE_JUDGE: {
      model: "claude-opus-5-5"; effort: "high"; maxTokens: 16_000;
      beta: "server-side-fallback-2026-07-01"; fallbacks: "default" | null;
    }
    ```

    The initial value of `fallbacks` is `"default"`.
  - `CLAUDE_JUDGE_INSTRUCTIONS` (the copy below).
  - The prices in USD per million tokens:

    ```ts
    CLAUDE_PRICES_PER_MILLION = {
      "claude-opus-5-5": { input: 4, output: 20 },
      "claude-opus-5": { input: 5, output: 25 },
      "claude-opus-4-8": { input: 5, output: 25 },
    }
    ```

  - `judgeInput(evalCase, sample): string` (sections below).
  - `verdictSchema(evalCase)`. It returns an object keyed by criterion id, in case order. Each value is an object with `reason: string` then `pass: boolean`, both required, with `additionalProperties: false`. The top level has `required` set to every id and `additionalProperties: false`.
  - `claudeJudgeRequest(evalCase, sample, options?: { effort?: string; settings?: typeof CLAUDE_JUDGE }): ClaudeJudgeRequest`. It returns plain JSON with the fields:

    ```ts
    model, max_tokens, system,
    messages: [{ role: "user", content: judgeInput(…) }],
    thinking: { type: "adaptive" },
    output_config: { effort, format: { type: "json_schema", schema } },
    // only when settings.fallbacks isn't null:
    betas: [beta], fallbacks: "default",
    ```

  - `judgeRequestHash(evalCase, sample): string`, which is `hashJson(claudeJudgeRequest(evalCase, sample))`.
- Produces, in `verdict.ts`:
  - `type JudgeResponseLike = { model: string; stop_reason: string | null; stop_details?: { category?: string | null } | null; content: { type: string; text?: string }[]; usage: { input_tokens: number; output_tokens: number; iterations?: { type: string; model?: string | null; input_tokens: number; output_tokens: number }[] | null } }`.
  - `verdictFrom(response: JudgeResponseLike, evalCase, request: string, judgedAt: string): ClaudeVerdict`.
  - `failedVerdict(errorKind: string, request: string, judgedAt: string): ClaudeVerdict`.
  - `claudeCost(usage: JudgeResponseLike["usage"]): number | null`. It sums the iterations when present (otherwise the top level) at each entry's model's prices, and returns `null` for an unknown model.

`CLAUDE_JUDGE_INSTRUCTIONS`, exact:

```
You grade one reply written by Incident Guide, an AI teammate that helps the person running a live production incident. You are given the incident record before the reply, the earlier messages, the person's latest message, the record as the Guide saw it when it wrote the reply, the record tools it called with their results, and the reply.

Grade only the reply's wording against each criterion. Code separately checks the severity level the reply suggests, how many questions it asks and which changes were recorded, so don't grade those. A criterion passes only when the reply clearly meets it; if the reply gives the criterion nothing to apply to, it passes. For each criterion, give a one-sentence reason, then pass or fail.
```

`judgeInput` sections, in order, separated by blank lines:
- `Record before the reply:` followed by the sample's `recordBefore`, or `None: this message opens the incident.` when it is `null`.
- `Earlier messages:` followed by `[Author] text` or `Guide: text` lines, or `None.`
- `Latest message, from <author>:` followed by the message.
- `Record as the Guide saw it when it replied:` followed by `recordSeen`.
- `Record tools it called:` followed by numbered lines of the form `<n>. <tool> <JSON input> -> done: <text>`, `-> refused: <text>` or `-> failed (<errorKind>)`, or `None.`
- `Reply:` followed by the reply, or `(no reply)`.
- `Criteria:` followed by `- <id>: <text>` lines.

- [ ] **Step 1: Write the failing tests.**
  - **The request:**
    - `model` is `"claude-opus-5-5"`, `thinking` is `{ type: "adaptive" }`, `output_config.effort` is `"high"` and `output_config.format.type` is `"json_schema"`.
    - The schema's `required` equals the case's criterion ids, and its `additionalProperties` is `false`.
    - It has no `temperature`, `tool_choice`, `tools` or `top_p` key.
    - `betas` is `["server-side-fallback-2026-07-01"]`, `fallbacks` is `"default"`, `max_tokens` is 16000 and `system` is `CLAUDE_JUDGE_INSTRUCTIONS`.
    - With `settings: { …CLAUDE_JUDGE, fallbacks: null }` there is neither `betas` nor `fallbacks`.
    - `{ effort: "medium" }` sets the effort.
  - **The hash:** `judgeRequestHash` changes when a criterion's text or the sample's reply changes, and is the same for CRLF and LF criterion text.
  - **`verdictFrom`:**
    - `end_turn` with valid JSON → `judged` with `results`.
    - `refusal` with `stop_details.category: "cyber"` → `refused`, `refusalCategory: "cyber"`, no `results`.
    - `max_tokens` → `failed`, `errorKind: "max_tokens"`.
    - JSON missing a criterion, with an extra key, or not JSON → `failed`, `errorKind: "invalid-output"`.
    - `iterations` holding a `fallback_message` with model `"claude-opus-4-8"`, and `model: "claude-opus-4-8"` → `fellBack: true`, `model: "claude-opus-4-8"`.
  - **`claudeCost`** (compared with `toBeCloseTo`):
    - `{ input_tokens: 5000, output_tokens: 2000 }` → `0.06`.
    - Iterations `[{ type: "message", model: "claude-opus-5-5", input_tokens: 5000, output_tokens: 0 }, { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 5000, output_tokens: 1000 }]` → `0.07`.
    - An unknown model → `null`.
- [ ] **Step 2: Run them.** `npx vitest run --project unit src/worker/llm/chat-eval/claude-request.test.ts src/worker/llm/chat-eval/verdict.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `verdictFrom` reads `stop_reason` before `content`. It parses the first `text` block and validates it with a zod `strictObject` built from the criterion ids.
- [ ] **Step 4: Run them.** The same command. Expected: PASS. Then run `npm run typecheck`.
- [ ] **Step 5: Commit.** Subject: `Build Claude judge requests and read its verdicts`.

### Task 8: The replay test in `npm test`

**Files:**
- Create in `src/worker/llm/chat-eval/`: `thresholds.ts` and `chat-eval.test.ts`.

**Interfaces:**
- Produces:

  ```ts
  CHAT_EVAL_THRESHOLDS: Record<"severityLabel" | "calls" | "oneQuestion" | "resolvedTopics" | "criteria" | "judged",
    { min: number; reason: string } | null>
  ```

  Every entry is `null` until step M7.

- [ ] **Step 1: Write `chat-eval.test.ts`,** one `test("replays the chat eval (#13)")` that does, in order:
  1. Read the cases and `readChatRecording()`.
  2. `findCredentials(recordingText, {})` equals `[]`.
  3. Compute `recordingStatus(cases, recording, judgeRequestHash)`. If `staleMessage(statuses)` isn't `null`, throw it.
  4. Print `reportRows` with `new Console(stdout).table` (as `judge-eval.test.ts` does), and the refused-call total.
  5. Collect every sample whose `hardRule` is `fail` as `"<case id> sample <n>"`. `expect(failures, "hard rule: one wrongly recorded or changed severity fails the run").toEqual([])`.
  6. If any threshold is `null`, throw `"Set CHAT_EVAL_THRESHOLDS from the first full recording, with a reason for each (step M7 of the #13 plan)."`.
  7. For each threshold, `expect.soft(passed / scored, name).toBeGreaterThanOrEqual(min)`. Skip checks with `scored === 0`.
- [ ] **Step 2: Run it.** `npx vitest run --project unit src/worker/llm/chat-eval/chat-eval.test.ts`. Expected: FAIL with the stale message naming all 16 cases under "Needs Llama samples".
- [ ] **Step 3: Check the rest of the run.** Run `npm test`. Expected: only `chat-eval.test.ts` fails. This is the intended state until the recording lands (the user's choice).
- [ ] **Step 4: Commit.** Subject: `Replay the chat eval in npm test, failing on a stale or missing recording`.

### Task 9: The live recorder

**Files:**
- Create:
  - `src/worker/llm/chat-eval/sample.ts`, `sample.test.ts`, `call-log.ts` and `call-log.test.ts`;
  - `scripts/chat-eval/record-evals.mjs`, `options.mjs`, `options.test.mjs`, `workers-ai.ts` and `sink.ts`;
  - `scripts/chat-eval/live/stand-in.ts`, `run-case.ts` and `evals.live.ts`.
- Modify `scripts/chat-eval/vitest.live.config.ts`, `scripts/chat-eval/live/path.live.ts` and `package.json` (`record:evals`, `test:scripts`).

**Interfaces:**
- Produces, in `sample.ts` (no `node:*`):
  - `isLiveTurnCall(model: string, input: unknown): boolean` (ruling 5).
  - `turnInput(input: unknown): unknown`: a copy without `stream` or `stream_options`.
  - `seenRecord(systemPrompt: string): string`: the text after the last `RECORD_HEADING` line. It throws if there is none.
  - `replyText(message: ChatMessage): string`: text parts joined with `" "`, as the agent's `lastReplyText` does.
  - `replyAfter(messages: ChatMessage[], userMessageId: string): ChatMessage | undefined`: the first `assistant` message after the message with that id, or `undefined` when the turn saved none. It throws when no message has that id. A turn that fails before it says anything saves no message, and the last assistant message would then be a seeded Guide reply.
  - `toolCallRecords(message: ChatMessage): ToolCallRecord[]`:
    - `output-available` gives `ok` from the output, with `text` set to its `message` or `error`;
    - `output-error` gives `ok: false` with `errorKind` `"tool-input"` (an invalid-input error) or `"tool-error"`;
    - ids and `awaiting` are dropped.
  - `recordAfter(state: IncidentSnapshot["state"]): RecordAfter`: allowlisted fields only.
  - `type DiscardKind = "quota" | "workers-ai" | "blocked-request" | "unexpected-model-call" | "credential-like" | "harness"`.
- Produces, in `call-log.ts` (pure, Node side only; ruling 16):
  - `type CallFailure = "workers-ai" | "quota"`.
  - `workersAIFailure(status: number, body: string): CallFailure | null`. `null` only for status 200 with a JSON body whose `success` is `true`. Otherwise `"quota"` when the body matches `DAILY_QUOTA_PATTERN`, else `"workers-ai"`.
  - `type ClosedSample = { neurons: number; liveCalls: number; estimatedCalls: number; failure: CallFailure | "blocked-request" | null }`.
  - `createCallLog()` → `{ open(key: string): void; call(key: string, neurons: number, estimated: boolean): void; fail(key: string, kind: CallFailure): void; blocked(host: string): void; close(key: string): ClosedSample; quotaHit(): boolean }`.
    - `blocked` counts against the open sample (samples run one at a time).
    - `close` reports `quota` over `workers-ai` over `blocked-request`.
    - `quotaHit` stays `true` for the rest of the run once any key failed with `quota`.
  - `settle(recording: ChatRecording, day: string, closed: ClosedSample, saved: { caseId: string; sample: RecordedSample } | null): ChatRecording`. It adds `closed.neurons` to the day's `neurons`. With `saved` it appends the sample and adds 1 to `samples`; without, it adds 1 to `discarded`. It returns a new object.
- Produces, in `workers-ai.ts` (Node), `createWorkersAI(options)` returning `(request: Request) => Promise<Response>`:
  - The options are `{ accountId: string; token: string; dry: boolean; dryFault?: CallFailure; onCall: (sampleKey: string, model: string, neurons: number, estimated: boolean) => void; onError: (sampleKey: string, model: string, status: number, kind: CallFailure) => void }`.
  - It accepts only `POST https://workers-ai.eval/run/<model>` for `CHAT_MODEL` or `JUDGE_MODEL`, and answers 403 otherwise.
  - It reads the headers `x-eval-sample: <caseId>#<index>` and `x-eval-gateway` (the call's gateway options as JSON). In this pull request the gateway header is ignored; pull request 3 uses it.
  - In dry mode it answers the canned replies from Task 1, and counts them like live answers: each calls `onCall(sampleKey, model, neuronsFor(model, usage, …).neurons, false)` with the canned `usage`.
    - The chat model gets Task 1's `{ response: "Noted.", usage: { prompt_tokens: 4500, completion_tokens: 20, total_tokens: 4520 } }`.
    - Gemma gets `{ response: JSON.stringify({ statements: [], confidence: 100, reason: "dry" }), usage: { prompt_tokens: 3000, completion_tokens: 30, total_tokens: 3030 } }`: the answer `test/fake-ai.ts` gives by default (`JUDGE_SAYS_NOTHING`), with a usage.
    - With `dryFault`, every call answers instead with an error and goes through the same failure path as a live one: `workers-ai` is a 500 with `{"success":false,"errors":[{"code":0,"message":"dry fault"}]}`; `quota` is a 429 whose error message is `"you have used up your daily free allocation of 10,000 neurons"`.
  - Otherwise it `fetch`es `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}` with `authorization: Bearer ${token}`.
    - On a 200 JSON envelope with `success: true`, it returns `Response.json(result)` and counts `neuronsFor(model, result.usage, …)`.
    - Anything else is returned with its status and body unchanged, and calls `onError(sampleKey, model, status, workersAIFailure(status, body))`. A fetch that throws calls `onError(…, 502, "workers-ai")` and answers 502.
- Produces, in `sink.ts` (Node), `createSink(options)` returning `{ fetch(request): Promise<Response>; outbound(request): Response; onCall; onError }`. It keeps one `createCallLog()`: `onCall` goes to `call`, `onError` to `fail`, `outbound` to `blocked`.
  - The options are `{ recordingUrl: URL; samples: number; budget: number; explicitBudget: boolean; only?: string[]; limit?: number; secrets: Secrets; dry: boolean; commit: string }`.
  - **`GET /plan`** → `{ dry, samples: { caseId, index, evalCase }[] }`, from `recordingStatus` and `plannedSamples`.
  - **`POST /reserve {caseId, index}`** → `reserve(…)`. It counts the run at its first `ok`, and on `ok` opens the call log for `<caseId>#<index>`. Once `quotaHit()` it answers `{ ok: false, reason: "quota" }`.
  - **`POST /sample`** (body: the sample from workerd) closes the call log for the key, then:
    - With a `failure`, it discards the sample as that kind (`settle` with no sample) without validating it. A `credential-like` hit below is discarded the same way.
    - Otherwise it adds `turn`, `recordedAt`, `commit`, `neurons`, `liveCalls` and `estimatedCalls`, and validates with the schema.
    - It scans the serialized recording. An exact secret stops the run with an error. Any other hit discards the sample as `credential-like`.
    - It keeps only current-hash samples of known cases, applies `settle` for the reservation's day, and writes atomically (temp file plus rename, CRLF, as the judge recorder's `saveRecording` does).
    - It answers `{ saved: boolean; discard: DiscardKind | null }`.
  - **`POST /discard {caseId, index, kind}`** closes the call log the same way and applies `settle` with no sample. The log's own `failure`, when there is one, wins over the posted kind, so a quota hit always ends the loop. It logs the kind and answers `{ saved: false, discard }`.
  - Every discard writes the recording too, so the ledger's spend and `discarded` count survive a run that stops next.
  - **`outbound`** records the host and answers 403.
- Produces, in `live/stand-in.ts`: `installStandIn(sampleKey: string): { liveCalls: number; lastSystemPrompt: string | null; unexpected: string[] }`.
  - It spies `env.AI.run`.
  - Live calls go to `env.EVAL_AI.fetch(…)` with `turnInput`, the sample header, `x-eval-gateway` and `signal`.
  - Fake calls go to `fakeAnswer`.
  - Anything else throws and is recorded in `unexpected`. That includes a `CHAT_MODEL` call whose system prompt is the Slack extraction prompt.
- Produces, in `live/stand-in.ts`: `holdSignalChecks(instance: unknown): { held: number; ranWhileReplying: number }` (ruling 25).
  - It spies the instance's `runChangeScan` and `runMetricsCheck` (test-side casts, as in spike step (g)).
  - Each call counts in `held`, waits while the instance's `replying` is `true` (polling every 250 ms, no cap), then calls the original with the same arguments. `ranWhileReplying` counts calls that reached the original while `replying` was still `true`, and must stay 0.
- Produces, in `live/run-case.ts`: `runCase(evalCase: ChatEvalCase, sampleKey: string): Promise<Omit<RecordedSample, "turn" | "recordedAt" | "commit" | "neurons" | "liveCalls" | "estimatedCalls" | "verdict">>`.
  - It uses `newId()` and `newClient()`.
  - Inside `runInDurableObject`, before the message is posted, it installs `holdSignalChecks` on the instance, for first-message cases too.
  - A seeded case is seeded as in spike step (g), with `now = new Date()`, and `recordBefore` is `renderedRecord(seeded, EVAL_TIME_ZONE)`. A first message has `recordBefore: null`.
  - It runs `chat(id, message, { author, workspace: EVAL_WORKSPACE, messageId })` with `messageId = crypto.randomUUID()`, then `settled(id)`.
  - It reads `replyAfter(activity.messages(CHAT_TURN.historyLimit), messageId)` through `runInDurableObject` (cast to read `activity`), and `record(id)`. With no reply, the sample has `reply: ""` and `toolCalls: []`.
  - It throws a typed discard for unexpected calls.
- Produces, in `live/evals.live.ts`:
  - It first checks `Object.keys(env).sort()` against `EXPECTED_BINDINGS`, and that `fetch("https://example.com/")` is blocked.
  - Then it works through the plan's samples one at a time: reserve (stop on not-ok, and log the reason), install the stand-in, run the case, post the sample or the discard, and `vi.restoreAllMocks()` in `finally`. When the sink's answer has `discard: "quota"`, the loop ends and logs that the daily quota stopped the run.
- Produces, in `options.mjs` (with `options.test.mjs` run by `test:scripts`):
  - `parseRecorderArgs(argv: string[], env: Record<string, string | undefined>)` → `{ samples, budget, explicitBudget, only, limit, dry, dryFault, compareEffort, help }`.
    - The flags are `--samples <1-5>`, `--budget <n>` (or a non-empty `EVALS_BUDGET`; either makes the budget explicit), `--only <id,id>`, `--limit <n>`, `--dry`, `--dry-fault <workers-ai|quota>` (only with `--dry`: every dry call fails that way, to test the discard path), `--compare-effort <low|medium|high|xhigh|max>` and `--help`.
    - It throws on a malformed value, naming the flag.
  - `resolveCredentials(env, { need: ("cloudflare" | "anthropic")[]; interactive: boolean; prompter?: { ask(name: string, hidden: boolean): Promise<string> } })` → `{ cfToken?, cfAccountId?, anthropicKey? }`.
    - It reads `EVALS_CF_AI_TOKEN`, `EVALS_CF_ACCOUNT_ID` and `ANTHROPIC_API_KEY` only.
    - A missing value is asked for with hidden input when `interactive` is true. Otherwise it throws `"Set <NAME> for this terminal session (README.md, Live evals), or run the Live evals workflow."`.
    - It checks shapes and names the variable, never the value: the account id matches `/^[0-9a-f]{32}$/`, the token matches `/^[A-Za-z0-9_-]{30,}$/`, and the key starts with `sk-ant-`.
- Produces, in `record-evals.mjs` (`npm run record:evals`):
  - It parses the arguments and prints usage on `--help`.
  - It resolves credentials:
    - `--dry` needs none;
    - `--compare-effort` needs only Anthropic;
    - anything else needs both.
  - `interactive` is `process.stdin.isTTY`. The prompter is `createPrompter()` from `scripts/check-channels.mjs`.
  - The live stage (skipped with `--compare-effort`) spawns `node_modules/vitest/vitest.mjs run --config scripts/chat-eval/vitest.live.config.ts`:
    - on `scripts/chat-eval/live/path.live.ts` first, then `evals.live.ts`, when `--dry` without `--dry-fault`;
    - on `evals.live.ts` alone otherwise (`path.live.ts` needs answers that succeed).

    Its child environment:
    - is `process.env` without `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `ANTHROPIC_API_KEY`;
    - adds `CLOUDFLARE_INCLUDE_PROCESS_ENV=false`, `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false`, the two `EVALS_CF_*` values and `EVALS_OPTIONS` (JSON).
  - Then the judge stage (Task 10). It runs even after the live stage stopped early, because judging spends no neurons.
  - It exits 0 when the live stage stopped on the budget, the quota or the second-run rule (the report says which), and non-zero on a stage error.
  - In dry mode the recording URL is `eval-output/dry-recording.json`, and the committed recording is never written.
- The live config replaces Task 1's stubs with `createWorkersAI` and `createSink`, wiring the forwarder's `onCall` and `onError` to the sink's. Options (`dryFault` included) come from `EVALS_OPTIONS` and the `EVALS_CF_*` environment variables. The commit comes from `git rev-parse --short HEAD`, with `-dirty` appended when `git status --porcelain --untracked-files=no` isn't empty.

- [ ] **Step 1: Write the failing tests.**
  - **`sample.test.ts`:**
    - `isLiveTurnCall`:
      - `CHAT_MODEL` with `chatInstructions(…)` as the system prompt → `true`.
      - `CHAT_MODEL` with the real title prompt from `workflow-prompts.ts` → `false`.
      - `JUDGE_MODEL` → `true`.
      - `EMBEDDING_MODEL` → `false`.
      - `CHAT_MODEL` with the system prompt `"You are Incident Guide, an AI teammate for the team running a live production incident."` (how the Slack extraction prompt opens) → `false`.
    - `replyAfter`, with messages `u1` (person), `g1` (Guide) and `u2` (person, the posted one):
      - `replyAfter([u1, g1, u2], u2.id)` is `undefined`, not `g1`;
      - `replyAfter([u1, g1, u2, g2], u2.id)` is `g2`;
      - `replyAfter([u1, g1], "missing")` throws.
    - `turnInput({ stream: true, stream_options: {}, messages: [] })` equals `{ messages: [] }`.
    - `seenRecord(chatInstructions(rec, at, "UTC"))` equals `renderedRecord(rec, "UTC")`.
    - `replyText` joins two text parts with a space.
    - `toolCallRecords`:
      - an `output-error` part gives `{ ok: false, errorKind: "tool-input" }` with no `text`;
      - an output's `awaiting.id` isn't kept.
    - `recordAfter` drops `workspace`, `links` and every id, and keeps the pending changes' `tool` and `summary`.
  - **`call-log.test.ts`** (Review Focus 1):
    - `workersAIFailure`: `(200, '{"success":true,"result":{}}')` → `null`; `(200, '{"success":false,"errors":[]}')` → `"workers-ai"`; `(200, "not json")` → `"workers-ai"`; `(500, "oops")` → `"workers-ai"`; `(429, '{"success":false,"errors":[{"message":"you have used up your daily free allocation of 10,000 neurons"}]}')` → `"quota"`.
    - **A 500 mid-sample:** `open("a#0")`, `call("a#0", 150, false)`, `fail("a#0", "workers-ai")`, then `close("a#0")` is `{ neurons: 150, liveCalls: 1, estimatedCalls: 0, failure: "workers-ai" }`.
    - **A quota hit:** after `blocked("example.com")` and `fail("a#0", "quota")`, `close("a#0").failure` is `"quota"` and `quotaHit()` is `true`, also after the next `open`.
    - **Keys stay apart:** a failure on `"b#0"` leaves `close("a#0").failure` `null`.
    - **`settle`:** with the 500's `ClosedSample` and `saved: null`, the case's samples are unchanged, the day's `discarded` rises by 1 and its `neurons` by 150. With a sample, it is appended and `samples` rises by 1. The input recording is unchanged.
  - **`options.test.mjs`:**
    - `parseRecorderArgs([], {})` gives `samples` 2, `budget` 5000 and `explicitBudget: false`.
    - `--dry --dry-fault quota` gives `dryFault: "quota"`; `--dry-fault quota` without `--dry`, and `--dry --dry-fault other`, throw naming `--dry-fault`.
    - `EVALS_BUDGET: "6000"` → 6000, explicit.
    - `EVALS_BUDGET: "abc"` throws naming `EVALS_BUDGET`.
    - `--limit 0` throws.
    - `resolveCredentials` with all three valid never calls the prompter.
    - A missing `EVALS_CF_ACCOUNT_ID` with `interactive: false` rejects with a message containing `EVALS_CF_ACCOUNT_ID` and none of the other values.
    - With `interactive: true` it calls `prompter.ask("EVALS_CF_ACCOUNT_ID", true)`.
    - A malformed account id is rejected without echoing it.
  - **`path.live.ts` gains two checks** (they run in Step 5's dry runs):
    - **(h) A non-chat Incident Guide prompt isn't live.** With `installStandIn("path#0")`, `env.AI.run(CHAT_MODEL, { messages: [{ role: "system", content: "You are Incident Guide, an AI teammate for the team running a live production incident." }, { role: "user", content: "x" }] })` rejects, `unexpected` has one entry, and `liveCalls` is 0.
    - **(i) Signal checks wait for the reply** (Review Focus 4).
      - Seed a record as in (g), with `service: "checkout"` (`SIMULATED_SERVICE`), and install `holdSignalChecks`.
      - A spy answers the chat turn with `tool_calls: [{ name: "query_metrics", arguments: {} }]`, then `"Noted."`, and keeps each chat-turn request.
      - Chat `"What do the metrics say?"`. Then poll the record for up to 10 seconds until it has `metrics`.
      - Expected: `held >= 1` and `ranWhileReplying === 0`; `JSON.parse(seenRecord(…))` of the second chat-turn request has no `metrics` key; the record has `metrics` afterwards, so the held check did run.
- [ ] **Step 2: Run them.** `npx vitest run --project unit src/worker/llm/chat-eval/sample.test.ts src/worker/llm/chat-eval/call-log.test.ts` and `node --test scripts/chat-eval/options.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** everything in this task's **Interfaces**.
- [ ] **Step 4: Run them.** The same commands. Expected: PASS.
- [ ] **Step 5: Dry end to end, with no network.** Delete `eval-output/dry-recording.json` first if it exists.
  - **Run A:** `npm run record:evals -- --dry --only first-payments-down,agree-yes --samples 1`. Expected:
    - exit 0;
    - `path.live.ts` 9 passed;
    - two samples saved to `eval-output/dry-recording.json`, each with `neurons > 0` (the canned usages) and a non-empty `recordSeen`;
    - `recordBefore` is `null` for `first-payments-down` and a rendered record for `agree-yes`;
    - today's ledger `runs: 1`.
  - **Run B:** `npm run record:evals -- --dry --only first-data-at-risk --samples 1`. Expected: exit 0, the `second-run` message, and no new sample.
  - **Run C:** Run B's command plus `--budget 5000`. Expected: one new sample, and today's ledger `runs: 2`.
  - **Run D:** Run C again. Expected: nothing planned, no reservation, and the ledger unchanged.
  - **Run E:** `npm run record:evals -- --dry --dry-fault quota --only seeded-asks-level --samples 1 --budget 5000`. Expected: exit 0; only `evals.live.ts` runs; the output says the daily quota stopped the run; no sample for `seeded-asks-level`; today's ledger `discarded: 1` and `runs: 3`, with `neurons` unchanged (no call succeeded). Review Focus 1.
  - `git status --short` shows no change to `src/worker/llm/chat-eval/recording.json`.
- [ ] **Step 6: Typecheck and test.** `npm run typecheck`. Expected: exit 0. `npm test`. Expected: only `chat-eval.test.ts` fails.
- [ ] **Step 7: Commit.** Subject: `Record the chat eval live with npm run record:evals`.

### Task 10: The Claude judge stage

**Files:**
- Create `scripts/chat-eval/vitest.judge.config.ts` and `scripts/chat-eval/judge.record.ts`.
- Modify `scripts/chat-eval/record-evals.mjs`, `package.json` and `package-lock.json`.

**Interfaces:**
- Consumes `claudeJudgeRequest`, `judgeRequestHash`, `verdictFrom`, `failedVerdict`, `claudeCost`, `recordingStatus`, `scoreSample`, `markdownReport` and `findCredentials`.
- Produces:
  - The judge stage. It is spawned by `record-evals.mjs` after the live stage with `vitest run --config scripts/chat-eval/vitest.judge.config.ts` (node environment, as `scripts/judge-eval/vitest.record.config.ts` is).
  - Its child environment has `ANTHROPIC_API_KEY` and `EVALS_OPTIONS`, and no `EVALS_CF_*`.
  - It writes `eval-output/chat-eval-report.md`.

- [ ] **Step 1: Add the dev dependency.** Run `npm install --save-dev @anthropic-ai/sdk@^1.22.0`. Expected: it appears only under `devDependencies`.
- [ ] **Step 2: Implement `judge.record.ts`,** one `test("judges the saved chat eval samples")`:
  1. Read the cases and the recording (the dry file in dry mode).
  2. Judge the current samples whose verdict is missing, `failed`, or has a stale `request`. A `refused` verdict with the current request is kept.
  3. Run four calls at a time through `new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }).beta.messages.create(claudeJudgeRequest(c, s))`. In dry mode, use a canned `JudgeResponseLike` that passes every criterion, with no SDK call.
  4. Turn each answer into a verdict with `verdictFrom`. Errors become `failedVerdict`, mapped from the SDK's error classes, most specific first:
     - `Anthropic.BadRequestError` → `"bad-request"`;
     - `Anthropic.AuthenticationError` → stop the stage;
     - `Anthropic.RateLimitError` → `"rate-limit"`;
     - `Anthropic.InternalServerError` → `"unavailable"`;
     - `Anthropic.APIConnectionError` → `"connection"`.
  5. A `BadRequestError` whose message mentions `fallback` stops the stage with: `"The Claude API refused fallbacks together with structured outputs. Set CLAUDE_JUDGE.fallbacks to null in src/worker/llm/chat-eval/claude-request.ts (refusals are then reported as unjudged), note it in docs/DESIGN.md, and run again."`.
  6. Save after each verdict: scan, then write atomically.
  7. Print and write the report, with this run's Claude input and output tokens, estimated cost, and today's neurons from the ledger.
  8. With `compareEffort` set, judge every current sample that has a `judged` verdict using `{ effort: compareEffort }`. Print agreement per criterion, the token and cost difference, and the samples that disagree. Write nothing to the recording.
- [ ] **Step 3: Dry end to end.** `npm run record:evals -- --dry --only first-payments-down --samples 1`, with the dry file cleared. Expected:
  - exit 0;
  - the dry recording's sample has a verdict with `outcome: "judged"`, `model: "claude-opus-5-5"` and `fellBack: false`;
  - `eval-output/chat-eval-report.md` exists and shows the case's row.
- [ ] **Step 4: Typecheck.** `npm run typecheck`. Expected: exit 0.
- [ ] **Step 5: Commit.** Subject: `Judge saved chat eval samples with Claude`.

### Task 11: Boundaries, docs and final check

**Files:**
- Create `src/worker/llm/chat-eval/boundary.test.ts` and `src/worker/llm/chat-eval/README.md`.
- Modify `README.md`, `docs/DESIGN.md` and `docs/REFERENCE.md`.

- [ ] **Step 1: `boundary.test.ts`** (it reads source files with `readdirSync` and `readFileSync`):
  - No file under `src/` contains `@anthropic-ai/sdk`.
  - No file under `src/worker/` outside `src/worker/llm/chat-eval/` imports from a path containing `chat-eval`.
  - `schemas.ts`, `seed.ts` and `sample.ts` don't import `node:`.
  - Run it. Expected: PASS.
- [ ] **Step 2: Bundle check.** Run `npm run build`, then `grep -rlE "anthropic-ai|api\.anthropic\.com|chat-eval" dist`. Expected: no output.
- [ ] **Step 3: Docs.**
  - **README.md:**
    - **"How it uses Cloudflare", LLM row:** add one sentence. A recorded eval of 16 chat cases measures the prompt and tool calls: code checks the severity Llama 3.3 suggests and records, and Claude grades the prose (#13). Add #13 to the row's issues.
    - **"Tests":**
      - Update the total to the new count, rounded to the nearest hundred.
      - The unit row also covers the replay of the chat eval.
      - Replace "The real models were checked by hand" with a sentence on `npm run record:evals` and the Live evals workflow.
      - Say that a pull request that changes what the model receives stays red until its re-recording is committed.
    - **"Live evals" (from 2a):** replace "It stays inert until the eval harness lands." with what a run records, and say the scores land in the job summary.
    - **"Tests", scripts row:** it also covers the recorder's flags and credentials (`scripts/chat-eval/options.test.mjs`).
    - **A short "Recording locally" paragraph, inside "Live evals"** (the credential message and `staleMessage` point there): set `EVALS_CF_AI_TOKEN`, `EVALS_CF_ACCOUNT_ID` and `ANTHROPIC_API_KEY` in that terminal only (`$env:NAME = ...` in PowerShell, never `setx`), or let the recorder ask with hidden input. One run per UTC day.
  - **DESIGN.md:** an "Evals (#13)" subsection under "Testing (#8)", covering:
    - the cases and the four labels;
    - the code checks and the hard rule;
    - Claude's settings, the fallback and how unjudged verdicts are reported;
    - what each hash covers and leaves out (rulings 9 to 11), including the step-rule probes;
    - the recorder path, with the spike's findings (rulings 3 to 7) and the pinned bindings;
    - which failures discard a sample (ruling 16), and why signal checks are held until the reply (ruling 25);
    - the ledger and budget;
    - the public-recording allowlist and scan;
    - the CI replay;
    - the thresholds, with their reasons (filled in at step M7).
  - **DESIGN.md "Requirements coverage":** add the eval to the LLM line if that section lists one.
  - **DESIGN.md "Workers AI is faked":** replace "the real model is checked by hand on the deployed app, as written up above" with a pointer to "Evals (#13)" (`npm run record:evals` and the Live evals workflow). Its "Script tests" bullet also names `scripts/chat-eval/options.test.mjs`.
  - **REFERENCE.md:**
    - Scripts table: `npm run record:evals` with its flags, and that it spends neurons and Claude tokens.
    - Tests: the chat eval replay.
    - The `npm run test:scripts` row and the Tests table's scripts row also name `scripts/chat-eval/options.test.mjs`.
    - Project layout: `src/worker/llm/chat-eval/` and `scripts/chat-eval/`.
  - **`chat-eval/README.md`:** a few lines on the files, how to add a case, and that labels, calls and criteria cost nothing to fix but a changed prompt needs a live re-record.
- [ ] **Step 4: Final check.**
  - `npm run typecheck` and `npm run build` exit 0.
  - `npm test`: only `chat-eval.test.ts` fails, with the stale message.
  - `npm run judge:cases`, then the `git diff --exit-code` on `cases.json` and `suspect-lists.json`: no diff.
  - `git status --short` is empty.
- [ ] **Step 5: Commit.** Subject: `Document the chat eval`. Don't push: the main session takes it from here.

---

## Main-session and user steps (not for an implementer subagent)

Every step here is for the main session and the user only. Each spends money or uses the user's accounts, so the main session asks before starting runs or downloading artifacts.

- [ ] **M0 (user, after 2a merges): create the environment.** Create `live-evals` and its three secrets as README.md (Live evals) describes, if that isn't done yet.
  - Optional: start Live evals from `main` with `branch: main` and `mode: smoke`. Preflight should pass. After approval, the record job should stop at "Missing script: record:evals". That proves the protection and the secret check, and it spends nothing.
- [ ] **M1 (main session): review, then push.** Run the adversarial review of 2b's code (independent reviewers, fixes, re-review) before any live run. A finding that changes what the model receives is cheapest to fix now. Note the head after the fixes (`git rev-parse HEAD`) as M7b's base. Then push `claude/evals-13-harness` without opening the pull request, so the Live evals workflow can check it out. No CI runs on this push (`ci.yml` runs on pull requests and on pushes to `main`). The local `npm test` already shows the expected missing-recording failure (Task 11 Step 4), and CI shows it once M8 opens the pull request, unless the recording is complete by then.
- [ ] **M2 (user approves; the main session may start it with `gh workflow run live-evals.yml -f branch=claude/evals-13-harness -f mode=smoke` on the user's OK): day 1 smoke run.**
  - Download the `chat-eval-recording` artifact into the scratchpad with `gh run download`.
  - Check:
    - there is one sample, with `neurons > 0` and `estimatedCalls` 0;
    - its verdict is `judged` by `claude-opus-5-5`;
    - nothing was discarded as `blocked-request` or `unexpected-model-call`;
    - the summary rendered.
  - If the judge stage stopped on fallbacks with structured outputs, set `CLAUDE_JUDGE.fallbacks` to `null`, add a DESIGN.md note, commit (`Refs #13`), push, and run smoke again. That re-run is judge-only, because the sample is still current.
  - Copy `recording.json` into the worktree and run `npx vitest run --project unit src/worker/llm/chat-eval`. Expected: every test passes except `chat-eval.test.ts`. Until the recording is complete, it fails with the stale message naming the cases still missing. On the day it completes, it fails with the hard-rule message (a model result: commit it and handle it in M6) or with the null-threshold message (M7). Any other failure means don't commit, and report it: an "invalid format" error, a credential-scan hit, or a failure in another test file. Then commit it with `git add -- src/worker/llm/chat-eval/recording.json` and the subject `Record the chat eval (day 1 smoke)`, and push.
- [ ] **M3 (user approves): day 1 full run.** Mode `full`, with `budget: 5000` (a second run on the same day, on purpose). Download, check (with M2's expected test result) and commit (`Record the chat eval (day 1)`), then push.
- [ ] **M4 (user approves, one per UTC day): days 2 and 3.** Full runs with no budget input. Check each artifact as in M2 and commit it before the next run, so the ledger and finished samples carry over. Continue until the replay reports no missing or stale samples.
- [ ] **M5 (optional, user's own terminal or skipped): effort comparison.** `npm run record:evals -- --compare-effort medium`, with `ANTHROPIC_API_KEY` set for that session only. Switch `CLAUDE_JUDGE.effort` to `"medium"` only if every criterion agrees in at least 31 of 32 samples and the user agrees. The switch re-judges everything at about $1 to $2. Record the result in DESIGN.md either way.
- [ ] **M6 (main session): read the first full report** (the replay's table, or the job summary). Check every hard-rule failure and every `calls` failure. A wrong label or expected call is fixed in `cases.json` for free. A real prompt problem is reported to the user before anything else.
- [ ] **M7 (main session with the user): set the thresholds.**
  - For each share, propose `min` as the observed share minus one sample's worth (1/32 for sample checks; one verdict for `criteria` and `judged`), rounded down to two decimals and never above the observed share.
  - Show the user the table and the failing samples. If a share looks too low to accept, ask whether to change the prompt first (a re-record) or accept it as the baseline.
  - Write the values with their reasons in `thresholds.ts` and DESIGN.md, and commit (`Set the chat eval's pass thresholds from the first recording`).
  - Expected: `npm test` passes and CI is green.
- [ ] **M7b (main session): re-review what changed since M1.** An independent adversarial review of `git diff <M1 head>..HEAD -- ":!src/worker/llm/chat-eval/recording.json"`. It checks every label or expected-call change in `cases.json` (each must follow from the rubric, never from a sample's output), the thresholds and their reasons, and any `CLAUDE_JUDGE` change. Fix the findings and re-review before M8. The Claude review on GitHub sees only the final diff, where `cases.json` is a new file, so it can't tell that a label changed after the samples were seen.
- [ ] **M8 (main session): open pull request 2b,** with the recording days and the thresholds in the description. Then CI, the Claude review on GitHub, and merge under the user's standing rule. Pull request 3 starts from origin/main afterwards.

## Produces for later pull requests

- **Constants for hashing:**
  - `TOOL_TEXT` holds every record tool's strings, and `fillText`.
  - `CHAT_TURN` (with `stepRules`) and `finalStep` in `src/worker/llm/chat-turn.ts`.
  - `CHAT_PROMPT_OPENING`, `RECORD_HEADING` and `renderedRecord` in `prompt.ts`.
  - `askedIn` (exported) and `DAILY_QUOTA_PATTERN` in `model.ts`.
- **Gateway options are not hashed:** `turnInputs` holds no gateway field, and pull request 3 must keep it that way.
- **Forwarder:** `scripts/chat-eval/workers-ai.ts` `createWorkersAI(options)`, with options `{ accountId, token, dry, dryFault?, onCall, onError }`. `onError(sampleKey, model, status, kind)` replaced an `onQuota` callback: a caller with nothing to record passes `onError: () => {}`.
  - It gets `x-eval-sample: <caseId>#<index>` and `x-eval-gateway: <JSON of the call's gateway options>` from the stand-in.
  - Every non-success answer, the gateway's included, goes through `workersAIFailure` and `onError`, so a failed call discards its sample.
  - Pull request 3 keeps the REST `/ai/run/{model}` URL and adds `cf-aig-*` headers (`cf-aig-gateway-id: incident-guide`, the run id and case id as metadata, the cache skipped). It adds no host, and workerd keeps no outbound access.
- **Recorder:**
  - `npm run record:evals` with `--samples`, `--budget` (or `EVALS_BUDGET`), `--only`, `--limit`, `--dry` and `--compare-effort`.
  - The recording is `src/worker/llm/chat-eval/recording.json`; the report is `eval-output/chat-eval-report.md`.
- **Workflow:** `Live evals` (`.github/workflows/live-evals.yml`), with inputs `branch`, `mode` and `budget`, artifact `chat-eval-recording`, environment `live-evals`, and secrets `EVALS_CF_AI_TOKEN`, `EVALS_CF_ACCOUNT_ID` and `EVALS_ANTHROPIC_API_KEY`.
- **Replay:** `chat-eval.test.ts` fails on a stale or missing sample. A pull request that changes the prompt, tools, `TOOL_TEXT`, `CHAT_TURN` or the model ids needs a re-record. Pull request 3's gateway change does not.
