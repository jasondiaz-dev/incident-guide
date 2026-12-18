# Operating it (#13, pull request 4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A short "Operating it" section in the README (design goal 9). It covers what is monitored today, that nothing pages anyone today, what would page someone and through which dashboard settings, and how to clear the `default` gateway's old logs, given as a step. Then a check that the four pull requests met issue #13, and a last commit that closes it.

**Architecture:** Docs only. No code, configuration or account setting changes. The section is written from two sources: the code as merged (pull requests 1 to 3), and Cloudflare's docs as re-checked when it is written. The README says what each claim rests on, so a reader can tell what exists today from what would have to be turned on.

**Tech Stack:** Markdown in `README.md` and `docs/DESIGN.md`, plus `gh` for reading issue #13.

**Spec:** `docs/superpowers/specs/2026-12-17-evals-gateway-operating-design.md` (goal 9, non-goals, "What the user does"). The earlier plans are `docs/superpowers/plans/2026-12-17-evals-13-pr1-…`, `…-pr2-…` and `…-pr3-ai-gateway.md`. This plan uses pull request 3's names: `GATEWAY_ID`, `GATEWAY_LOGGING`, the metadata keys, and DESIGN.md "AI Gateway (#13)".

**Checked on 2026-12-17** (Task 1 checks these again, because the docs change):
- **Platform notifications** (`notifications/notification-available/`):
  - To create one: **Alerts** > **Platform Notifications** > **Create a Notification**.
  - The list has no type for Workers errors, Workflows, Workers AI or AI Gateway.
  - "Usage-based billing notifications are available to Pay-as-you-go accounts only."
- **Workers Issues** (`workers/observability/issues/`, `…/issues/automations/`, `…/issues/investigate/`):
  - It records a failure "When a Worker throws an uncaught exception, fails an invocation, returns a `5xx` response, or logs an error". It "groups related occurrences from the same Worker into one issue". The docs don't say what makes two occurrences related.
  - The pages don't mention Durable Objects or Workflows. So whether a `console.error` inside `IncidentAgent` (a Durable Object) or a failed Workflow step becomes an occurrence is unconfirmed.
  - To turn it on, open the Worker's **Issues** page and select **Enable issues**. With Wrangler deploys, also set `observability.issues.enabled` to `true` (Wrangler 4.134.0 or later): "Otherwise, the next deployment turns off Issues."
  - "available to all Workers accounts in open beta. It is free to use during the beta period."
  - To alert: **Automations** > **Add automation**. The destinations are Coding agent, Generic webhook, Chat and Incident management.
  - **The two triggers:**
    - "Occurrence threshold: Runs once when an issue's occurrence count crosses the configured threshold." "An occurrence-threshold automation does not run for every occurrence after the threshold."
    - "Recurrence after inactivity: Runs when an existing issue returns after the configured period without a newer occurrence." Limits: minimum occurrence threshold 1; inactivity period 1 hour to 365 days.
    - Neither is a rate. Issues has no "N per minute" window.
- **Workflows** (`workflows/reference/event-subscriptions/`, `queues/event-subscriptions/manage-event-subscriptions/`):
  - The `instance.errored` event can be delivered to a queue through an event subscription. To set one up, open **Queues**, then the queue, then the **Subscriptions** tab, or run `wrangler queues subscription create`.
  - A consumer has to act on the messages.
- **AI Gateway analytics** (`ai-gateway/observability/analytics/`):
  - The dashboard shows requests, tokens, caching, errors and cost, and can be filtered by a custom metadata key or value.
  - GraphQL dataset: `aiGatewayRequestsAdaptiveGroups`, read with an Account Analytics Read token.
  - No alerting is documented.
- **Billing** (`billing/manage/spend-management/`): spending limits and email alerts cover "Workers and Durable Objects" ("Support for more products is coming soon").
- **Gateway logs** (`ai-gateway/observability/logging/`, `…/legacy-logs/`):
  - Accounts whose first gateway was created on or after 2026-09-24 follow Workers Logs retention, which is 7 days at most.
  - Legacy Logs persist "until you delete them". To delete, open the Logs tab and select **Delete logs**.
  - **Settings** > **Logs** turns logging off for a gateway, and **Settings** > **Delete Gateway** removes one.

## Global Constraints

