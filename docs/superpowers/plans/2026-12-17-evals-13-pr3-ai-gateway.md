# AI Gateway (#13, pull request 3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every model call the app makes goes through one named AI Gateway, `incident-guide`. Each call is tagged with the prompt it serves, keeps its request and response bodies out of the gateway's logs, and skips the cache. The eval recorder's live calls go through the same gateway without making the recording stale (design goal 8).

**Architecture:**
- **One helper.** `src/worker/llm/gateway.ts` decides every call's gateway options.
  - `gatewayFor(prompt)` gives the binding options: the gateway id, `skipCache`, `metadata: { prompt }`, and the `cf-aig-collect-log-payload: false` extra header.
  - `gatewayModel` builds an AI SDK model with those options. Chat turns, the record judge, the Workflow prompts, change reasons and Slack extraction use it.
  - `embed` passes `gatewayFor("embeddings")` straight to `env.AI.run`.
  - `gatewayProblem` checks a call's options against `gatewayFor`. The tests use it, and so does the eval forwarder.
- **Three checks.**
  - A unit test runs each call path once.
  - A boundary test reads the source.
  - The Workers test fake fails any test that makes a model call whose options `gatewayProblem` refuses.
- **The eval path.** The stand-in passes the app's options on in `x-eval-gateway`. The forwarder turns them into `cf-aig-*` headers on the REST call it already makes, and adds `evalRun` and `evalCase`. `turnInputs` never sees any of this.
- **The canary.** `npm run canary:gateway` sends one request per call path through Wrangler's remote AI binding. The user then checks the gateway's log before the merge. `--missing-gateway` first records the error a gateway that doesn't exist gives, so the chat's message for it is tested against the real shape. Everything the canary prints goes through one redactor.

**Tech Stack:**
- TypeScript, Agents SDK 0.34.1 (`createAI` from `agents/models/ai-sdk`) and AI SDK 7.
- Vitest 5.1.2 projects `unit` and `workers` (`@cloudflare/vitest-plugin` 1.10.2). Vitest's `onTestFinished` is exported by 5.1.2.
- Wrangler 4.170 (`getPlatformProxy`), and node:test for the `.mjs` scripts.
- No Anthropic API is used or changed here: the Claude judge stays off the gateway.

**Spec:** `docs/superpowers/specs/2026-12-17-evals-gateway-operating-design.md` (goal 8; "What the user does"; anti-goals). The earlier plans are `docs/superpowers/plans/2026-12-17-evals-13-pr1-severity-rubric.md` and `…-pr2-eval-harness.md`. Their names are used here exactly.

**Checked on 2026-12-17:**
- **Gateway creation** (`ai-gateway/configuration/manage-gateway/`):
  - "Auto-creation only applies to the gateway ID `default`. Using any other gateway ID requires creating the gateway first."
  - In the dashboard: **AI** > **AI Gateway** > **Create Gateway**. Enter a **Gateway name** (at most 64 characters), choose **Workers AI Billing** (Standard billing), then **Create**.
  - The auto-created `default` gateway has authentication on, log collection on and caching off (TTL 0).
- **Authentication** (`ai-gateway/configuration/authentication/`):
  - "Authentication is already required for new gateways", and it can't be turned off again.
  - Requests made through bindings are "pre-authenticated".
  - The REST API (`/ai/run`) takes the standard `Authorization` header. `gateway.ai.cloudflare.com` needs `cf-aig-authorization`.
  - "The `AI Gateway Read`, `Run`, and `Edit` permissions cannot be restricted to a single gateway".
- **REST API** (`ai-gateway/usage/rest-api/`):
  - "All `/accounts/{account_id}/ai/*` endpoints require the Workers AI permission."
  - To call a Workers AI model through a gateway, send the `cf-aig-gateway-id` header. The model-in-path endpoint `…/ai/run/@cf/…` "continues to work".
  - Per-request headers: `cf-aig-skip-cache`, `cf-aig-collect-log`, `cf-aig-collect-log-payload` and `cf-aig-metadata` (a JSON string).
  - The page doesn't show the synchronous response body of `…/ai/run/{model}` when it goes through a gateway. The `--rest` canary checks that the forwarder still finds the `{ success, result }` envelope it counts neurons from.
- **Logging** (`ai-gateway/observability/logging/`):
  - "Logs are enabled by default for each gateway."
  - `cf-aig-collect-log-payload: false`: "Payload storage is skipped. Metadata-only log entries are still saved."
  - `cf-aig-collect-log: false` stores no log entry at all.
  - Retention depends on when the account's first gateway was made. If it was made on or after 2026-09-24, logs follow Workers Logs retention, which is 7 days at most. Older accounts use Legacy Logs, which "persists stored logs until you delete them" (Logs tab > **Delete logs**).
- **Binding** (`ai-gateway/integrations/worker-binding-methods/`, `worker-configuration.d.ts`):
  - The `gateway` option takes `id`, `skipCache`, `cacheTtl`, `cacheKey`, `collectLog` and `metadata`. `AiOptions` also has `extraHeaders?: object`.
  - The binding docs don't say whether extra `cf-aig-*` headers are forwarded. The canary checks it.
- **Custom metadata:** at most 10 entries per request and 12 KB. Values may be strings, numbers or booleans.
- **Agents SDK 0.34.1** (`node_modules/agents/dist/settings-*.js`, `images-*.js`):
  - `resolveOptions` sets `gateway.id` to `"default"` when nothing names one. That is how the chat turns, the judge, the Workflow prompts, change reasons and Slack extraction reach the `default` gateway today.
  - `bindingTransport.run` calls `binding.run(model, input, { extraHeaders, gateway, returnRawResponse: true, signal })`. A per-model `headers` option ends up in `extraHeaders`.
  - The AI SDK adds its own `user-agent` to every language-model call's headers. Checked with a fake binding: `generateText` through `createAI` with the payload header hands the binding `extraHeaders: { "user-agent": "ai/7.0.187", "cf-aig-collect-log-payload": "false" }`. So `extraHeaders` always holds more than the app's header.
  - `gatewayHeaders()` shows that every gateway option has a `cf-aig-*` header twin (`cf-aig-metadata`, `cf-aig-cache-ttl`, `cf-aig-collect-log`, …). One placed in `extraHeaders` would set the option around the `gateway` object.
  - **Errors** (`images-*.js`):
    - A thrown binding error with no known Workers AI code becomes `code: "unknown"` with no status (`normalizeThrownError`). `model.ts`'s `isTransient` retries exactly that twice.
    - A raw error response is classified by status first (`classifyStatus`: 401/403 `auth`, 429 `rate-limit`, 404 `not-found`, 400/422 `bad-request`, 5xx `provider-error`). Only after that does an `AiGatewayError` envelope give `gateway-error`.
    - The SDK documents the gateway's own failures ("no such gateway") as `{ success: false, error: [{ code, message }] }`, named `AiGatewayError`. Its helper `isGatewayErrorEnvelope` isn't exported from `agents/models/ai-sdk`.
    - What a missing gateway returns through the binding isn't documented. Step M2's probe records it.
  - The SDK's embedding input is `{ text }` with no `pooling`. `embed` calls `env.AI.run` itself with no third argument, so it reaches no gateway today.
- **Wrangler `getPlatformProxy`:** `remoteBindings` defaults to `true`. That gives the same remote bindings `wrangler dev` uses.
  - Wrangler's API errors name the request path (`A request to the Cloudflare API (${resource}) failed.`), and an account's paths start `/accounts/<account id>/`.
  - `WRANGLER_LOG=none` silences Wrangler's own logger (levels `none`, `error`, `warn`, `info`, `log`, `debug`).

## Global Constraints

- **One helper:** "A named gateway, `incident-guide`, instead of the SDK's implicit `default`. It is set once, in one helper that every model call the app makes goes through: chat turns, the Gemma record judge, the Workflow prompts, change reasons, Slack extraction, and embeddings."
- **Tags:** "Each call is tagged with the prompt it serves (chat, judge, title, analysis, actions, reasons, slack, embeddings)". "The workspace id never goes into gateway metadata, since it works as the workspace's access secret."
- **Bodies out of the logs:** "The `cf-aig-collect-log-payload: false` header has to be passed as extra headers on every call". "If the header doesn't take effect, every call sets `collectLog: false` instead." "Logging bodies is never the fallback."
- "Caching stays off: chat prompts carry the live record, so cached answers would be wrong or would rarely hit."
- **Evals:** "the recorder's stand-in sends calls to the gateway's Workers AI endpoint. It turns the app's gateway options into `cf-aig-*` headers and adds the run id and case id as metadata, with the cache skipped." "Gateway options are not hashed: routing doesn't change what the model says." The Claude judge is "Not through AI Gateway".
- **Anti-goals:** "Gateway logs that hold incident text or names." "A credential, account id or workspace id in the recording, an artifact, a job summary or gateway metadata." "Pull-request CI that calls a model or holds a credential."
- **The recording stays current.** A stale recording fails CI. This pull request must leave `src/worker/llm/chat-eval/recording.json`, `turnInputs`, `judgeFingerprint()` and the judge eval's files unchanged, and `npm test` must pass with no re-record.
- **What implementers may not do:**
  - Read `.dev.vars` or any credentials file, or print a token or account id.
  - Make model calls: no `npm run record:*` without `--dry`, no `npm run canary:gateway` without `--dry`, no wrangler command that reaches the account. Live steps are main-session and user steps.
  - Edit `PROMPTS.md`, or change `.github/workflows/*.yml` or `wrangler.jsonc`.
