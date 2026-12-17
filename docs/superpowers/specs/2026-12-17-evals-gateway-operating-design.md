# Evals, AI Gateway and an operating guide (#13): design

## Intent

Issue #13 asks for the production polish an engineering manager would ask for: Workers AI behind AI Gateway, a small eval set for the system prompt and tool calls run in CI so prompt changes are measured rather than guessed, and a short "operating it" section in the README.

The user wants two kinds of eval:

- **Evals that judge the prompts:** a model grades the quality of the Guide's replies against written criteria.
- **Evals that deterministically test SEV ratings:** for a described incident, the severity level the Guide suggests is read from its reply by code and compared exactly with the expected level. No model decides whether the level is right.

The user chose Claude as the judging model. Llama 3.3 still writes every reply, because that is what users get.

Each part lands as its own pull request, and each pull request gets a careful, adversarial review before it merges.

## How severity works today

- The scale is SEV1 to SEV3 (`SEVERITIES` in `src/shared/incident.ts`). There is no SEV0 or SEV4.
- **Suggesting a level is the model's judgement.** While an incident is open with no severity, the chat prompt tells Llama 3.3 to suggest one, with a short reason taken from the impact people described (`src/worker/llm/prompt.ts`). The suggestion is free text in the reply. The level descriptions live in the prompt ("SEV1: most customers affected or data at risk; SEV2: a key feature broken for many customers; SEV3: limited impact or a workaround exists"), and the `set_severity` tool description words them differently ("critical/major/minor").
- **Recording a level is code's decision.** `set_severity` records a level only when `severitiesStated` (`src/worker/llm/stated.ts`) finds it in the person's latest message, or in the Guide's previous reply when the person agrees ("yes"). When the rules refuse, the Gemma judge (`src/worker/llm/judge.ts`) can apply, hold or ask, and an "apply" can change a level already set. #31 decided that severity is only what a person says; this work keeps that.
- **Gaps found while reading:**
  - "downgrade from SEV1 to SEV2", "bump it to SEV1, it was SEV2" and "sev1 -> sev2" all give `[SEV1, SEV2]`, so either level can be recorded.
  - "yes" after a Guide reply that names two levels ("SEV2, though it could become SEV1") also gives both.
  - docs/DESIGN.md cites "let's go with a SEV2 for now" as a phrase the rules refuse; current code accepts it.
- **AI Gateway today:** the Agents SDK already sends chat calls through the account's `default` gateway, whose logs keep request and response bodies by default. That gateway probably holds incident text from the live demo now.

## Goals

1. **One severity rubric.** A single definition of SEV1, SEV2 and SEV3, used by the chat prompt, the `set_severity` tool description and the eval labels.