- Design goal 9, verbatim: "An 'Operating it' section in the README: what is monitored today, what would page someone, and how. It says plainly that nothing pages anyone today, and names what would: Workflow errors, a run of 5xx responses or uncaught exceptions, the daily Workers AI allowance running out, and AI Gateway error-rate spikes. It names the dashboard settings that would turn those into alerts, and describes clearing the `default` gateway's old logs as a step, without claiming it was done."
- Non-goal: "Setting up alerting in the Cloudflare account. The README describes it; the user decides whether to turn it on." So `wrangler.jsonc`, the code and the account stay as they are.
- The anti-goals still hold. The section names no account id, token, workspace id or gateway log content.
- **What implementers may not do:**
  - Read `.dev.vars`;
  - make model calls, or run any wrangler command that reaches the account;
  - edit `PROMPTS.md`;
  - change anything outside `README.md` and `docs/DESIGN.md`.
- **Git:**
  - Work only in `C:\Users\jason\Desktop\LLM Projects\Cloudflare agents\.worktrees\evals-13-operating`, on `claude/evals-13-operating`.
  - Commit named paths only: `git add -- <paths>`, then `git commit -m "<subject>" -m "<Refs or Closes> #13" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" -- <paths>`.
  - M1's closing commit uses "Closes #13"; every other commit, before or after it, uses "Refs #13". The pull request description at M1 also says "Closes #13".
  - Never `git commit -a`, never stash, never switch branches.

## Review Focus

1. **A claim that something alerts today, or that a setting exists, that the docs or code don't support.** A plausible menu name that isn't real is the likeliest slip. So is an Issues automation described as firing on a rate, or on every occurrence, when an Occurrence threshold fires once per issue. Coverage the docs don't state, such as Durable Objects and Workflows, is another. Task 2's verification checks each named setting and trigger against the Task 1 notes.
2. **Turning on Workers Issues in the dashboard only.** Every deploy uses Wrangler (CI and `npm run deploy`), so the next deploy turns Issues off unless `wrangler.jsonc` sets `observability.issues.enabled`. The README must say so. Task 2.
3. **A free-plan reader following a step that only paid plans have.** Usage-based billing notifications are Pay-as-you-go only, and billing alerts don't cover Workers AI. Task 2.
4. **Wording that implies the `default` gateway's logs were cleared or the gateway deleted.** It must read as a step to take, covering both log systems: Legacy Logs need deleting, and Workers Logs retention expires within 7 days. Task 2.
5. **Describing logging in a way that doesn't match what pull request 3 left in effect.** That is either the payload header or logging turned off, per `GATEWAY_LOGGING` and DESIGN.md's canary result. Tasks 0 and 2.

## Rulings

1. **Placement:** `## Operating it` goes after "Live evals" (added by pull request 2a, after "Deploy") and before "Reference". Running and deploying come first, then operating.
2. **Each alert route is named from the docs, and each says what it needs and what it can't do:**
   - **Issues automations pair both triggers.** An Occurrence threshold (1) catches a new error once. A Recurrence after inactivity (1 hour, the shortest allowed) catches it again when it comes back after a quiet hour, such as the next day's quota error. The README says the alert fires on a new or returning error, not on a rate.
   - **5xx responses and uncaught exceptions:** Workers Issues with those two automations. Issues has no rate window, so "a run of 5xx" alerts as soon as its issue first occurs. An alert on a rate would need a scheduled check like the AI Gateway row's. That is described, not built.
   - **Workflow errors:** an event subscription for `instance.errored` on a queue with a consumer. Issues might catch them too, if a failed step is logged as an error and if Issues covers Workflow invocations. Task 1 checks the first; the README marks the second unconfirmed unless Task 1 finds it documented.
   - **The daily allowance:** every chat error goes through one `console.error("chat error", …)` in `describeChatError`, inside `IncidentAgent` (a Durable Object). An Issues automation catches the quota error only as "any chat error". The docs don't say whether Issues gives it an issue of its own, or covers Durable Objects at all. The README says exactly that. Logging the quota error on its own line would be a code change, which is out of scope here.
   - **AI Gateway error rate:** there is no Cloudflare alert for it. A Cron Trigger Worker that reads `aiGatewayRequestsAdaptiveGroups` and posts to the on-call destination would be one. It is described, not built.
3. **Nothing is turned on here.** The design leaves alerting to the user. The README gives the exact config line Issues needs, and why.
4. **Caching and rate limits.** The issue's first bullet names them. The README's gateway paragraph says caching is off on purpose (each chat prompt carries the live record) and that model use is rate limited by the Worker's own `AI_LIMITER` (#7), not by the gateway. The Done-when check (Task 1) counts that as met by decision and reports it to the user before the merge.
5. **Only the last commit closes the issue.**
   - Task 2's commit holds the README section, the DESIGN.md entry and the "How it uses Cloudflare" row. It uses "Refs #13", and is made only after Task 1 finds no gap.
   - The closing commit is made in M1, after the adversarial review. It holds any review fixes, plus the DESIGN.md line "The Cloudflare docs behind README's Operating it were last checked on <date>", written when the review re-checks them. So it always has something to change, and it uses "Closes #13". Every other commit uses "Refs #13".
   - If CI or the GitHub review needs a change after M1, the fix commit uses "Refs #13", and updates the "last checked on" date line if the docs were re-checked. #13 still closes when the pull request merges, through M1's commit and the description.