- **Git:**
  - Work only in `C:\Users\jason\Desktop\LLM Projects\Cloudflare agents\.worktrees\evals-13-gateway`, on `claude/evals-13-gateway`.
  - Commit named paths only: `git add -- <paths>`, then `git commit -m "<subject>" -m "Refs #13" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" -- <paths>`.
  - Never `git commit -a`, never stash, never switch branches.
  - Update `docs/DESIGN.md` and `README.md` where behaviour changes.

## Review Focus

1. **The gateway doesn't exist.** This happens on a fresh deploy, in `npm run dev` or in `record:judge` on an account without `incident-guide`, because auto-creation covers only `default`. The chat should say the gateway may be missing and point to the README, instead of "the model isn't available" or "Workers AI couldn't produce a reply". The binding's error for it may arrive as `not-found`, `bad-request`, `gateway-error` or a thrown `unknown` (see "Checked on"). Task 2 maps all of them by the gateway's envelope. Step M2's probe records the real shape, and M4 adds it as a test row.
2. **A model call added later that skips the helper.** That means a new `createAI`, or an `env.AI.run` without `gatewayFor`. It includes calls whose errors the code swallows: `writeTitle` and change reasons fall back quietly. Tasks 2 (boundary test) and 3 (the fake fails the test at its end, even when the code under test caught the error).
3. **Identifying data in gateway metadata,** such as a workspace id, incident id or name added "for analytics". `gatewayProblem` allows only `prompt` in `metadata`, and refuses any `cf-aig-*` extra header other than the payload one, so `cf-aig-metadata` can't carry it either. The fake applies that check to every call in the Workers suite. Tasks 1 and 3.
4. **App options in an unexpected shape at the eval forwarder:** none at all (a call that bypassed the helper), the `default` gateway, a stray `cf-aig-*` header, or a tag that doesn't fit the model (a Slack prompt taken for a chat turn). The forwarder answers 400 without spending anything, and copies only the payload header from the app's extra headers. Task 4.
5. **A cached answer to a prompt that carries the live record.** This could happen if someone turns caching on in the gateway's settings, or passes `cf-aig-cache-ttl` as an extra header. Every call sends `skipCache: true`, `gatewayProblem` refuses the header, and the forwarder always sends `cf-aig-skip-cache: true`. Tasks 1 and 4.

## Rulings

1. **The helper's shape.** `gatewayFor` is the one source. It has two users:
   - `gatewayModel`, for AI SDK models, which take gateway options and `headers` per model.
   - `embed`, which keeps calling `env.AI.run` directly. The SDK's embedding path drops `pooling: "cls"`, and changing the pooling would change new vectors against the ones `TeamAgent` already stores.
2. **Options are set per model, not on the provider,** because the tag differs per call path and `headers` is only a per-model or per-call option.
3. **`skipCache: true` on every call,** not just a gateway with caching off. Then a dashboard change can't serve a stored answer.
4. **Metadata is exactly `{ prompt }` in the app.** `gatewayProblem` refuses any other key.
   - It also refuses any `extraHeaders` key starting `cf-aig-` (any case) other than `cf-aig-collect-log-payload`. Each gateway option has a header twin, so `cf-aig-metadata` or `cf-aig-cache-ttl` there would get around the `gateway` check.
   - Other extra headers pass. The AI SDK adds `user-agent` to every call, and the gateway reads only `cf-aig-*`.
   - Keys for eval and canary traffic are added outside the Worker: the eval forwarder adds `evalRun` and `evalCase`, the judge recorder adds `evalRun`, and the canary adds `canary`.
   - That keeps those calls separable in the gateway's analytics.
5. **The logging fallback is one constant,** `GATEWAY_LOGGING: "metadata-only" | "off"`, and the canary decides which it is.
   - In `"off"` mode every call also sends `collectLog: false`.
   - The payload header is sent in both modes, so the "carries the header" check holds either way.
   - Every test that depends on the mode passes it explicitly. Only `expect(GATEWAY_LOGGING).toBe("metadata-only")` pins the default, so switching to `"off"` in M4 changes the constant and that one line.
   - Text the code prints names no mode-specific place. The report line says "the evalRun metadata in incident-guide", not "its log". The canary's closing line follows `GATEWAY_LOGGING`, because M4 runs it again in `"off"` mode.
6. **`chatModel(env, prompt)` takes the tag.**
   - Llama paths: `chat`, `title`, `analysis`, `actions`, `reasons` and `slack`.
   - The six model-calling functions narrow `env` to `Pick<Env, "AI">`, as `askJudge` already does, so one path table can call them with a fake binding. If one of them reads another binding, keep its `Env` and cast in the table.
7. **The fake checks every call** in the `workers` project and fails the test through `onTestFinished`. A missing gateway inside `writeTitle` or change reasons would otherwise be swallowed by their fallbacks.
8. **Eval calls use the REST endpoint the forwarder already calls,** `https://api.cloudflare.com/client/v4/accounts/{id}/ai/run/{model}`, with `cf-aig-gateway-id: incident-guide`. They don't use `gateway.ai.cloudflare.com/v1/{account}/incident-guide/workers-ai/{model}` as pull request 2's handoff said. The reasons:
   - New gateways always require authentication. That host would then need `cf-aig-authorization` with an AI Gateway Run token, and such a token reaches every gateway in the account.
   - The REST path authenticates with the Workers AI permission `EVALS_CF_AI_TOKEN` already has.
   - It needs no new allowed host, and it is the same URL the forwarder already unwraps with `{ success, result }`.
   - The docs don't show that body when the call goes through a gateway. If it changed, the forwarder would pass it on with status 200 and `onCall` wouldn't fire, so the ledger would undercount. The `--rest` canary therefore fails unless `onCall` fired once with real usage, and step M5 is required before the first Live evals run after the merge, unless that run is a smoke run M8 checks.

   So the design's "AI Gateway Run only if the gateway is made to require authentication" is still not needed. If the REST path turns out to refuse the eval token (step M5), the fallback is adding AI Gateway Run, never Read or Edit.
9. **Run id:** `gh-<GITHUB_RUN_ID>-<GITHUB_RUN_ATTEMPT or 1>` when `GITHUB_RUN_ID` is all digits, and `local-<YYYYMMDDTHHMMSSZ>` otherwise. One id per `record:evals` run. It is printed, and it goes in the report (and so the job summary). The GitHub run id is public and is not a credential.
10. **Eval metadata** is `{ prompt, evalRun, evalCase }` in that order. The case id is used, not the sample key, as the design says. The forwarder checks the app's options with `gatewayProblem` against the model's live tag (`CHAT_MODEL` gives `chat`, `JUDGE_MODEL` gives `judge`). A mismatch answers 400 with no network call, also in dry mode, so a dry run catches it.
11. **The canary uses `getPlatformProxy`,** the remote-binding path `record:judge` already uses, through the production functions.
    - It sends one request per path, using canary text only. No incident data is involved, and it costs a few hundred neurons.
    - Clicking through `npm run dev` would reach the judge, Slack and change reasons only if Llama happened to make those calls.
    - The chat path sends a non-streamed request, as `record:judge` does through the same proxy. The gateway reads the header from the request either way.