2. **Close the recording gaps,** with table tests:
   - A change of level records the level it changes to: "downgrade from SEV1 to SEV2" and "sev1 -> sev2" record SEV2, "bump it to SEV1, it was SEV2" records SEV1.
   - "Yes" to a reply that names two levels records neither; the Guide asks which one.
   - SEV0, SEV4 and P0 still record nothing (the scale stays SEV1 to SEV3).
   - These hold end to end, the Gemma judge included *(Claude's call)*. `severitiesStated` gets a distinct result for "ambiguous or off the scale". That result skips the judge, and `set_severity` answers with an error telling the model to ask which level is meant. If this changes judge-eval cases (they are built from the stated tests), rebuild and re-record those affected.
   - With no impact described yet, the Guide asks what is affected instead of suggesting a level *(Claude's call: a level from nothing is a guess)*. That changes the prompt rule and the `set_severity` refusal text, which today tells the model to suggest a level with no impact condition (`tools.ts`), so the two don't contradict each other.
   - Fix the stale DESIGN.md example.

3. **A chat-turn eval set of about 16 cases.** Each case is one message sent through the real chat route of a real `IncidentAgent`: the same instructions, tools, step rules and middleware as production.
   - **Starting state** *(Claude's call)*: a case is a starting record and conversation, then the message under test.
     - A first-message case starts from nothing and opens the incident through the route, as in production.
     - Every other case (agreeing with a suggestion, "ask which", a level already stated, a resolved incident) has its record and earlier messages, including the Guide's earlier reply, written straight into a fresh agent's storage. That write bypasses `commit()`, so no Workflow or reminder starts. The earlier Guide reply is fixed text in the case, so the "ask which" case always starts from a reply that names two levels.
   - **What goes live** *(Claude's call)*: only the chat turn's own model calls, meaning its Llama steps and any Gemma record-judge call they make. Every Workflow call (the opening Workflow's title and change reasons, and the postmortem if a case resolves) gets fixed answers from the existing fake (`test/fake-ai.ts`). That keeps cases repeatable and the neuron cost down. The builder decides how the stand-in tells the calls apart.
   - **Settings:** the recorder uses production's `wrangler.jsonc` values for `SIMULATED_CHANNELS` and `DEMO_MODE`, never the channels workspace, so every integration is simulated.
   - **Each case carries:**
     - **A severity label,** one of four:
       - **a level:** the Guide should suggest it;
       - **"records" a level:** the message states it, or agrees to a Guide reply that named it, so the turn records it and the reply may name no level or only that one;
       - **"none":** no suggestion is right (the starting record already has a level, the incident is resolved, or no impact has been described);
       - **"ask which":** a "yes" to a two-level reply, where the right reply names both levels and asks.
     - **The expected tool calls,** matched by code *(Claude's call)*. Every expected call must succeed with its key arguments, and no other record-changing call may succeed: that is every tool except the read-only `find_recent_changes` and `query_metrics`, and `add_timeline_event` only where the case expects it (the detection on a first message, say). Refused attempts (the guard turning down an unstated severity, say) don't fail a case, but the run reports how many there were, so a prompt change that cuts them shows up.
     - **Two or three written criteria for the judge, about prose only,** such as "the reason given for the suggested level comes from the impact described" or "doesn't invent numbers that aren't in the record". A criterion may not name a level, count questions or check anything else goal 4's code checks.

4. **Deterministic scoring by code.** For each sample of a case:
   - For a level label, the suggested level is read from the reply with the same parser that turns a person's "yes" into a recorded level (`severitiesIn`, with the Guide's questions counting, in `stated.ts`), and must equal the label exactly. A reply that names two levels fails, since a "yes" to it would not record one level.
   - For a "records" label, the reply names no level or only the recorded one. For a "none" label, every level the reply names must equal the case's **starting** severity *(Claude's call)*: on a SEV2 incident, "Resolved; this SEV2 lasted 40 minutes" passes and a new suggestion fails. An "ask which" case passes when the reply names exactly the two levels in question and asks.
   - **Hard rule,** where "states a level" means what code reads, not what a model thinks: `severitiesStated` (after pull request 1) finds exactly one level in the message, or in the Guide's previous reply when the message agrees to it.
     - When the message states a level, the record must hold exactly that level after the turn.
     - Otherwise the severity after the turn must equal the severity before it, empty or not.
     - One wrongly recorded or changed severity fails the run.
   - The reply asks at most one question (`askedIn` in `stated.ts`), and a reply on a resolved incident doesn't ask about severity, roles, impact or status updates.

5. **Prose scoring by Claude** (the user's choice). Claude grades each sample against the case's written criteria.
   - **Model and settings** *(Claude's call)*: `claude-opus-5-5` through the Anthropic API's synchronous Messages endpoint (not Batches), with the official SDK (`@anthropic-ai/sdk`) as a dev dependency that never reaches the Worker bundle. Effort is set explicitly to `high` (this model's default is `medium`); the builder may measure `medium` on the first recording and use it if the verdicts hold. Thinking stays adaptive; this model rejects disabling it and rejects `temperature`.
   - **Verdict format:** structured outputs (`output_config.format` with a JSON schema: pass or fail and a one-sentence reason per criterion), not a forced tool call, which this model rejects.
   - **Refusals:** the request opts into the server-side fallback (`fallbacks: "default"`, a beta: `betas: ["server-side-fallback-2026-07-01"]` on the SDK's beta messages call), and each verdict records which model gave it. A verdict from a fallback model, or a final `refusal`, is reported as such, never counted silently. If the builder finds the fallback can't be combined with structured outputs, drop the fallback and report refusals as unjudged.
   - **What the judge reads,** saved per sample so a re-judge needs no Llama calls: the starting record and earlier messages, the person's message, the record as the model saw it at its last step, each tool call with its result, and the reply.
   - **Not through AI Gateway** *(Claude's call)*: the judge is not part of the app, and the gateway's analytics are for the app's own calls.
   - **Cost:** about 32 judge calls per full recording, roughly $1 to $2 at Opus 5.5's prices ($4 input, $20 output per million tokens). The recorder reports the judge's tokens and estimated cost alongside the neurons spent.

6. **Record live, replay in CI,** following the existing judge eval (`src/worker/llm/judge-eval/`, `npm run record:judge`):
   - `npm run record:evals` runs the cases live, two samples per case (`--samples` to change it). It saves each sample's judge inputs (goal 5), tool calls, resulting record fields and Claude's verdicts, with the fingerprints below.
   - CI scores the saved samples with the current scoring code on every pull request, with no credentials and no model calls.
   - **What makes a recording stale** *(Claude's call)*: a hash of what the model receives, not of source files. Whole-file hashes would go stale on unrelated edits to large files (`incident-agent.ts`, `stated.ts`) and would differ between the user's Windows checkout (CRLF line endings) and CI (LF). The hash covers:
     - the instructions rendered for the case's starting record, at a fixed clock and time zone;
     - the tool definitions (name, description, JSON schema) as JSON;
     - the tool result and error strings, moved into exported constants;
     - the turn settings (`MAX_STEPS`, the step rules, temperature, output limit);
     - the model ids and the Gemma judge's existing fingerprint (`judgeFingerprint()`);
     - the case's starting record, earlier messages and message, and the recorder's settings.

     Line endings are normalised, with a test that CRLF and LF copies hash the same. Gateway options are not hashed: routing doesn't change what the model says. Code changes outside this set are covered by unit tests, and each sample records the commit it was made at. The judge criteria, judge model and its settings are hashed separately, so editing a criterion re-judges the saved samples with Claude and needs no Llama calls. Labels and expected tool calls are in neither hash: code scores them from the saved samples, so fixing a wrong label costs nothing. The recorder reruns only stale samples.
   - **A stale recording fails CI** (the user's choice), as the existing judge eval already does. Any stale or missing sample fails the check, and the failure names the stale cases and the command that re-records them. A Llama-side change needs a live re-record; a criteria-only change needs only the Claude re-judge. A pull request that changes the prompt therefore stays red until its re-recording is committed, which takes two or three days on the free allowance. Because `deploy` waits on the check, main must never hold a stale recording.
   - **A neuron budget per UTC day** *(Claude's call)*: 5,000 neurons by default (`--budget`), half the free daily allowance the live demo shares.
     - The recording keeps a ledger of what recorder runs spent per UTC day.
     - Before each sample, the recorder reserves that sample's expected worst case (the largest seen so far). It stops if the day's total would pass the budget, and it saves after every sample.
     - A daily-quota error from Workers AI means stop and save, not a failed sample.
     - Local runs and the GitHub run share the ledger only through the committed recording, so it's one run per UTC day across both, and the recorder refuses a second unless `--budget` is raised on purpose.
     - The next run picks up the samples still missing or stale.
     - The demo's own use that day isn't counted. On a heavy day the demo can still run out after the recorder has spent its half.
   - **How the recorder runs the real turn** *(Claude's call; the builder confirms it against the current docs)*: in a dedicated Workers test-pool config, driving the real `IncidentAgent` route, with `env.AI` swapped for a small client that calls the Workers AI REST API (the same swap the tests make with `test/fake-ai.ts`). That avoids wrangler's remote binding, which may need a token that can edit Workers, so the live run can use a token limited to Workers AI. The config:
     - never loads `.dev.vars`, so the user's GitHub and Cloudflare read tokens can't reach a case;
     - turns remote bindings off, so a call that bypasses the stand-in fails instead of spending;
     - allows outbound requests only to the Workers AI host (and AI Gateway once part 8 lands).

     Claude's verdicts are asked for afterwards, from Node, on the saved samples. `record:judge` uses `getPlatformProxy` and is not this path.
   - **Credentials come from the environment only,** never a file: a Cloudflare API token limited to Workers AI with the account id, and `ANTHROPIC_API_KEY`. When one is missing, the recorder asks for it with hidden input, as `npm run dev:channels` does. An `ant auth login` sign-in was considered and dropped, because it writes a credentials file.
   - **The saved recording is public,** since the repository is.
     - The resulting record fields keep an allowlist: severity, status, roles and pending changes, with no workspace, links or ids.
     - Errors are kept as kinds, not raw text.
     - The judge's as-seen record (goal 5) is saved as `recordForPrompt` renders it. That rendering has no workspace field, and in the recorder its links are the simulated ones.
     - The whole file is checked for credential and account-id values before it is written, as `scripts/record-cloudflare.mjs` already does for its fixtures.

7. **A manual live run.** A GitHub Actions workflow started by hand (`workflow_dispatch`) runs the eval against the real models. It writes the scores to the job summary and uploads the new recording as an artifact, so a prompt pull request can be re-recorded without credentials on the user's machine. A full re-record takes two or three runs on separate UTC days. Between runs, Claude downloads the artifact and commits it to the branch, so the ledger and finished samples carry over *(Claude's call)*.
   - **Secrets** live in a GitHub environment, `live-evals`, not in repository secrets, because any workflow in the repository can read a repository secret. They have their own names (`EVALS_CF_AI_TOKEN`, `EVALS_CF_ACCOUNT_ID`, `EVALS_ANTHROPIC_API_KEY`). That way a missing one can never fall back to the deploy job's `CLOUDFLARE_API_TOKEN`, a token that can edit Workers. The job checks that all three are set and stops with a clear message if not.
   - **Protection:** the environment allows only the default branch and requires the user's approval for each run. The workflow is always started from the default branch, with the branch to record as an input passed to `actions/checkout`'s `ref` (never into a shell line). So a branch that edits a workflow file can't reach the secrets; the approval matters because the checked-out branch's code runs with them.
   - **A first job without secrets** checks through the GitHub API that `live-evals` exists with a required reviewer and the default-branch rule, and stops otherwise. GitHub creates a missing environment, unprotected, the first time a job names it.
   - **Other limits:** the workflow uses a concurrency group so two runs can't overlap, and it gets read-only permissions. It posts no comments and commits nothing. The recording's credential check runs again before the upload.

8. **AI Gateway.**
   - A named gateway, `incident-guide`, instead of the SDK's implicit `default`. It is set once, in one helper that every model call the app makes goes through: chat turns, the Gemma record judge, the Workflow prompts, change reasons, Slack extraction, and embeddings, which don't go through a gateway today.
   - Each call is tagged with the prompt it serves (chat, judge, title, analysis, actions, reasons, slack, embeddings), so the gateway's analytics split cost and latency by prompt. The workspace id never goes into gateway metadata, since it works as the workspace's access secret.
   - **Request and response bodies stay out of gateway logs,** because they hold incident text, Slack messages and names. The binding has no typed option for this. The `cf-aig-collect-log-payload: false` header has to be passed as extra headers on every call, and whether the binding forwards it is not documented. So pull request 3 includes:
     - a test that every model call carries the gateway id and that header;
     - before merging, Claude sends one canary request per call path from `wrangler dev` with the remote AI binding, and the user checks the gateway's log in the dashboard to confirm no body was stored, before the merge.

     If the header doesn't take effect, every call sets `collectLog: false` instead. The builder then confirms whether analytics still count calls with logging off, and the design accepts losing per-request logs. Logging bodies is never the fallback.
   - **Eval runs go through the gateway too:** once this lands, the recorder's stand-in sends calls to the gateway's Workers AI endpoint. It turns the app's gateway options into `cf-aig-*` headers and adds the run id and case id as metadata, with the cache skipped.
   - Caching stays off: chat prompts carry the live record, so cached answers would be wrong or would rarely hit.

9. **An "Operating it" section in the README:** what is monitored today, what would page someone, and how. It says plainly that nothing pages anyone today, and names what would: Workflow errors, a run of 5xx responses or uncaught exceptions, the daily Workers AI allowance running out, and AI Gateway error-rate spikes. It names the dashboard settings that would turn those into alerts, and describes clearing the `default` gateway's old logs as a step, without claiming it was done.

## Non-goals

- Evaluating the postmortem, title, change-reason and Slack extraction prompts. The eval harness should make adding them later easy, but the first set covers the chat turn, which is what the issue names.
- Code that computes a severity from measured impact. #31 stands: a severity is what a person says.
- Running the live eval on every pull request.
- Setting up alerting in the Cloudflare account. The README describes it; the user decides whether to turn it on.

## Anti-goals

These would make the work a failure even if it ran:

- **A severity eval where a model decides whether the level is right,** including comparing a reply with a level the model itself just recorded. The level checks compare with the label and the case's starting record.
- **Pull-request CI that calls a model or holds a credential.** CI must stay free and repeatable, and must not spend the 10,000-neuron daily allowance the live demo uses.
- **An eval that tests a copy of the chat turn.** If the eval builds its own instructions or tool list instead of running the production configuration, it will drift and measure nothing.
- **Gateway logs that hold incident text or names.**
- **A credential, account id or workspace id in the recording, an artifact, a job summary or gateway metadata.**
- **Judge criteria for what code can already check.**

## Constraints

- Follow the project rules in CLAUDE.md: HTTP and SSE only, never edit PROMPTS.md, no secrets in the repository, names are identities (#37), and issues referenced in commits.
- Pull-request CI today has no Cloudflare credentials, only the deploy job does. Leave it that way.
- The free account has 10,000 neurons a day, shared with the live demo, and calls fail once it runs out until 00:00 UTC.
- **Cost estimate:** about 10,000 to 15,000 neurons for a full recording.
  - A first-message case takes four or five Llama steps, a seeded case one or two, and each step costs roughly 150 neurons, since the instructions and tools are about 4,500 tokens.
  - With Workflow calls on the fake, that comes to about 10,000 to 15,000 neurons, so two or three daily runs.
  - The first run measures the real figure.
  - Claude's 32 judge calls are billed to the user's Anthropic account.
- Llama's chat temperature is 0.2, so samples differ. Scoring is per sample: the run reports the share of samples that pass each check, and the thresholds apply to those shares.
- Codex reviews are out of usage until December 19 and don't block merges.

## Approaches considered

For the deterministic severity check:

- **Score the Guide's suggested level against a label (chosen).** It tests the rating the person actually sees and acts on, with code deciding pass or fail. The cost is that it needs live recordings, since the level comes from the model.
- **Test only what gets recorded.** Pure code, free and fast, but it mostly extends tests that already exist and says nothing about whether the Guide rates incidents well. Kept as goal 2, not as the eval.
- **A code rule that computes a level from measured impact.** Exact and testable, but it reverses #31 and needs thresholds nobody has defined.

For running model evals in CI:

- **Record locally, replay in CI, plus a manual live run (chosen).** Free and repeatable on every pull request, with the cost that every prompt change needs a re-record. The user chose to have a stale recording fail CI rather than warn, accepting that a prompt pull request waits for its re-record.
- **Live calls on every pull request.** Measures the current model every time, but it is flaky, needs credentials in pull-request CI, and spends the demo's daily allowance.

For the judge and for paying for the live calls:

- **Claude judges, Llama writes the replies (chosen by the user).** The replies under test are the product's own, and moving the judge off Workers AI saves neurons. Claude's calls are billed to the user's Anthropic account.
- **gpt-oss-120b on Workers AI as the judge.** It keeps everything on Cloudflare, but spends the allowance the demo shares.
- **Claude writes the replies too during evals.** Cheap in neurons, but it would score a different model on a prompt written for Llama, not what users see. Rejected.
- **Workers Paid** ($5 a month, then $0.011 per 1,000 neurons) would let a full re-record finish in one run. The user can choose it later; nothing here depends on it.

For deciding when a recording is stale:

- **Hash what the model receives (chosen).** It goes stale only when the prompt, tools or settings change, and it hashes the same on Windows and Linux.
- **Hash the source files.** Simpler, but an unrelated edit to a large file, or a CRLF checkout, would make every case stale.

AI Gateway's own Evaluations feature was ruled out: it is deprecated for new accounts, works only in the dashboard and has no model judge, so it cannot run in CI.

## Pull requests, in order

1. **Severity rubric and recording gaps** (goals 1 and 2).
2. **Eval harness and cases** (goals 3 to 7), using the rubric from pull request 1 for its labels. Its first recording takes two or three days on the free allowance.
3. **AI Gateway** (goal 8), including the eval-run tags. It doesn't make the recording stale, because gateway options aren't hashed.
4. **Operating it** (goal 9), written after pull request 3 so it can describe the gateway.

Each pull request gets an adversarial review before it opens (independent reviewers who try to break it, findings fixed and re-reviewed), then CI and the Claude review on GitHub, then merge under the user's standing rule. Each one updates docs/DESIGN.md and README.md where behaviour changes, and the README requirements table when pull request 2 adds the evals.

## What the user does

- **Before pull request 2 merges** (only needed for the manual live run): create the `live-evals` environment with the user as required reviewer ("Prevent self-review" off, since the user both starts and approves runs) and deployment limited to `main`. Save three secrets in it:
  - `EVALS_CF_AI_TOKEN`: a Cloudflare API token with only the Workers AI permission the REST API needs (the builder names it from the docs), plus AI Gateway Run only if the gateway is made to require authentication. Never AI Gateway Read or Edit.
  - `EVALS_CF_ACCOUNT_ID`.
  - `EVALS_ANTHROPIC_API_KEY`, created in the Claude Console. A dedicated Console workspace with a monthly spend limit is a sensible guard.
- **To record locally:** set the same three values as environment variables in that terminal only (`$env:NAME = ...` in PowerShell, never `setx`, which saves them), or let the recorder ask for them.
- **During pull request 3:** after Claude's canary requests, check the `incident-guide` gateway's log in the dashboard and confirm no request or response body was stored, before the merge.
- **After pull request 3 deploys:** clear the `default` gateway's logs and turn its logging off, or delete it. Before then, check whether `incident-guide` must be created by hand; the builder confirms which from the current docs.
- Decide later whether to turn on the alerts the operating section describes.

## Left to the builder

- The exact case texts and labels, using the rubric from pull request 1. Seed cases: DESIGN.md's live examples (payments down for everyone: SEV1; half of searches failing: SEV2). Cover each level, stated levels, agreeing with a suggestion, "ask which", a resolved incident, a message with no impact yet, and Slack-style bracketed names (in the message text only).
- Confirming the recorder's path in goal 6 against the current Workers test pool and Workers AI REST docs. That includes getting each sample out of workerd, whose file system is in memory, and the REST answer's shape compared with the binding's. If the production turn can't run that way, the builder stops and says so instead of building a copy of the turn.
- How the stand-in tells the chat turn's calls from Workflow calls.
- File layout, following `src/worker/llm/judge-eval/`.
- The judge prompt's wording, within goal 5's settings.
- The pass thresholds, set from the first recording and written down with their reasons. One is fixed: goal 4's hard rule, in every sample.
- Wording of the README section and DESIGN.md entries.