6. **DESIGN.md gets a short "Operating it (#13)" subsection.** It points to the README and records that alerting is the user's choice. M1's closing commit adds the date the docs were last checked (ruling 5). It doesn't repeat the README.

## File Structure

| File | Responsibility |
|---|---|
| `README.md` | `## Operating it`, and an "Operations" row in "How it uses Cloudflare" |
| `docs/DESIGN.md` | `### Operating it (#13)` under "AI Gateway (#13)" |

---

### Task 0: Baseline

- [ ] Start only when pull request 3 has merged, its step M4 result is on main, and the user has reported pull request 3's M7.1 check (a live chat message, then the `incident-guide` log). If M7.1 found a stored body, its follow-up pull request (`claude/evals-13-gateway-logging`) must have merged too. Otherwise stop and report. Then run `git fetch origin` in the main checkout, then `git worktree add -b claude/evals-13-operating "C:\Users\jason\Desktop\LLM Projects\Cloudflare agents\.worktrees\evals-13-operating" origin/main`. Work only there. Run `npm ci`.
- [ ] Run `npm run typecheck`, `npm test` and `npm run build`. Expected: all pass.
- [ ] **Read what pull request 3 left in effect:**
  - `grep -n "GATEWAY_LOGGING" src/worker/llm/gateway.ts`;
  - DESIGN.md "AI Gateway (#13)", for the canary result.

  Note the mode, `"metadata-only"` or `"off"`. If DESIGN.md still says "Result: to be filled in", stop and report: the README can't say how bodies are kept out until the canary has run.

### Task 1: The facts, and issue #13 against what was built

This task is read-only. Its notes go in the task report and are the only source for Task 2's claims.

- [ ] **Step 1: Re-check the docs.** Read each page in "Checked on 2026-12-17". Note any change to a menu name, trigger, destination, plan limit or retention figure. A change means Task 2 uses the new wording. For Workers Issues, also note, with a quote for each:
  - (a) whether the docs now say Issues covers Durable Object invocations and Workflow steps. If they don't, Task 2 marks both as unconfirmed.
  - (b) how occurrences are grouped into issues: by message, by stack, by error type, or not stated;
  - (c) both triggers' wording, and their limits (the minimum threshold and the inactivity period's range).
- [ ] **Step 2: Inventory the code.** For each check, note the file and line:
  - `grep -n "observability" wrangler.jsonc`: Workers Logs is on, and `issues` isn't set.
  - `grep -n "console.error" src/worker/llm/model.ts`: `describeChatError` logs every chat error, the quota one included, on the same `"chat error"` line.
  - `grep -rn "describeChatError" src/worker --include=*.ts`: it runs inside `IncidentAgent`, a Durable Object, not in the Worker's `fetch` (ruling 2).
  - `grep -rn "console.error\|console.warn" src/worker/workflows src/worker/agents/incident-agent.ts`: whether a failed Workflow step is logged as an error (Issues sees `console.error`) or only shown on the record.
  - `grep -n "AI_LIMITER" wrangler.jsonc docs/DESIGN.md`: the limit and its reach.
  - The `GET /api/health` route in `docs/REFERENCE.md`, and what it returns, from `src/worker/index.ts`.
  - That each incident's Workflow steps and their failures show on the record, from `test/workflows.test.ts` "shows a failed step on the record, and can be started again".