12. **`record:judge` now goes through `incident-guide` too,** because it calls `askJudge`. It adds `evalRun` metadata, and it needs the gateway to exist.
13. **The gateway id is a code constant,** not a `wrangler.jsonc` var. The design names one gateway, and a var could let the deployed id drift from what the tests check.
14. **A missing gateway gets its own chat message** (Review Focus 1). What the binding returns for one isn't documented, and the SDK can turn it into several codes ("Checked on"). So the mapping keys on the gateway's own envelope as well as on the code:
    - `gatewayRefused(error)` is true for code `not-found` or `gateway-error`;
    - or when `data`, or `responseBody` parsed as JSON, is an object named `AiGatewayError`, or has `success: false` with an `error` array (singular; Workers AI's own envelope uses `errors`);
    - or when the message matches `/\bgateway\b/i` but not `/bad gateway|gateway time-?out/i`, which are transient upstream errors.

    `describeChatError` checks it after `rate-limit` and `auth`, so the allowance and sign-in messages win. A missing gateway that arrives as a thrown `unknown` is still retried twice first. That should cost no neurons, since the gateway refuses before any inference; the probe shows whether it does. The real shape is pinned before the merge: M2 runs `canary:gateway -- --missing-gateway`, which names `incident-guide-missing-<stamp>`, an id that doesn't exist and that Cloudflare won't create, since only `default` is auto-created. M4 adds that shape as a `model.test.ts` row.
15. **Nothing the canary prints can hold an account id or token.**
    - Every string it prints, and every error it throws, goes through one redactor. The redactor replaces the exact `EVALS_CF_*` values with `<secret>` and any 32-hex run with `<account>`.
    - A `CloudflareAIError` is described by its code and status, not its raw message.
    - `getPlatformProxy` and `dispose` sit inside the same catch.
    - The child runs with `WRANGLER_LOG=none`, so Wrangler's own logger, whose API errors name `/accounts/<id>/…`, prints nothing.
    - Thrown errors carry no `cause`, so Vitest can't print an unredacted one.
16. **Tests that read source files live in their own file,** `src/worker/llm/gateway-boundary.test.ts`. That file is excluded from `tsconfig.worker.json` (and so from `test/tsconfig.json`, which inherits the exclude) and included in `tsconfig.node.json`, because the worker configs have no Node types: a `node:fs` import there fails `tsc -b` with TS2591 (checked against `tsconfig.worker.json`). 2b solves the same problem by putting its source checks in `src/worker/llm/chat-eval/source-checks.test.ts`, which `chat-eval/`'s Node config already covers. This file is gateway code, not eval code, so it keeps its own exclude rather than moving there.

## File Structure

| File | Responsibility |
|---|---|
| `src/worker/llm/gateway.ts` (+ `gateway.test.ts`, new) | `GATEWAY_ID`, `PROMPT_TAGS`, `gatewayFor`, `gatewayModel`, `gatewayProblem` |
| `src/worker/llm/gateway-boundary.test.ts` (new), `tsconfig.worker.json`, `tsconfig.node.json` | The boundary test, which reads source files, typechecked as Node code (ruling 16) |
| `src/worker/llm/gateway-paths.ts` (new) | One request per call path through the production functions, plus the fake answers for them, for the unit test and the canary |
| `src/worker/llm/model.ts`, `judge.ts`, `embeddings.ts`, `workflow-prompts.ts`, `change-reasons.ts`, `slack-extraction.ts`, `src/worker/agents/incident-agent.ts` | Each call goes through the helper with its tag; `gatewayRefused` for the missing-gateway message |
| `test/fake-ai.ts`, `test/gateway.test.ts` (new) | The fake refuses calls outside the gateway |
| `src/worker/llm/chat-eval/sample.ts`, `gateway-headers.ts` (new), `score.ts` (+ tests) | `x-eval-gateway` out of workerd, `cf-aig-*` headers in Node, and the report's run line |
| `scripts/chat-eval/live/stand-in.ts`, `live/path.live.ts`, `workers-ai.ts`, `options.mjs` (+ test), `record-evals.mjs`, `vitest.live.config.ts`, `judge.record.ts` | The eval path through the gateway |
| `scripts/remote-ai.ts`, `scripts/redact.ts` (new), `scripts/judge-eval/judge.record.ts` | `plainAI`, moved and given extra metadata; the redactor for everything the canary prints and every error the judge recorder saves |
| `scripts/gateway-canary/run-canary.mjs`, `vitest.canary.config.ts`, `canary.record.ts` (new), `package.json`, `tsconfig.node.json` | `npm run canary:gateway` |
| `docs/DESIGN.md`, `README.md`, `docs/REFERENCE.md`, `src/worker/llm/chat-eval/README.md` | Docs |

---

### Task 0: Baseline

- [ ] After pull request 2b merges, in the main checkout run `git fetch origin`, then `git worktree add -b claude/evals-13-gateway "C:\Users\jason\Desktop\LLM Projects\Cloudflare agents\.worktrees\evals-13-gateway" origin/main`. Work only there. Run `npm ci`.
- [ ] Run `npm run typecheck` and `npm test`. Expected: both pass, `chat-eval.test.ts` included. Note the Vitest and node:test counts. Also run `npx vitest run --project workers --project workers-cloudflare` and note its count on its own: Task 3 Step 4 compares against it.
  - If the chat eval replay fails as stale or incomplete, stop and report. This pull request's own check, that the recording stays current, means nothing without a current recording to start from.
- [ ] **Read what 2b built, and confirm the names this plan consumes:**
  - `createWorkersAI`'s options, and how it reads `x-eval-sample` and `x-eval-gateway`;
  - what `installStandIn` and `path.live.ts` check (d) send as `x-eval-gateway`;
  - `parseRecorderArgs`, `resolveCredentials` and `createPrompter`;
  - how `record-evals.mjs` builds `EVALS_OPTIONS`;
  - `markdownReport`'s parameters, and `turnInputs`;
  - how 2b's source checks read `tools.ts` and still typecheck (planned as `src/worker/llm/chat-eval/source-checks.test.ts`, under `tsconfig.node.json`). Ruling 16 keeps its own exclude.

  Where 2b's name or pattern differs, use 2b's and say so in the final report.
- [ ] **Confirm the SDK path.** Re-read `bindingTransport.run` in `node_modules/agents/dist/images-*.js` and `resolveOptions` in `settings-*.js`. Expected: a per-model `headers` option reaches `binding.run`'s `extraHeaders`, beside the AI SDK's own `user-agent`, and `gateway` arrives as an object with `id`, `skipCache` and `metadata`. If not, stop and report.

### Task 1: The gateway helper

**Files:** Create `src/worker/llm/gateway.ts` and `src/worker/llm/gateway.test.ts`.

**Interfaces:**
- Produces, in `gateway.ts`:
  - `GATEWAY_ID = "incident-guide"`.
  - `PROMPT_TAGS = ["chat", "judge", "title", "analysis", "actions", "reasons", "slack", "embeddings"] as const`, with `type PromptTag = (typeof PROMPT_TAGS)[number]`.
  - `type ChatPrompt = Exclude<PromptTag, "judge" | "embeddings">`.
  - `BODY_LOG_HEADER = "cf-aig-collect-log-payload"`.
  - `type GatewayLogging = "metadata-only" | "off"`, and `GATEWAY_LOGGING: GatewayLogging = "metadata-only"`.
  - `type GatewayCall = { gateway: { id: string; skipCache: true; metadata: { prompt: PromptTag }; collectLog?: false }; extraHeaders: Record<string, string> }`.
  - `gatewayFor(prompt: PromptTag, logging: GatewayLogging = GATEWAY_LOGGING): GatewayCall`. Every call gets a fresh object.
  - `gatewayModel(env: Pick<Env, "AI">, model: CloudflareLanguageModelId, prompt: PromptTag)`. It returns `createAI({ binding: env.AI })(model, { gateway: call.gateway, headers: call.extraHeaders })`, with the return type inferred.
  - `gatewayProblem(options: unknown, prompt: PromptTag, logging: GatewayLogging = GATEWAY_LOGGING): string | null`.
    - It returns the first problem in this order: `"no gateway options"`; `"gateway <id>, not incident-guide"`; `"unexpected gateway option <key>"`; `"skipCache is not true"`; `"metadata has <keys joined by ', '>; only prompt is allowed"`; `"tagged <got>, not <want>"`; `"collectLog is not false"`; `"unexpected header <key, lowercased>"`; `"cf-aig-collect-log-payload is not false"`.
    - Otherwise it returns `null`.
    - The keys allowed in `gateway` are `id`, `skipCache`, `metadata`, and in `"off"` mode `collectLog`.
    - In `extraHeaders`, any key whose lowercase form starts with `cf-aig-` and isn't `cf-aig-collect-log-payload` is an unexpected header (ruling 4). Other keys, such as the AI SDK's `user-agent`, pass.
    - It ignores the binding's other options (`returnRawResponse`, `signal`).

- [ ] **Step 1: Write the failing tests** in `gateway.test.ts`. `completion(text)` is a helper defined in this test file for now; Task 2 moves it into `gateway-paths.ts` and imports it back. It builds the chat completion body that `change-reasons.test.ts`'s `fakeAI` returns: `choices[0].message.content` is `text`, plus `usage`. The SDK asks the binding for a raw response, so chat fakes return `Response.json(completion(text))`. Every test that depends on the logging mode names it (ruling 5). Only the first test pins the default. The `gatewayModel` test uses the default on both sides, so it holds in either mode.
```ts
describe("gatewayFor (#13)", () => {
  it("names one gateway and the eight prompts", () => {
    expect(GATEWAY_ID).toBe("incident-guide");
    expect(PROMPT_TAGS).toEqual(["chat", "judge", "title", "analysis", "actions", "reasons", "slack", "embeddings"]);
    expect(GATEWAY_LOGGING).toBe("metadata-only"); // the one line that pins the default; M4 may change it
  });
  it("tags the call, skips the cache and keeps bodies out of the log", () => {
    expect(gatewayFor("title", "metadata-only")).toEqual({
      gateway: { id: "incident-guide", skipCache: true, metadata: { prompt: "title" } },
      extraHeaders: { "cf-aig-collect-log-payload": "false" },
    });
  });
  it("turns logging off entirely in the fallback, and still sends the header", () => {
    expect(gatewayFor("chat", "off").gateway).toEqual({ id: "incident-guide", skipCache: true, metadata: { prompt: "chat" }, collectLog: false });
    expect(gatewayFor("chat", "off").extraHeaders).toEqual({ "cf-aig-collect-log-payload": "false" });
  });
});

describe("gatewayProblem (#13)", () => {
  const chat = gatewayFor("chat", "metadata-only");
  it.each(PROMPT_TAGS)("accepts %s's own options beside the binding's others and the SDK's user-agent", (tag) => {
    const own = gatewayFor(tag, "metadata-only");
    const options = { ...own, extraHeaders: { "user-agent": "ai/7.0.187", ...own.extraHeaders }, returnRawResponse: true, signal: new AbortController().signal };
    expect(gatewayProblem(options, tag, "metadata-only")).toBeNull();
  });
  it.each<[string, unknown, string]>([
    ["no options", undefined, "no gateway options"],
    ["the default gateway", { ...chat, gateway: { ...chat.gateway, id: "default" } }, "gateway default, not incident-guide"],
    ["a cache TTL", { ...chat, gateway: { ...chat.gateway, cacheTtl: 60 } }, "unexpected gateway option cacheTtl"],
    ["the cache on", { ...chat, gateway: { ...chat.gateway, skipCache: false } }, "skipCache is not true"],
    ["a workspace id in metadata", { ...chat, gateway: { ...chat.gateway, metadata: { prompt: "chat", workspace: "ws-1" } } }, "metadata has prompt, workspace; only prompt is allowed"],
    ["another prompt's tag", gatewayFor("title", "metadata-only"), "tagged title, not chat"],
    ["metadata sent as a header", { ...chat, extraHeaders: { ...chat.extraHeaders, "cf-aig-metadata": '{"workspace":"ws-1"}' } }, "unexpected header cf-aig-metadata"],
    ["a cache TTL sent as a header", { ...chat, extraHeaders: { ...chat.extraHeaders, "CF-AIG-Cache-TTL": "60" } }, "unexpected header cf-aig-cache-ttl"],
    ["no body header", { gateway: chat.gateway }, "cf-aig-collect-log-payload is not false"],
  ])("refuses %s", (_, options, problem) => expect(gatewayProblem(options, "chat", "metadata-only")).toBe(problem));
  it("wants collectLog false when logging is off", () => {
    expect(gatewayProblem(gatewayFor("chat", "metadata-only"), "chat", "off")).toBe("collectLog is not false");
    expect(gatewayProblem(gatewayFor("chat", "off"), "chat", "off")).toBeNull();
    expect(gatewayProblem(gatewayFor("chat", "off"), "chat", "metadata-only")).toBe("unexpected gateway option collectLog");
  });
});

describe("gatewayModel (#13)", () => {
  it("hands the binding the gateway options and the header", async () => {
    const run = vi.fn(async (_model: string, _input: unknown, _options?: unknown) => Response.json(completion("OK")));
    await generateText({ model: gatewayModel({ AI: { run } } as unknown as Pick<Env, "AI">, CHAT_MODEL, "chat"), prompt: "x" });
    const [model, , options] = run.mock.calls[0]!;
    expect(model).toBe(CHAT_MODEL);
    expect(gatewayProblem(options, "chat")).toBeNull();
    expect(options).toMatchObject({ returnRawResponse: true });
  });
});
```
- [ ] **Step 2: Run them.** `npx vitest run --project unit src/worker/llm/gateway.test.ts`. Expected: FAIL, because `gateway.ts` doesn't exist.
- [ ] **Step 3: Implement** `gateway.ts` as the Interfaces say. Its header comment says why each option is there, citing the design and the canary.
- [ ] **Step 4: Run them.** The same command. Expected: PASS. Then `npm run typecheck`. Expected: exit 0.
- [ ] **Step 5: Commit.** Paths: `src/worker/llm/gateway.ts src/worker/llm/gateway.test.ts`. Subject: `Add one helper for every model call's AI Gateway options`.

### Task 2: Every call path through the helper

**Files:**
- Create `src/worker/llm/gateway-paths.ts` and `src/worker/llm/gateway-boundary.test.ts`.
- Modify:
  - `src/worker/llm/model.ts`, `judge.ts`, `embeddings.ts`, `workflow-prompts.ts`, `change-reasons.ts`, `slack-extraction.ts`, `src/worker/agents/incident-agent.ts`;
  - the tests `src/worker/llm/gateway.test.ts`, `judge.test.ts`, `model.test.ts`, plus any unit test that calls `chatModel`;
  - `tsconfig.worker.json` (add `"src/worker/llm/gateway-boundary.test.ts"` to `exclude`) and `tsconfig.node.json` (add it to `include`), per ruling 16;
  - the docs `docs/DESIGN.md`, `README.md` and `docs/REFERENCE.md`.

**Interfaces:**
- Consumes `gatewayFor`, `gatewayModel`, `gatewayProblem`, `PROMPT_TAGS`, `GATEWAY_ID` and `ChatPrompt` (Task 1).
- Produces:
  - `chatModel(env: Pick<Env, "AI">, prompt: ChatPrompt)`: the same `wrapLanguageModel` around `gatewayModel(env, CHAT_MODEL, prompt)`.
  - `askJudge` uses `gatewayModel(env, JUDGE_MODELS[name], "judge")`. `judgeSettings` and `judgeFingerprint()` don't change.
  - `embed` calls `env.AI.run(EMBEDDING_MODEL, input, gatewayFor("embeddings"))`.
  - The tags:
    - `writeTitle` → `title`, `writeAnalysis` → `analysis` and `proposeActions` → `actions`;
    - `writeChangeReasons` → `reasons`;
    - `extractSlack` → `slack`;
    - the chat turn's `streamText` in `IncidentAgent` → `chat`.
  - These seven functions take `env: Pick<Env, "AI">` (ruling 6).
  - In `gateway-paths.ts`: `type GatewayPath = { tag: PromptTag; model: string; call(env: Pick<Env, "AI">): Promise<unknown> }` and `gatewayPaths(marker: string): GatewayPath[]`. It has one entry per tag, in `PROMPT_TAGS` order, and every text in it is `marker`. `model` is `EMBEDDING_MODEL` for `embeddings`, `JUDGE_MODEL` (from `judge.ts`) for `judge`, and `CHAT_MODEL` for the rest. The entries:
    - `chat`: `generateText({ model: chatModel(env, "chat"), instructions: "Reply with the single word OK.", prompt: marker, maxOutputTokens: 16 })`.
    - `judge`: `askJudge(env, { tool: "set_severity", change: "Set the severity to SEV2", message: marker, previousReply: "", context: [] })`.
    - `title`: `writeTitle(env, marker)`.
    - `analysis`: `writeAnalysis(env, incident, {})`.
    - `actions`: `proposeActions(env, incident, "## Summary\nNot recorded.")`.
    - `reasons`: `writeChangeReasons(env, incident, [change])`.
    - `slack`: `extractSlack(env, incident, [{ text: marker, at: "2026-12-17T10:00:00.000Z", mentioned: false, threadTs: "1" }])`.
    - `embeddings`: `embed(env, [marker])`.

    Here `incident` is `{ ...blankIncident("gateway-canary", new Date("2026-12-17T10:00:00Z")), title: marker }`. `change` is a `ChangeCandidate` with `repo: "acme/checkout"`, `kind: "pr"`, `ref: "PR #1"`, `title: marker`, `description: ""`, `url: "https://github.com/acme/checkout/pull/1"`, `at: "2026-12-17T09:00:00.000Z"` and `files: null`.
  - Also in `gateway-paths.ts`, so the unit test and the canary's dry mode share them:
    - `completion(text: string)`, moved from `gateway.test.ts`;
    - `pathAnswer(tag: PromptTag): unknown`, which builds a fresh answer on every call:
      - `embeddings`: `{ shape: [1, 3], data: [[1, 0, 0]] }`. It is a plain object, because `embed` reads `data` from the binding's result and asks for no raw response.
      - `judge`: `Response.json(completion(JSON.stringify({ statements: [], confidence: 100, reason: "fake" })))`;
      - `slack`: `Response.json(completion(JSON.stringify({ changes: [], replies: [] })))`;
      - anything else: `Response.json(completion("OK"))`.
  - In `model.ts`: `export const GATEWAY_MISSING_TEXT` = `` `The Guide couldn't reach Workers AI through the AI Gateway named incident-guide. Check that the gateway exists in this account (README, Deploy) and that ${CHAT_MODEL} is available.` ``, and `export function gatewayRefused(error: CloudflareAIError): boolean`, as ruling 14 defines it.
- Changes `describeChatError`. `rate-limit` and `auth` keep their cases. After them, `gatewayRefused(error)` gives `GATEWAY_MISSING_TEXT`. The old `not-found` case is removed, because `gatewayRefused` covers it. Every other `CloudflareAIError` keeps the default text. `isTransient` doesn't change.

- [ ] **Step 1: Write the failing tests.**
  - **`gateway.test.ts`, "every call path goes through incident-guide (#13)":**
    - `gatewayPaths("x").map((path) => path.tag)` equals `[...PROMPT_TAGS]`.
    - `it.each(gatewayPaths("gateway-test"))("$tag", …)` sets up `run = vi.fn(async (_model: string, _input: unknown, _options?: unknown) => pathAnswer(path.tag))` and awaits `path.call({ AI: { run } } as unknown as Pick<Env, "AI">)`. It expects `run` to have been called, and for every `[model, , options]` in `run.mock.calls`: `model` is `path.model` and `gatewayProblem(options, path.tag)` is `null`. This uses the default mode on purpose: it checks what the app sends.
  - **`gateway-boundary.test.ts`, "no model call skips the helper (#13)"** (Review Focus 2; its own file per ruling 16). It reads the `.ts` files under `src/worker/` with `readdirSync({ recursive: true })` and `readFileSync`:
    - in files that aren't `*.test.ts`, `/\bcreateAI\b/` matches only in `src/worker/llm/gateway.ts`;
    - in each of those files, the number of `/\bAI\.run\(/g` matches is at most the number of `/\bgatewayFor\(/g` matches (today only `embeddings.ts` has one);
    - across every `.ts` file, tests included and this file left out, only `gateway.test.ts` imports `gateway-paths`.
  - **`judge.test.ts`:** `judgeFingerprint()` doesn't contain `GATEWAY_ID` (the judge eval stays current).
  - **`model.test.ts`** (Review Focus 1). With `error(fields)` = `new CloudflareAIError({ message: "x", model: CHAT_MODEL, url: "workers-ai-binding", requestBodyValues: {}, ...fields })`:
    - `describeChatError(error(…))` is `GATEWAY_MISSING_TEXT`, which contains `"AI Gateway named incident-guide"` and `"README"`, for each of:
      - `{ code: "not-found", status: 404 }`;
      - `{ code: "gateway-error" }`;
      - `{ code: "bad-request", status: 400, data: { success: false, error: [{ code: 1, message: "x" }] } }` (the envelope the SDK documents);
      - `{ code: "bad-request", status: 400, responseBody: '{"name":"AiGatewayError","success":false,"error":[]}' }`;
      - `{ code: "unknown", message: "AiGatewayError: gateway not found" }`.
    - These are not the gateway text:
      - `{ code: "unknown", message: "502 Bad Gateway" }` and `{ code: "unknown", message: "Gateway Timeout" }` give the default "Workers AI couldn't produce a reply" text;
      - `{ code: "bad-request", status: 400, data: { success: false, errors: [{ code: 1, message: "x" }] } }` (Workers AI's own envelope) also gives the default text;
      - `{ code: "rate-limit", status: 429, message: "you have used up your daily free allocation of 10,000 neurons", data: { success: false, error: [{ code: 1, message: "x" }] } }` still gives the allowance text.
- [ ] **Step 2: Run them.** `npx vitest run --project unit src/worker/llm`. Expected: FAIL. `gateway-paths.ts` doesn't exist, and `createAI` is still used in `model.ts` and `judge.ts`.
- [ ] **Step 3: Implement** the Interfaces. `model.ts` no longer imports `createAI`. Update any existing unit test that calls `chatModel(env)` to pass a tag, with no other change. Move `completion` out of `gateway.test.ts` into `gateway-paths.ts`. Add the boundary test file to the two tsconfigs.
- [ ] **Step 4: Run them.** `npx vitest run --project unit`, then `npm run typecheck`. Expected: PASS and exit 0, with the judge eval replay still passing. `npx tsc -p tsconfig.node.json --listFilesOnly` lists `gateway-boundary.test.ts`, and `npx tsc -p test --listFilesOnly` doesn't.
- [ ] **Step 5: Docs.**
  - **DESIGN.md:** a new section, `## AI Gateway (#13)`, between "Memory (#6)" and "Testing (#8)". It covers:
    - how calls reached `default` before (the SDK's default id), and that embeddings reached no gateway;
    - the one helper and its eight tags;
    - why only `prompt` is allowed in metadata, and why other `cf-aig-*` extra headers are refused (ruling 4);
    - the payload header and the `"off"` fallback;
    - why caching is off;
    - that `incident-guide` must be created by hand (the doc quote above), and the chat's message when it is missing (ruling 14);
    - that the Claude judge stays off the gateway;
    - how the one-helper rule is enforced: the per-path unit test, the boundary test (`gateway-boundary.test.ts`), and the Workers fake, which fails any test whose model call lacks `incident-guide`'s options (Task 3).
  - **README.md:**
    - **"How it uses Cloudflare", LLM row:** add "Every model call goes through the AI Gateway `incident-guide`, tagged by the prompt it serves, with request and response bodies kept out of its logs", and add #13 to the row's issues.
    - **"Run it locally":** after `npx wrangler login`, say to create an AI Gateway named `incident-guide` once in the account (AI > AI Gateway > Create Gateway). Every model call goes through it, and Cloudflare creates only the `default` gateway by itself.
    - **"Deploy":** the first deploy doesn't create the gateway, so create it first.
  - **REFERENCE.md:** in the project layout's `src/worker/llm/` row, add "the AI Gateway helper (`gateway.ts`)".
- [ ] **Step 6: Commit.** Paths: every file in this task's **Files**. Subject: `Send every model call through the incident-guide AI Gateway with its prompt's tag`.

### Task 3: The Workers fake refuses calls outside the gateway

**Files:** Modify `test/fake-ai.ts` and `docs/DESIGN.md`. Create `test/gateway.test.ts`.

**Interfaces:**
- Consumes `gatewayProblem`, `gatewayFor`, `GATEWAY_ID`, `PromptTag` and `CHAT_PROMPT_OPENING`.
- Produces, in `test/fake-ai.ts`:
  - `expectedPrompt(model: string, input: unknown): PromptTag | null`:
    - `EMBEDDING_MODEL` → `embeddings`, `JUDGE_MODEL` → `judge`;
    - for `CHAT_MODEL`, by the start of the system prompt:
      - `"You name production incidents"` → `title`;
      - `"You write blameless incident postmortems"` → `analysis`;
      - `"You turn a postmortem into follow-up work"` → `actions`;
      - `"You explain recent code changes"` → `reasons`;
      - `CHAT_PROMPT_OPENING` → `chat`;
      - `"You are Incident Guide, an AI teammate for the team running"` → `slack`;
    - anything else → `null`.
  - `fakeWorkersAI(...)`'s spy now takes `(model, input, options)` and checks the call before answering.
    - With no expected prompt, the problem is `"no known prompt"`. Otherwise it is `gatewayProblem(options, expected)`.
    - A problem pushes `` `${model}: ${problem}` `` onto `offGateway` and throws `` `Model call outside the ${GATEWAY_ID} gateway: ${model}: ${problem}` ``.
    - `fakeWorkersAI` registers `onTestFinished`, which throws the same prefix with every `offGateway` entry while the list isn't empty.
    - The returned object gains `offGateway: string[]`.

- [ ] **Step 1: Write the failing tests** in `test/gateway.test.ts` (workers project), with `afterEach(() => vi.restoreAllMocks())`.
  - **`"refuses a model call outside the gateway, even one the code would swallow"`** (Review Focus 2).
    - With `const ai = fakeWorkersAI()`, call `env.AI.run` (cast to take a third argument) with `EMBEDDING_MODEL` and `{ text: ["x"] }`, three ways: with no options, with `{ gateway: { id: "default" } }`, and with `gatewayFor("title")`.
    - Each rejects with an error containing `"incident-guide"`. The third contains `"tagged title, not embeddings"`.
    - Then `ai.offGateway` has length 3, and the test empties it with `ai.offGateway.length = 0` (the test expected those calls).
  - **`"tags a chat turn, the judge it asks and the opening Workflow"`.**
    - `fakeWorkersAI([{ calls: [{ name: "set_severity", args: { severity: "SEV2" } }] }, { text: "Noted." }])`.
    - `chat(newId(), "Checkout has been failing for 40 minutes", { author: "Sam" })` has status 200, then `settled(id)`.
    - The tags `ai.run.mock.calls.map(([, , options]) => (options as GatewayCall).gateway.metadata.prompt)` contain `"chat"`, `"judge"` and `"title"`.
    - `ai.judged` has length 1, because no level was stated, so pull request 1's guard asks the judge.
- [ ] **Step 2: Run them.** `npx vitest run --project workers test/gateway.test.ts`. Expected: FAIL. The fake doesn't check options yet, so nothing rejects.
- [ ] **Step 3: Implement** the Interfaces in `test/fake-ai.ts`.
- [ ] **Step 4: Run the whole Workers suite.** `npx vitest run --project workers --project workers-cloudflare`. Expected: PASS, with Task 0's Workers-only count plus 2 (Tasks 1 and 2 add only unit tests).
  - A failure that names `Model call outside the incident-guide gateway` is a call path Task 2 missed. Fix it in `src/`, never in the fake.
  - If `onTestFinished` throws outside a test in some file, that file calls `fakeWorkersAI` from a hook. Move the call into the test body.
- [ ] **Step 4b: Docs.** In DESIGN.md's "Workers AI is faked" paragraph (Testing (#8)), add one sentence: the fake fails any test whose model call `gatewayProblem` refuses, even one the code catches.
- [ ] **Step 5: Commit.** Paths: `test/fake-ai.ts test/gateway.test.ts docs/DESIGN.md`, plus any `src/` file fixed in Step 4. Subject: `Fail any test whose model call skips the incident-guide gateway`.

### Task 4: Eval calls through the gateway, recording unchanged

**Files:**
- Create `src/worker/llm/chat-eval/gateway-headers.ts` and `gateway-headers.test.ts`.
- Modify:
  - in `src/worker/llm/chat-eval/`: `sample.ts`, `sample.test.ts`, `score.ts`, `score.test.ts`, `fingerprint.test.ts`, `README.md`;
  - in `scripts/chat-eval/`: `live/stand-in.ts`, `live/path.live.ts`, `workers-ai.ts`, `options.mjs`, `options.test.mjs`, `record-evals.mjs`, `vitest.live.config.ts`, `judge.record.ts`;
  - `docs/DESIGN.md` and `README.md`.

**Interfaces:**
- Consumes `gatewayFor`, `gatewayProblem`, `GATEWAY_ID`, `GATEWAY_LOGGING` and `BODY_LOG_HEADER` (Task 1), and 2b's `createWorkersAI`, `installStandIn`, `markdownReport` and `parseRecorderArgs`.
- Produces:
  - In `sample.ts`, workerd-safe: `evalGatewayHeader(options: unknown): string`, which is `JSON.stringify({ gateway: options?.gateway ?? null, extraHeaders: options?.extraHeaders ?? {} })`. It reads nothing else, so `signal` never goes into it.
  - In `gateway-headers.ts` (Node only): `cfAigHeaders(header: string | null, model: string, ids: { runId: string; caseId: string }, logging: GatewayLogging = GATEWAY_LOGGING): Record<string, string>`.
    - The model's live tag is `CHAT_MODEL` → `chat` and `JUDGE_MODEL` → `judge`.
    - It throws an `Error` starting `"x-eval-gateway: "`, followed by one of: `missing`; `not JSON`; `no live tag for <model>`; the `gatewayProblem` text; `run id <id> is not plain`; or `case id <id> is not plain`, or `no case id` when it is empty (the plain form of both is `/^[A-Za-z0-9-]{1,64}$/`).
    - Otherwise it returns these headers, and nothing else:
      - `cf-aig-collect-log-payload`, copied from `extraHeaders` (by then `gatewayProblem` has checked that it is `"false"` and that no other `cf-aig-*` key is there);
      - then its own, set after the copy so nothing from the app can replace them: `cf-aig-gateway-id: incident-guide`, `cf-aig-skip-cache: true`, `cf-aig-metadata: JSON.stringify({ prompt, evalRun, evalCase })`, and `cf-aig-collect-log: false` only when the options have `collectLog: false`.
    - No other `extraHeaders` entry is copied. The AI SDK's `user-agent` is one, and the call is made with the eval token, so only headers this function names reach it (Review Focus 4).
  - In `options.mjs`:
    - `utcStamp(now: Date): string`, giving `"20261217T100000Z"`;
    - `evalRunId(env, now)`, as ruling 9 sets out.
  - `createWorkersAI`'s options gain `runId: string` and `onGateway?: (entry: { sample: string; model: string; headers: Record<string, string> }) => void`.
    - After its model check, it builds the headers with `cfAigHeaders(request.headers.get("x-eval-gateway"), model, { runId, caseId })`, where `caseId` is `(request.headers.get("x-eval-sample") ?? "").split("#")[0]`. A request with no sample header therefore gets the `no case id` refusal, never a `TypeError` or metadata with an empty `evalCase`.
    - A throw answers `new Response(message, { status: 400 })`, fetches nothing, and calls `onError(sampleKey, model, 400, "workers-ai")`, so the sample is discarded like any failed call (2b ruling 16).
    - Then it calls `onGateway`. Dry mode answers as before. Live mode spreads the `cfAigHeaders` result into its existing `fetch` headers ahead of `authorization`, so `authorization` is set last. The URL doesn't change.
    - A gateway answer goes through 2b's existing failure path unchanged: anything but a 200 `success: true` envelope is classified with `workersAIFailure(status, body)` (`src/worker/llm/chat-eval/call-log.ts`) and reported through `onError`, gateway errors included, so a failed gateway call discards its sample. Add `workers-ai.ts` tests for the header refusal, one with a bad `x-eval-gateway` and one with no `x-eval-sample`: each answers 400, `onError` is called once with status 400 and `"workers-ai"`, and `fetch` is not called.
  - `markdownReport` gains an optional last parameter, `gatewayRun?: string`. When it is given, the report's second line is `` `AI Gateway run: ${gatewayRun} (the evalRun metadata in incident-guide)` ``. It names no log or Analytics page, so it stays true in either logging mode (ruling 5).

- [ ] **Step 1: Write the failing tests.**
  - **`gateway-headers.test.ts`,** with `ids = { runId: "local-20261217T100000Z", caseId: "agree-yes" }` and `mo = "metadata-only"`. Every call passes the mode explicitly, both to `gatewayFor` and as `cfAigHeaders`'s `logging` (ruling 5).
    - **Chat:** `cfAigHeaders(evalGatewayHeader(gatewayFor("chat", mo)), CHAT_MODEL, ids, mo)` equals `{ "cf-aig-gateway-id": "incident-guide", "cf-aig-skip-cache": "true", "cf-aig-metadata": '{"prompt":"chat","evalRun":"local-20261217T100000Z","evalCase":"agree-yes"}', "cf-aig-collect-log-payload": "false" }`.
    - **What the stand-in really sends:** the same, built from `{ ...gatewayFor("chat", mo), extraHeaders: { "user-agent": "ai/7.0.187", ...gatewayFor("chat", mo).extraHeaders } }`, gives exactly the same object. `user-agent` is not copied.
    - **The fallback:** `gatewayFor("judge", "off")` with `JUDGE_MODEL` and `logging` `"off"` adds `"cf-aig-collect-log": "false"`.
    - **Refusals** (Review Focus 4). Each throws the given text:
      - `null` → `"x-eval-gateway: missing"`;
      - `"{"` → `"x-eval-gateway: not JSON"`;
      - `evalGatewayHeader(undefined)` → `"x-eval-gateway: no gateway options"`;
      - `gatewayFor("judge", mo)` with `CHAT_MODEL` → `"tagged judge, not chat"`;
      - `gatewayFor("slack", mo)` with `CHAT_MODEL` → `"tagged slack, not chat"`;
      - `gatewayFor("embeddings", mo)` with `EMBEDDING_MODEL` → `"no live tag for @cf/baai/bge-base-en-v1.5"`;
      - chat options whose `extraHeaders` adds `"cf-aig-metadata": '{"evalRun":"x"}'` → `"x-eval-gateway: unexpected header cf-aig-metadata"`;
      - `runId: "a b"` → `"run id a b is not plain"`;
      - `caseId: ""` → `"x-eval-gateway: no case id"`, and `caseId: "a b"` → `"case id a b is not plain"`.
  - **`sample.test.ts`:**
    - `JSON.parse(evalGatewayHeader({ ...gatewayFor("chat", "metadata-only"), returnRawResponse: true, signal: new AbortController().signal }))` equals `gatewayFor("chat", "metadata-only")`.
    - `evalGatewayHeader(undefined)` parses to `{ gateway: null, extraHeaders: {} }`.
  - **`fingerprint.test.ts`:** `JSON.stringify(await turnInputs(case1))` contains none of `GATEWAY_ID`, `"cf-aig-"` and `"skipCache"`. "Gateway options are not hashed."
  - **`score.test.ts`:** a report given `"gh-1-1"` has `"AI Gateway run: gh-1-1 (the evalRun metadata in incident-guide)"` as its second line, and one without it has no `"AI Gateway run"`.
  - **`options.test.mjs`:**
    - `evalRunId({ GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2" }, now)` is `"gh-123-2"`;
    - `evalRunId({ GITHUB_RUN_ID: "123" }, now)` is `"gh-123-1"`;
    - `evalRunId({ GITHUB_RUN_ID: "12a" }, now)` and `evalRunId({}, now)` are `"local-20261217T100000Z"`, with `now = new Date("2026-12-17T10:00:00.123Z")`.
- [ ] **Step 2: Run them.** `npx vitest run --project unit src/worker/llm/chat-eval` and `node --test scripts/chat-eval/options.test.mjs`. Expected: FAIL on the new tests only. The fingerprint test already passes, and that is fine.
- [ ] **Step 3: Implement.**
  - `stand-in.ts` and `path.live.ts` check (d) send `x-eval-gateway: evalGatewayHeader(options)`, using the spy's third argument. Check (d), and (g) if its spy forwards to `EVAL_AI`, also send `x-eval-sample: path#0`, as `installStandIn("path#0")` does for (h). Without it, the forwarder now refuses the call.
  - `record-evals.mjs` computes `runId = evalRunId(process.env, new Date())` once, puts it in `EVALS_OPTIONS`, and prints `AI Gateway run: <runId>` before the live stage.
  - `vitest.live.config.ts` passes `runId`, taken from `EVALS_OPTIONS`, or `evalRunId(process.env, new Date())` when that is absent. In dry mode it also passes an `onGateway` that rewrites `eval-output/dry-gateway.json` with every entry so far.
  - The judge stage passes `runId` to `markdownReport`.
- [ ] **Step 4: Run them.** The same commands. Expected: PASS.
- [ ] **Step 5: Dry end to end, with no network.** Delete `eval-output/dry-recording.json` and `eval-output/dry-gateway.json` first, then run `npm run record:evals -- --dry --only first-payments-down --samples 1`. Expected:
  - exit 0, with `AI Gateway run: local-…` printed;
  - `path.live.ts` all passed (2b's nine checks, (h) and (i) included);
  - `eval-output/dry-gateway.json` has at least one `CHAT_MODEL` entry, whose `headers` exactly match the chat headers in Step 1 with `evalCase: "first-payments-down"` and this run's id (with `GATEWAY_LOGGING` still `"metadata-only"`), and no `authorization` or `user-agent` key;
  - `eval-output/chat-eval-report.md` has the `AI Gateway run:` line.
- [ ] **Step 6: The recording is unchanged and current.** `git diff --exit-code origin/main -- src/worker/llm/chat-eval/recording.json src/worker/llm/judge-eval`. Expected: no output. Then `npx vitest run --project unit src/worker/llm/chat-eval src/worker/llm/judge-eval`. Expected: PASS, with no stale or missing sample.
- [ ] **Step 7: Docs.**
  - **DESIGN.md, "Evals (#13)":** replace any sentence 2b wrote saying pull request 3 adds the gateway host or URL to the forwarder. Then add a bullet on how eval calls go through `incident-guide`:
    - the REST path with `cf-aig-gateway-id`, with ruling 8's reasons;
    - the metadata `{ prompt, evalRun, evalCase }`, with the cache skipped;
    - the forwarder's 400 on options that don't fit;
    - that none of it is hashed.
  - **README.md, "Live evals":** replace the sentence "AI Gateway Run is added only if pull request 3 makes the gateway require authentication." with: eval calls reach the gateway through the REST API's `cf-aig-gateway-id` header, which needs only the Workers AI permission, so the token gets no AI Gateway permission. Also say the job summary names the run's `evalRun`, and that filtering `incident-guide`'s logs by that metadata shows the run's calls. If logging is turned off, M4 changes this to point at Analytics.
  - **`chat-eval/README.md`:** one line saying the same.
- [ ] **Step 8: Commit.** Paths: every file in this task's **Files**. Subject: `Send the eval recorder's live calls through incident-guide with the run and case`.

### Task 5: The canary

**Files:**
- Create `scripts/remote-ai.ts`, `scripts/redact.ts` and, in `scripts/gateway-canary/`, `run-canary.mjs`, `vitest.canary.config.ts` and `canary.record.ts`.
- Modify `scripts/judge-eval/judge.record.ts`, `package.json` (`canary:gateway`), `tsconfig.node.json` (include `scripts/remote-ai.ts`, `scripts/redact.ts` and `scripts/gateway-canary/**/*.ts`), `docs/REFERENCE.md` and `docs/DESIGN.md`.

**Interfaces:**
- Consumes:
  - `gatewayPaths`, `pathAnswer`, `gatewayProblem`, `gatewayFor`, `GATEWAY_LOGGING`, `PROMPT_TAGS`, `CHAT_MODEL`, `describeChatError` and `GATEWAY_MISSING_TEXT`;
  - `evalGatewayHeader`, `createWorkersAI`, `utcStamp`, `resolveCredentials` and `createPrompter`.
- Produces:
  - In `scripts/redact.ts` (ruling 15):
    - `redact(text: string, exact: readonly string[] = []): string`. It replaces every non-empty `exact` value with `<secret>`, then every match of `/\b[0-9a-f]{32}\b/gi` with `<account>`.
    - `describeFailure(error: unknown, exact: readonly string[] = []): string`. It unwraps the AI SDK's `RetryError` to its `lastError` first. For a `CloudflareAIError` it gives `` `CloudflareAIError code=${code} status=${status ?? "none"}` ``, never the raw message. For anything else it gives `` `${name}: ${redact(message, exact).slice(0, 120)}` ``.
  - In `scripts/remote-ai.ts`: `plainAI(ai: Ai, metadata: Record<string, string> = {}): Ai`. This is `judge.record.ts`'s `plainAI`, moved here.
    - `run` drops `signal` and JSON-copies the input and options, as before.
    - When `options.gateway` exists, it merges `metadata` into `options.gateway.metadata`.
  - In `judge.record.ts`, once, right after `getPlatformProxy`:
    - `const evalRun = \`judge-${model}-${Date.now()}\``, printed as `AI Gateway run: <evalRun>`;
    - `const ai = plainAI(proxy.env.AI, { evalRun })`. Every `recordCase` gets `{ AI: ai }`, so the whole run shares one `evalRun`.
    - `recordCase` stores `redact(message)` as a failed case's `error`, because that text goes into a committed recording.
  - `npm run canary:gateway` runs `node scripts/gateway-canary/run-canary.mjs`.
    - The flags are `--dry`, `--rest`, `--missing-gateway` and `--help`. `--rest` and `--missing-gateway` can't be combined.
    - The id is `canary-${utcStamp(new Date())}`.
    - `--rest` without `--dry` resolves the Cloudflare credentials with `need: ["cloudflare"]`, `interactive: process.stdin.isTTY` and the prompter.
    - It spawns `node_modules/vitest/vitest.mjs run --config scripts/gateway-canary/vitest.canary.config.ts`. The child's environment gets `GATEWAY_CANARY_OPTIONS={ id, dry, rest, missingGateway }`, `WRANGLER_LOG=none` (ruling 15) and, for `--rest`, the two `EVALS_CF_*` values.
    - It exits with the child's status. `vitest.canary.config.ts` is `scripts/judge-eval/vitest.record.config.ts` with its own `include`.
  - In `canary.record.ts`, one test, `"sends one request per call path through incident-guide"`:
    - **Printing.** Everything goes through `say(text) = console.log(redact(text, exact))`, where `exact` is the two `EVALS_CF_*` values in `--rest` mode and `[]` otherwise. A failure is thrown as `new Error(redact(text, exact))`, with no `cause`.
    - **Redaction check, dry mode only, before anything else.** `describeFailure(new Error("A request to the Cloudflare API (/accounts/0123456789abcdef0123456789abcdef/ai/run) failed."))` contains `<account>` and not `0123456789abcdef0123456789abcdef`. `redact("token abc123", ["abc123"])` is `"token <secret>"`. It prints `Redaction check: ok`, or fails.
    - **The AI.**
      - Live, it is `getPlatformProxy({ configPath: wrangler.jsonc, persist: false })`'s `env.AI`. The `getPlatformProxy` call, the run and `proxy.dispose()` sit inside one `try`/`catch`, which prints `describeFailure(error, exact)` and fails with it.
      - In dry mode it is a local fake whose `run` answers `pathAnswer(tag)` for the tag in the call's `metadata.prompt`, and records each call's options.
      - That AI is wrapped by `plainAI(ai, { canary: id })`, and outside that by a recorder that keeps each call's model and app options before `plainAI` adds anything.
    - **Default run.** For each of `gatewayPaths(\`Canary ${id}: a gateway check, not an incident.\`)`, it awaits `path.call`, catching errors. It prints one row: tag, model, `ok` or `describeFailure(error, exact)`, and `gatewayProblem(recorded options, tag)` or `ok`. It fails if any row isn't `ok` on both counts. In dry mode it also asserts that every recorded call reached the fake with `metadata.canary === id` beside its `prompt`.
    - **`--rest` (and not dry).** It posts one request through `createWorkersAI({ accountId, token, dry: false, runId: id, onCall, onError })`, where `onCall` pushes its `(sampleKey, model, neurons, estimated)` onto a list and `onError` pushes its `(sampleKey, model, status, kind)` onto another (2b replaced `onQuota` with `onError`).
      - The request is `POST https://workers-ai.eval/run/<CHAT_MODEL>` with `x-eval-sample: canary#0`, `x-eval-gateway: evalGatewayHeader(gatewayFor("chat"))` and a two-message body (system `"Reply with the single word OK."`, user the canary text) with `max_tokens: 16`.
      - It prints `REST | <CHAT_MODEL> | status <n> | neurons <n>, estimated <yes or no>`.
      - It fails unless the status is 200, `onCall` fired exactly once with `neurons > 0` and `estimated === false`, and `onError` never fired (ruling 8). On a failure it prints the `onError` kind and status, never the body. That proves the gateway's answer still arrives in the `{ success, result }` envelope the ledger counts from.
    - **`--missing-gateway`** (ruling 14). Instead of the default run, it runs only the `chat` path. The recorder replaces `gateway.id` with `` `incident-guide-missing-${utcStamp(new Date()).toLowerCase()}` ``.
      - In dry mode, the fake answers that call with `Response.json({ success: false, error: [{ code: 0, message: "dry: no such gateway" }] }, { status: 400 })`.
      - The call must fail. If it succeeds, it prints `the gateway answered a missing id` and fails.
      - On the error, unwrapped from a `RetryError`, it prints:
        - `describeFailure(error, exact)`;
        - for a `CloudflareAIError`, its envelope: `data`'s `name` and `success`, and the numeric `code`s of `data.error` or `data.errors`, never their messages;
        - `redact(error.message, exact).slice(0, 120)`;
        - `gateway text: yes` or `no`, from `describeChatError(error) === GATEWAY_MISSING_TEXT`. `console.error` is stubbed for that call (`vi.spyOn(console, "error").mockImplementation(() => {})`, restored after), because `describeChatError` logs the raw error.
      - It fails on `gateway text: no`, so M4 fixes `gatewayRefused` with the printed shape.
    - **Closing line.** It follows `GATEWAY_LOGGING` (ruling 5) and isn't printed with `--missing-gateway`:
      - `"metadata-only"`: `Canary <id>: check the incident-guide log for 8 entries with metadata canary=<id>, each with no request or response body.` With `--rest`, it adds ` And 1 more with evalRun=<id>, evalCase=canary.`
      - `"off"`: `Canary <id>: logging is off, so the incident-guide log should hold no entry for canary=<id>, and its Analytics request count should rise by 8 (9 with --rest).`

- [ ] **Step 1: Implement** the Interfaces. `judge.record.ts` imports `plainAI` from `../remote-ai` and loses its local copy.
- [ ] **Step 2: Dry run, with no network.** `npm run canary:gateway -- --dry`. Expected: exit 0; `Redaction check: ok`; eight `ok | ok` rows in `PROMPT_TAGS` order; the `"metadata-only"` closing line.
- [ ] **Step 3: Dry probe.** `npm run canary:gateway -- --dry --missing-gateway`. Expected: exit 0, and one row with `CloudflareAIError code=bad-request status=400`, envelope `success: false` with codes `[0]`, and `gateway text: yes`.
- [ ] **Step 4: Help and typecheck.** `npm run canary:gateway -- --help` prints the usage and exits 0. `npm run canary:gateway -- --rest --missing-gateway --dry` exits non-zero with a usage error. `npm run typecheck` exits 0.
- [ ] **Step 5: Docs.**
  - **REFERENCE.md scripts table:** add `npm run canary:gateway [-- --dry] [-- --rest | --missing-gateway]`.
    - It sends one request per model call path through `incident-guide` with the Wrangler login (a few hundred neurons).
    - `--rest` adds the eval recorder's REST path, with the `EVALS_CF_*` values, and checks that neurons are counted.
    - `--missing-gateway` names a gateway that doesn't exist and prints the redacted error shape.
    - Output is redacted.
    - In the `record:judge` row, add that it goes through `incident-guide`, tagged with one `evalRun` per run.
  - **DESIGN.md "AI Gateway (#13)":** a "Canary" bullet saying:
    - what `canary:gateway` sends, and why it goes through `getPlatformProxy` (ruling 11);
    - that its output is redacted (ruling 15).

    End it with "Result: to be filled in before merge", which step M4 replaces.
- [ ] **Step 6: Commit.** Paths: every file in this task's **Files**. Subject: `Add npm run canary:gateway to check what the gateway stores`.

### Task 6: Final check

- [ ] Run `npm run typecheck`, `npm test` and `npm run build`. Expected:
  - all exit 0;
  - Vitest shows the baseline plus the new tests, all passing;
  - node:test shows the baseline plus the new `evalRunId` tests, all passing.
- [ ] Repeat Task 4 Step 6. Run `npm run judge:cases`, then `git diff --exit-code -- src/worker/llm/judge-eval/cases.json src/worker/llm/judge-eval/suspect-lists.json`. Expected: no output.
- [ ] Run `grep -rl "Reply with the single word OK" dist`. Expected: no output, because `gateway-paths.ts` didn't reach the bundle. Then `grep -c "cf-aig-collect-log-payload" dist/cf_ai_incident_guide/index.js`. Expected: at least `1`, so the helper reached the Worker bundle. (It is `0` before this pull request. `incident-guide` alone would prove nothing, because the Workflow names already put it in the bundle.) `git status --short` is empty.
- [ ] Don't push. The main session takes it from here.

---

## Main-session and user steps (not for an implementer subagent)

Steps that use the account or spend neurons are asked for first.

- [ ] **M0 (user, before M2 and before the merge): create the gateway.**
  - In the Cloudflare dashboard, go to **AI** > **AI Gateway** > **Create Gateway**. Set **Gateway name** `incident-guide` and **Workers AI Billing** "Standard billing", then **Create**.
  - Leave its settings as created:
    - Logs stay on. The payload header keeps the bodies out, and the metadata-only entries are what M3 checks.
    - Caching and rate limiting stay off.
    - Authentication is on and can't be turned off. That needs nothing: bindings are pre-authenticated, and the recorder uses the REST API.
  - Until this exists, the deployed chat, `npm run dev` and `record:judge` fail, so the merge waits for it.
- [ ] **M1 (main session): review and open the pull request.**
  - Run the adversarial review of the branch, fix, and re-review.
  - Push `claude/evals-13-gateway` and open pull request 3.
  - CI should be green with no re-record: the replay passes on the unchanged recording.
- [ ] **M2 (main session, on the user's OK: it uses their Wrangler login and spends a few hundred neurons).** The output is redacted (ruling 15). Still, if any line shows a 32-hex value or a token, stop and tell the user instead of repeating it.
  1. `npm run canary:gateway -- --missing-gateway` (ruling 14). It names a gateway id that doesn't exist, so it should spend nothing.
     - Expected: one refused call. Keep the printed code, status, envelope and redacted message for M4.
     - `gateway text: no` fails the run. That isn't a stop: M4 fixes the mapping.
     - `the gateway answered a missing id` is a finding. Report it, and don't go on to step 2.
  2. `npm run canary:gateway`.
     - Expected: `ok | ok` rows for all eight tags, and a canary id.
     - A missing-gateway error means M0 isn't done.
- [ ] **M3 (user): check the log.**
  - Open `incident-guide` > **Logs**. Find the eight entries with metadata `canary` equal to the id, one per tag.
  - Open each and confirm it shows metadata (model, tokens, status, duration) and no request or response body.
  - Tell the main session what you found.
- [ ] **M4 (main session): record the outcome before the merge.**
  - **The missing-gateway shape (from M2 step 1), always.**
    - Add a `model.test.ts` row built from the printed code, status, envelope and redacted message. It expects `GATEWAY_MISSING_TEXT`.
    - If it fails, widen `gatewayRefused` to match that shape, in the same commit. Never put the raw message or a 32-hex value in the test.
    - Write the shape (code, status, envelope name and codes) into DESIGN.md's Canary bullet.
    - Run `npx vitest run --project unit src/worker/llm/model.test.ts`. Expected: PASS.
  - **No bodies stored:** replace "Result: …" in DESIGN.md with the date, and say the binding forwards the header and entries are metadata-only. Commit `Record the AI Gateway canary result and the missing-gateway error` (Refs #13), with the test row, and push.
  - **Bodies stored:**
    1. Set `GATEWAY_LOGGING` to `"off"` and change the one assertion that pins it, `expect(GATEWAY_LOGGING).toBe("metadata-only")`, in `gateway.test.ts`. Every other test names its mode (ruling 5), so nothing else in the tests changes. Run `npm test`. Expected: PASS.
    2. Write in DESIGN.md that the binding drops the header.
    3. Commit `Turn gateway logging off: the binding drops the payload header` (Refs #13), with the test row, push, and run M2 step 2 again. Its closing line now gives the `"off"` checks.
    4. The user confirms that no entries were stored for the new canary id, and that the gateway's **Analytics** request count rose by eight. That shows whether analytics still count calls with logging off. They also check whether Analytics can be filtered by the `canary` metadata.
    5. **Text that pointed at log entries.** Change README "Live evals"' `evalRun` sentence (Task 4 Step 7) and the matching line in `chat-eval/README.md`:
       - if M4.4 showed Analytics counts the calls and filters by metadata, to "filter `incident-guide`'s Analytics by the `evalRun` metadata";
       - otherwise, to say a run's calls can't be told apart in the gateway with logging off.

       M7.1 and M8 below already say what to check in each mode.
    6. Record M4.4's findings in DESIGN.md and commit (Refs #13).
    7. Canary text holds no incident data. The user may delete the first run's entries where the Logs tab offers **Delete logs**; otherwise they expire within 7 days.
  - **Review a code change.** If this step changed code (`gatewayRefused`, or `GATEWAY_LOGGING` and its test), have an independent reviewer check that diff before M6 merges. The Claude review on GitHub runs only when a pull request opens, so it never sees a commit made after M1.
- [ ] **M5 (required before the first Live evals run after the merge; the user's own terminal): `npm run canary:gateway -- --rest`.** Set `EVALS_CF_AI_TOKEN` and `EVALS_CF_ACCOUNT_ID` for that session only, or let it ask.
  - Expected: a `REST` row with status 200, `neurons` above 0 and `estimated no`.
    - With `"metadata-only"` logging, there is also a log entry with `prompt=chat`, `evalRun=<id>`, `evalCase=canary` and no body.
    - With `"off"` logging, there's no entry, and Analytics rises by one.
  - A 401 or 403 means the REST gateway header needs more than Workers AI. Report it. The fallback is adding AI Gateway Run (never Read or Edit) to `EVALS_CF_AI_TOKEN` and updating README's Live evals.
  - A 200 that fails the `onCall` check means the gateway's answer isn't the `{ success, result }` envelope (ruling 8). Report it. Live evals waits until the forwarder reads the new shape.
  - If the user would rather not run it locally, the first Live evals run after the merge must be `mode: smoke`. M8 then checks that run before any `full` run.
- [ ] **M6 (main session):** after CI and the Claude review, merge under the user's standing rule.
- [ ] **M7 (user, after the deploy):**
  1. Send one chat message on the live demo.
     - **`"metadata-only"`:** check that `incident-guide`'s log has entries tagged `chat` and `title` with no bodies.
     - **`"off"`:** check that the log has no new entries, and that **Analytics** shows the new requests.

     If a body shows:
     - Turn the gateway's **Settings** > **Logs** off at once.
     - Delete the stored entries (**Logs** > **Delete logs**, where offered). They hold live chat text and whatever public visitors sent. Where that option isn't offered, they expire with Workers Logs retention (7 days at most).
     - Tell the main session. Pull request 3 has merged by now, so its branch can't carry the fix. The main session cuts a follow-up branch from origin/main in a new worktree (`claude/evals-13-gateway-logging`, at `.worktrees/evals-13-gateway-logging`). It makes M4's "bodies stored" commits there: `GATEWAY_LOGGING` "off" and its pinning assertion, the README and `chat-eval/README.md` `evalRun` text, and a DESIGN.md record that bodies were stored, from when until when, and whether they were deleted or left to expire (never their content). Those changes get an independent review, then the pull request goes through CI and the Claude review and merges under the user's standing rule, before pull request 4 starts.
  2. Clear the `default` gateway. Open **AI** > **AI Gateway** > `default` and confirm its **Analytics** shows no requests since the deploy. Then do one of these:
     - **Logs** > **Delete logs**, where offered (Legacy Logs), and **Settings** > **Logs** off;
     - **Settings** > **Delete Gateway**.

     If there is no Delete logs option, the account's logs follow Workers Logs retention, and the old entries expire within 7 days. A later request that names `default` would create it again; nothing in the app does that now.
- [ ] **M8 (main session, at the first Live evals run after the merge):**
  - The report has an `AI Gateway run:` line, and no sample was discarded as `workers-ai`.
  - If M5 was skipped, this run is `mode: smoke`. Its sample must have `neurons > 0` and `estimatedCalls` 0 before any `full` run is started.
  - Where the run shows up:
    - **`"metadata-only"`:** the user filters `incident-guide`'s log by `evalRun`;
    - **`"off"`:** the user filters Analytics by it, if M4.4 showed that works.

## Produces for pull request 4

- **Constants:** `GATEWAY_ID` (`"incident-guide"`), `PROMPT_TAGS`, and `GATEWAY_LOGGING`, whose value after M4 says how bodies are kept out (the payload header, or logging off).
- **Metadata keys:**
  - `prompt` on every app call;
  - `evalRun` and `evalCase` on chat eval calls;
  - `evalRun` on `record:judge` calls;
  - `canary` on canary calls.
- **DESIGN.md "AI Gateway (#13)",** with:
  - the canary result;
  - the missing-gateway error's shape;
  - if the fallback was taken, whether analytics count calls with logging off and can be filtered by metadata;
  - if M7.1 found bodies, when they were stored and how they were removed.
- **README:** "Run it locally" and "Deploy" name the hand-made gateway. The LLM row cites #13. "Live evals" says where a run's `evalRun` can be found.
- **`npm run canary:gateway`** (`--dry`, `--rest`, `--missing-gateway`), with redacted output.
- **The `default` gateway's cleanup (M7)** is a user step. Pull request 4 describes it without claiming it was done.