- [ ] **Step 3: Read the issue.** `gh issue view 13 --json title,body,state,comments`.
  - If the body or a comment has a "Done when" list, check every item.
  - Otherwise check its three bullets, as below.

  For each item, cite the file or test that meets it:

  | Item | Met by |
  |---|---|
  | Workers AI calls through AI Gateway, for request logs, cost and latency analytics | Pull request 3: `src/worker/llm/gateway.ts`, `gateway.test.ts`, `test/gateway.test.ts`, DESIGN.md "AI Gateway (#13)". Logs metadata-only or off (as Task 0 found), analytics by the `prompt` tag. |
  | …caching and rate limits | By decision (ruling 4): caching off with its reason; model use limited by `AI_LIMITER`. |
  | 10 to 20 eval cases for the system prompt and tool calls, run in CI | Pull request 2b: `src/worker/llm/chat-eval/cases.json`. Count them: `node -e "console.log((j=>(Array.isArray(j)?j:j.cases).length)(JSON.parse(require('fs').readFileSync('src/worker/llm/chat-eval/cases.json','utf8'))))"` should give 10 to 20 (16 planned). `chat-eval.test.ts` runs in `npm test`, which `ci.yml`'s `check` job runs. |
  | Prompt changes measured, not guessed | A stale recording fails CI, and `npm run record:evals` and Live evals re-record. Severity rubric and recording rules: pull request 1. |
  | An "operating it" section: what is monitored and what would page someone | Task 2 |

- [ ] **Step 4: Decide.** Every item met, or met by a stated decision → go on to Task 2. Any gap → stop. Report the gap to the main session, and make no commit.

### Task 2: The "Operating it" section

**Files:** Modify `README.md` and `docs/DESIGN.md`.

- [ ] **Step 1: Write `## Operating it`** in `README.md`, placed by ruling 1. Use Task 1's notes and nothing else. It has three short parts.
  - **What is monitored today.** One line each, saying where to look:
    - Workers Logs (on in `wrangler.jsonc`) and the Worker's metrics;
    - each incident's Workflow steps on its record, and the Workflows pages for `incident-guide-open` and `incident-guide-postmortem`;
    - `incident-guide`'s Analytics (requests, tokens, errors and cost, split by the `prompt` metadata) and its logs, which are metadata only or off, as Task 0 found;
    - Workers AI usage;
    - the chat's own messages for a Workers AI error or the used-up allowance;
    - the rate limiters' 429s;
    - `GET /api/health`;
    - CI (tests, and the chat eval replay) and the Live evals runs.
  - **What would page someone.**
    - First, the sentence "Nothing pages anyone today: no alert or notification is set up, so a failure is noticed only when someone looks."
    - Then a table with columns **Signal**, **Seen today in** and **What would alert, and where to turn it on**, with one row each for:
      1. Workflow errors;
      2. a run of 5xx responses or uncaught exceptions;
      3. the daily Workers AI allowance running out;
      4. AI Gateway error-rate spikes.
    - Each third cell uses ruling 2's route, with the dashboard path in bold as the docs spell it, and says what isn't built (a queue consumer, a Cron Trigger Worker).
    - Every cell that uses Issues:
      - names both automations, **Occurrence threshold** and **Recurrence after inactivity**, with ruling 2's values;
      - says the alert fires once when an error first appears, and again when it returns after a quiet period, never on a rate;
      - marks Durable Object or Workflow coverage "unconfirmed in the docs", unless Task 1 found it documented.
    - The 5xx row's cell ends with the `wrangler.jsonc` line `"observability": { "enabled": true, "issues": { "enabled": true } }` and why that line is needed (Review Focus 2). The other Issues cells point to it.
    - The allowance row says:
      - the allowance is 10,000 neurons a day, reset at 00:00 UTC;
      - Workers Paid lets calls continue;
      - usage-based billing notifications are for Pay-as-you-go accounts only, and billing email alerts cover Workers and Durable Objects, not Workers AI (Review Focus 3);
      - an Issues automation would catch it only as "any chat error", because every chat error is logged on the same line (ruling 2).
  - **AI Gateway logs.**
    - How bodies are kept out, as Task 0 found.
    - Caching is off, and why; model use is limited by `AI_LIMITER` (ruling 4).
    - Then the step, worded as something to do (Review Focus 4). In **AI** > **AI Gateway** > `default`, check that **Analytics** shows no requests since pull request 3 deployed. Then either delete its logs (**Logs** > **Delete logs**, where offered) and turn its **Settings** > **Logs** off, or **Settings** > **Delete Gateway**. Where there is no Delete logs option, the entries expire within 7 days. A request that names `default` would create it again.
- [ ] **Step 2: The "How it uses Cloudflare" row.** Add a row: **Operations** | AI Gateway analytics by prompt, Workers Logs, and each incident's Workflow steps; nothing pages anyone yet ([Operating it](#operating-it)) | [#13](https://github.com/tacomaboy/cf_ai_incident_guide/issues/13).
- [ ] **Step 3: DESIGN.md.** Add `### Operating it (#13)` at the end of "AI Gateway (#13)", in three to five lines:
  - the README section holds the details;
  - turning alerts on is the user's choice (the design's non-goal), and `wrangler.jsonc` stays as it is;
  - no Cloudflare alert exists for AI Gateway error rates, and Issues alerts on new or returning errors, not rates.

  It has no "docs checked on" line yet. M1's closing commit adds it (ruling 5).
- [ ] **Step 4: Verify.** Run `awk '/^## Operating it/,/^## Reference/' README.md > "$TMP/operating.md"`, with `$TMP` set to the scratchpad, then:
  - `grep -n "^## " README.md`. Expected: `## Operating it` appears once, after the Live evals section (pull request 2a, after Deploy) and right before `## Reference`.
  - `grep -c "Nothing pages anyone today" "$TMP/operating.md"`. Expected: `1`.
  - `grep -c -i -E "workflow|5xx|uncaught|allowance|error rate|error-rate" "$TMP/operating.md"`. Expected: at least 5. Read the table: it has exactly four signal rows.
  - Every bold dashboard path in the section matches Task 1's notes word for word. A path not in the notes is removed (Review Focus 1).
  - `grep -n "issues" "$TMP/operating.md"` shows the `wrangler.jsonc` line and the next-deploy warning.
  - `grep -c "Recurrence after inactivity" "$TMP/operating.md"`. Expected: at least 1. `grep -n -i -E "per minute|rate of|every occurrence" "$TMP/operating.md"`. Expected: no hit that says an Issues automation fires on a rate or on every occurrence.
  - If Task 1 found no documented Durable Object or Workflow coverage, `grep -n -i "unconfirmed" "$TMP/operating.md"` shows it in the allowance and Workflow rows.
  - `grep -n -i -E "cleared|deleted|was turned off|were removed" "$TMP/operating.md"`. Expected: no hit that says the `default` gateway's logs were cleared or the gateway deleted.
  - Every relative link and `#anchor` in the section and the new row resolves to an existing file or heading.
  - `git diff --stat` lists only `README.md` and `docs/DESIGN.md`.
- [ ] **Step 5: Commit.** Paths: `README.md docs/DESIGN.md`. Subject: `Say what is monitored and what would page someone`. The second `-m` is `Refs #13`. The issue is closed by M1's last commit (ruling 5).

---

## Main-session and user steps (not for an implementer subagent)

- [ ] **M1 (main session): review, and the closing commit.**
  - Run the adversarial review, checking every claim in the section against the current docs and the code.
  - Make one final commit (ruling 5), with paths `README.md docs/DESIGN.md`, subject `Fix review findings and date the Operating it docs check` (or `Date the Operating it docs check` if there were no findings), and second `-m` `Closes #13`. It holds:
    - every review fix;
    - DESIGN.md "Operating it (#13)"'s line "The Cloudflare docs behind README's Operating it were last checked on <today's date>".

    Any commit made before it during the review uses "Refs #13".
  - Then push `claude/evals-13-operating` and open pull request 4. Its description includes Task 1's table and the line "Closes #13".
- [ ] **M2 (main session): before the merge, tell the user how each part of #13 was met.** In particular:
  - caching is off on purpose, and rate limits come from the Worker's limiters, not the gateway's;
  - the alerts are described, not turned on;
  - the `default` gateway's cleanup is pull request 3's step M7, which the user does.
- [ ] **M3 (main session):** after CI and the Claude review, merge under the user's standing rule. If either needs a change after M1's closing commit, follow ruling 5's last bullet.
- [ ] **M4 (main session):** run `gh issue view 13 --json state`. Expected: `CLOSED`.
  - If it's still open, close it with `gh issue close 13 --comment "<the four pull requests and the Task 1 table>"`.
  - Then report the #13 worktrees under `C:\Users\jason\Desktop\LLM Projects\Cloudflare agents\.worktrees\` to the user: `evals-13` (pull request 1), `evals-13-live-run` (2a), `evals-13-harness` (2b), `evals-13-gateway` (3), `evals-13-operating` (4), and `evals-13-gateway-logging` if pull request 3's M7.1 needed it. The user's rule is that worktrees aren't removed and remote branches aren't deleted unasked.
    - First run `git fetch origin` in the main checkout. Then check each worktree with `git -C <path> status --short`, and check that its branch is merged: `git branch --merged origin/main` in the main checkout lists it.
    - Tell the user which are merged and clean, and which hold changes or untracked files (plan files edited after pull request 1, for example), and ask whether to remove the clean ones.
    - Only on the user's yes, remove each clean, merged one with `git worktree remove <path>`, never `--force`. Never delete a remote branch.
- [ ] **User (later, optional):** decide whether to turn on any of the alerts the section describes.
