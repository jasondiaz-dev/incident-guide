# Severity rubric and recording gaps (#13, pull request 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One severity rubric shared by the chat prompt and `set_severity`, and a `severitiesStated` that records the level a change moves to and records nothing, without the judge, for two levels or a level off the scale (design goals 1 and 2).

**Architecture:** The rubric becomes `SEVERITY_RUBRIC` beside `SEVERITIES` in `src/shared/incident.ts`; the prompt and the tool description quote its one-line form. `severitiesStated` returns a discriminated result (`level`, `none`, `unclear`) instead of a list. `set_severity` (chat) and the Slack severity pre-check ask the Gemma judge only when the rules find no level, and `set_severity`'s strings move into `TOOL_TEXT` in a new `src/worker/llm/tool-text.ts`, which pull request 2 extends and hashes. The judge eval's cases, prompts and fingerprint stay byte-identical, so its recording stays current and CI stays green with no re-record.

**Tech Stack:** TypeScript, Workers + Agents SDK, AI SDK 7 `tool()`, Vitest projects `unit` (Node) and `workers` (`@cloudflare/vitest-pool-workers`). No external API is added or changed, so nothing here is pinned from Cloudflare or Anthropic docs.

**Spec:** `docs/superpowers/specs/2026-12-17-evals-gateway-operating-design.md` (goals 1 and 2; "How severity works today")

## Global Constraints

- "The scale is SEV1 to SEV3 (`SEVERITIES` in `src/shared/incident.ts`). There is no SEV0 or SEV4."
- Rubric wording, verbatim: "SEV1: most customers affected or data at risk; SEV2: a key feature broken for many customers; SEV3: limited impact or a workaround exists". The "critical/major/minor" wording goes.
- "#31 decided that severity is only what a person says; this work keeps that."
- "A change of level records the level it changes to: 'downgrade from SEV1 to SEV2' and 'sev1 -> sev2' record SEV2, 'bump it to SEV1, it was SEV2' records SEV1."
- "'Yes' to a reply that names two levels records neither; the Guide asks which one." "SEV0, SEV4 and P0 still record nothing (the scale stays SEV1 to SEV3)."
- "These hold end to end, the Gemma judge included." The distinct result "skips the judge, and `set_severity` answers with an error telling the model to ask which level is meant."
- "With no impact described yet, the Guide asks what is affected instead of suggesting a level", in the prompt rule and in the `set_severity` refusal, "so the two don't contradict each other".
- A stale judge recording fails CI (`judge-eval.test.ts` throws; the user's choice). This PR must leave `judge.ts`, `pendingSummary`, `judgeContext`, `cases.json`, `suspect-lists.json` and `verdicts.*.json` unchanged.
- Pull-request CI calls no model and holds no credential. No `npm run record:*`, no Workers AI or Anthropic calls, no wrangler command that reaches the account. Never read `.dev.vars`. Never edit `PROMPTS.md`.
- Work only in `C:\Users\jason\Desktop\LLM Projects\Cloudflare agents\.worktrees\evals-13` on `claude/evals-13`. Commit named paths only: `git add -- <paths>`, then `git commit -m "<subject>" -m "Refs #13" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" -- <paths>`. Never `git commit -a`, never stash.

## Review Focus

1. A Guide reply that names the old level as well as the new one, then "yes" ("Should I move it from SEV2 to SEV1?", "This was SEV2; I'd now suggest SEV1. Should I set it?"), records the new level. A range or change the Guide only states ("Severity here runs from SEV1 to SEV3.", "I'd move it from SEV2 to SEV1."), then "ok" or "yes", records neither. Task 2.
2. One level with an old-level word ("It was SEV2 all along") still records it: old-level words only decide between two or more levels. Task 2.
3. Lookalikes are not off the scale ("SEV12", "p2p", "P95 latency doubled", "P10 tickets are piling up"), and a negated or asked off-scale level ("It's not a SEV0", "Is this a SEV0?") is no level at all. Task 2.
4. A severity already on the record survives an unclear message: a call for the current level answers "already", any other is refused, and nothing reaches the judge. Task 3.
5. In Slack, an extraction of a change's old level ("sev1 -> sev2" extracted as SEV1, and Slack's encoded "sev1 -&gt; sev2" read the same way), or of any level beside SEV0, records nothing and asks no judge, while the new level still records. A person who @mentioned the Guide is told it wasn't recorded. Task 3.

## File Structure

| File | Responsibility |
|---|---|
| `src/shared/incident.ts` | `SEVERITY_RUBRIC`, `SEVERITY_RUBRIC_LINE` |
| `src/worker/llm/prompt.ts` | The chat prompt's severity rule |
| `src/worker/llm/stated.ts` | `SeverityStated`, `severitiesStated`, `statedButUnrecorded`'s severity hint |
| `src/worker/llm/severity-stated.test.ts` (new) | Severity phrasings added by #13, kept out of the judge eval's capture |
| `src/worker/llm/tool-text.ts` (+ test, new) | `TOOL_TEXT` (only `set_severity` in this PR), `fillText` |
| `src/worker/llm/tools.ts` | `ToolContext.severitiesStated`, `set_severity`'s description and guard |
| `src/worker/agents/incident-agent.ts` | The three places that build `severitiesStated`, and the Slack severity pre-check |
| `src/worker/llm/judge-eval/case-mapping.ts` (+ test) | Mapping the new result to the same judge cases |
| `test/severity.test.ts` (new) | The design's phrases through the real chat route and Slack |
| `docs/DESIGN.md`, `README.md`, `docs/REFERENCE.md`, `src/worker/llm/judge-eval/README.md` | Docs |

## Rulings (decisions the design left to the builder)

- **Rubric home:** `src/shared/incident.ts`, beside `SEVERITIES`, as a `Record<Severity, string>` so a level can't exist without its description, plus the derived one-line form. Pull request 2's eval labels cite the same constant.
- **Tool description:** `Set the incident severity to the level a person gave or agreed to. ${SEVERITY_RUBRIC_LINE}.` It says only what code already enforces (#31).
- **Change of level:** found by old-level markers, not by a "to" target rule. "SEV2 for now, though it could go to SEV1" must not record SEV1 on a "yes", and a target rule would record it.
- **Ranges in the Guide's reply:** in the Guide's reply (`questionsCount: true`), "from" and "to" mark an old level only inside a sentence that asks ("Should I move it from SEV2 to SEV1?"). Was, were, used to be, instead of, rather than and the arrows count in every sentence, since none of them writes a range. A statement such as "Severity here runs from SEV1 to SEV3." is a range, not a change, and a plain "ok" to it would otherwise record SEV3 with no judge to catch it. The cost is on the safe side: a change the Guide states rather than asks ("I'd move it from SEV2 to SEV1.") reads as two levels, and a "yes" records neither. In a person's message, from and to count everywhere, since asked sentences are already skipped.
- **No range in what the model reads:** the prompt and `TOOL_TEXT` say "SEV1, SEV2 or SEV3" (or "SEV1, SEV2 and SEV3"), never "SEV1 to SEV3", so the Guide has no range wording to echo. Tests pin it.
- **Off the scale:** any off-scale mention makes the whole result unclear, even beside an on-scale level. A P-scale that starts at P0 shifts what P1 means ("Downgrade from P0 to P1").
- **The judge is skipped whenever the rules find a level or an unclear one**, not only for unclear. A call for a level other than the stated one is refused as "They said X, not Y." with no judge. Otherwise a call for a change's old level could reach Gemma and be applied or held, and the design wants the phrases to hold "end to end, the Gemma judge included". This applies in chat and in the Slack pre-check. The judge is still asked when the rules find no level (amended by ruling T3-R1: see Produces).
- **Two refusals for an unclear level:** `twoLevels` when the result holds two or more levels. It names them and asks which, because the design's "ask which" reply "names exactly the two levels in question", and pull request 2 scores it that way. `offScale` otherwise (only off-scale levels, or one on-scale level beside an off-scale one), asking which of SEV1, SEV2 or SEV3.
- **Slack notice:** when the Slack pre-check refuses without the judge, a mentioned person still hears that nothing was recorded. The operation's summary goes into `heard.asked` (unless the record already holds that level), so the existing "Not recorded, since your message doesn't say to: …" notice (`slack-reply.ts`) carries it. Before this PR, that path reached the judge and usually produced the notice.
- **Strings:** this PR moves only `set_severity`'s seven strings into `TOOL_TEXT`. Pull request 2 moves every other tool's strings and the shared helpers' (`hold`, `fieldRefusal`, `changedWhileJudging`, `cleanText`, `parseTime`, `startsAfter`, `STATUS_NOT_STATED`) into the same object as part of its fingerprint. Templates use `{name}` placeholders filled by `fillText`, not functions, so `TOOL_TEXT` is plain JSON that pull request 2 can hash.
- **No impact yet:** the model decides whether impact has been described, in both the prompt and the one refusal text. Code does not pick the text by `impactStated` or `record.impact`: `impactStated`'s word list misses "The payments page is down for everyone", DESIGN.md's SEV1 example.
- **Prompt additions beyond the design's wording:** "Suggest one level, never two". When someone names two levels, ask which of the two they mean. When they name one off the scale, ask which of SEV1, SEV2 or SEV3 they mean. All three follow from the new "yes" rule.
- **Plan files:** Task 0 commits the four #13 plans to this branch, as the project commits its plans ("Plan: …" commits). The worktrees for pull requests 2 to 4 are cut from origin/main and need them there.
- **Judge eval:** new severity phrasings live in `severity-stated.test.ts`, not `stated.test.ts`. `npm run judge:cases` builds the eval from `stated.test.ts`'s calls only. These phrasings never reach the judge (a level or unclear result skips it). Adding them there would change the 300-case sample and need a live re-record. Existing `severitiesStated` tests keep their names, order and arguments, and only their expected values change shape. `mapGateCall` maps `level` to `[level]`, `none` to `[]` and `unclear` to no cases, so `judge:cases` regenerates byte-identical files and `judgeFingerprint()` is untouched.
- **Docs example:** DESIGN.md's stale "let's go with a SEV2 for now" becomes "let's treat it as priority one". A test pins that the rules still refuse it.
- **Main:** no merge of `origin/main` unless it touches a file this plan modifies. Its only new commits at writing (#81) touch `workflow-prompts.ts`.

---

### Task 0: Baseline

- [ ] Run `git status --short -- docs/superpowers/plans`. If it lists any of the four #13 plans (`2026-12-17-evals-13-pr1-severity-rubric.md`, `-pr2-eval-harness.md`, `-pr3-ai-gateway.md`, `-pr4-operating-guide.md`), commit them: `git add -- <those paths>`, then `git commit -m "Plan: evals, AI Gateway and an operating guide" -m "Refs #13" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" -- <those paths>`. Expected: the same command then prints nothing. If it prints nothing at the start, the main session already committed them, so skip the commit.
- [ ] Run `git fetch origin` and `git diff --stat HEAD...origin/main`. If any file in the File Structure table is listed, run `git merge --no-edit origin/main` and re-baseline. Otherwise don't merge.
- [ ] Run `npm ci` (this worktree's `node_modules` starts empty). Then run `npm test`. Expected: Vitest `Test Files  63 passed (63)`, `Tests  1919 passed (1919)`, then node:test `pass 20`, `fail 0`. Run `npm run typecheck`. Expected: exit 0, no output after `tsc -b`.

### Task 1: One severity rubric, and the prompt's severity rule

**Files:** Modify `src/shared/incident.ts`, `src/worker/llm/prompt.ts`, `src/worker/llm/tools.ts`, `docs/DESIGN.md`. Test: `src/worker/llm/prompt.test.ts`, `src/worker/llm/tools.test.ts`.

**Interfaces:**
- Produces: `export const SEVERITY_RUBRIC: Readonly<Record<Severity, string>>` and `export const SEVERITY_RUBRIC_LINE: string` (the levels joined as `"<level>: <text>"` with `"; "`, no final period), in `src/shared/incident.ts`.

- [ ] **Step 1: Write the failing tests.** In `prompt.test.ts`, change line 326's assertion to `expect(prompt).toContain("While the incident is open and severity isn't set, help them choose one.")`, and add:
```ts
describe("severity in the prompt (#13)", () => {
  const prompt = chatInstructions(blankIncident("inc"), new Date("2026-12-17T10:00:00Z"), "UTC");
  it("gives the levels from the one rubric", () => {
    expect(SEVERITY_RUBRIC_LINE).toBe(
      "SEV1: most customers affected or data at risk; SEV2: a key feature broken for many customers; SEV3: limited impact or a workaround exists",
    );
    expect(prompt).toContain(`The levels: ${SEVERITY_RUBRIC_LINE}.`);
    expect(prompt).not.toMatch(/\b(?:critical|major|minor)\b/i);
  });
  it("asks what is affected before suggesting a level, and suggests one level only", () => {
    expect(prompt).toContain("If nobody has said yet what is affected, ask what is affected instead of suggesting a level");
    expect(prompt).toContain("Suggest one level, never two");
    expect(prompt).toContain("When someone names two levels, ask which of the two they mean.");
    expect(prompt).toContain("ask which of SEV1, SEV2 or SEV3 they mean");
    expect(prompt).not.toMatch(/\bSEV\d\s*(?:to|->|→|=>)\s*SEV\d/i); // no range for the Guide to echo
  });
});
```
In `tools.test.ts`:
```ts
it("describes set_severity's levels with the one rubric (#13)", () => {
  expect(setup().tools.set_severity.description).toBe(
    `Set the incident severity to the level a person gave or agreed to. ${SEVERITY_RUBRIC_LINE}.`,
  );
});
```
- [ ] **Step 2: Run them.** `npx vitest run --project unit src/worker/llm/prompt.test.ts src/worker/llm/tools.test.ts`. Expected: FAIL. `SEVERITY_RUBRIC_LINE` is not exported.
- [ ] **Step 3: Implement.** Add the two constants after `Severity`, with the three texts above. In `chatInstructions`, line 25 keeps its first two sentences and the commander sentence. The severity sentence moves to a new bullet right after it, with this exact copy:
```
- While the incident is open and severity isn't set, help them choose one. If nobody has said yet what is affected, ask what is affected instead of suggesting a level: a level from nothing is a guess. Once they have, suggest one level so they can confirm it, with a short reason in your own words taken from the impact they described. Suggest one level, never two: a yes to two levels records neither. The levels: ${SEVERITY_RUBRIC_LINE}. When someone names two levels, ask which of the two they mean. There is no SEV0 or SEV4: when someone names a level that isn't SEV1, SEV2 or SEV3, ask which of SEV1, SEV2 or SEV3 they mean.
```
In `tools.ts`, set `set_severity`'s description to the template in the test.
- [ ] **Step 4: Run them.** Same command. Expected: PASS. Then run `npm run typecheck` (expected: exit 0) and `npm test`. Expected: Vitest `Test Files  63 passed (63)`, `Tests  1922 passed (1922)`, then node:test `pass 20`, `fail 0`.
- [ ] **Step 5: DESIGN.md.** Under "Severity and roles only as stated (#31)", add a sub-bullet after the `set_severity` one. It says the levels are defined once (`SEVERITY_RUBRIC` in `src/shared/incident.ts`) and quoted by the chat prompt and `set_severity`'s description. With no impact described yet, the prompt has the Guide ask what is affected instead of suggesting a level, and it suggests one level, never two (#13).
- [ ] **Step 6: Commit.** Paths: `src/shared/incident.ts src/worker/llm/prompt.ts src/worker/llm/tools.ts src/worker/llm/prompt.test.ts src/worker/llm/tools.test.ts docs/DESIGN.md`. Subject: `Use one severity rubric in the prompt and set_severity's description`.

### Task 2: What `severitiesStated` returns

**Files:** Modify `src/worker/llm/stated.ts`, `src/worker/llm/tools.ts`, `src/worker/agents/incident-agent.ts`, `src/worker/llm/judge-eval/case-mapping.ts`, `src/worker/llm/stated.test.ts` (expected values only), `src/worker/llm/tools.test.ts` (context shapes only), `src/worker/llm/judge-eval/case-mapping.test.ts`, `docs/DESIGN.md`, `docs/REFERENCE.md`, `src/worker/llm/judge-eval/README.md`. Create `src/worker/llm/severity-stated.test.ts`.

**Interfaces:**
- Produces, in `stated.ts`: `export type SeverityStated = { kind: "level"; level: Severity } | { kind: "none" } | { kind: "unclear"; levels: Severity[] }` and `export function severitiesStated(message: string, previousGuideReply: string): SeverityStated`. `levels` holds the levels it could mean, in `SEVERITIES` order, and can be empty (only off-scale levels).
- Produces, in `tools.ts`: `ToolContext.severitiesStated: SeverityStated` (same field name).

- [ ] **Step 1: Write the failing tests.** Create `severity-stated.test.ts`. Its header comment says why it isn't in `stated.test.ts`: `judge:cases` builds the judge eval from that file's calls, and these phrasings never reach the judge.
```ts
const level = (severity: Severity): SeverityStated => ({ kind: "level", level: severity });
const unclear = (...levels: Severity[]): SeverityStated => ({ kind: "unclear", levels });
const NONE: SeverityStated = { kind: "none" };

describe("severitiesStated: a change of level records the level it changes to (#13)", () => {
  it.each<[string, string, SeverityStated]>([
    ["downgrade from SEV1 to SEV2", "", level("SEV2")],
    ["bump it to SEV1, it was SEV2", "", level("SEV1")],
    ["sev1 -> sev2", "", level("SEV2")],
    ["SEV1 → SEV2", "", level("SEV2")],
    ["SEV3 => SEV2", "", level("SEV2")],
    ["sev1 -&gt; sev2", "", level("SEV2")], // as Slack sends a typed "->"
    ["SEV3 =&gt; SEV2", "", level("SEV2")],
    ["Downgrade SEV1 to SEV2", "", level("SEV2")],
    ["Lower it to SEV3 from SEV2", "", level("SEV3")],
    ["It was SEV2, now it's SEV1", "", level("SEV1")],
    ["Make it SEV2 instead of SEV1", "", level("SEV2")],
    ["P2 rather than P1", "", level("SEV2")],
    ["It was SEV2 all along", "", level("SEV2")], // Review Focus 2
    ["yes", "Should I move it from SEV2 to SEV1?", level("SEV1")], // Review Focus 1
    ["yes", "This was SEV2; I'd now suggest SEV1. Should I set it?", level("SEV1")],
  ])("%j after %j", (message, reply, want) => expect(severitiesStated(message, reply)).toEqual(want));
});

describe("severitiesStated: two levels, or one off the scale, are unclear (#13)", () => {
  it.each<[string, string, SeverityStated]>([
    ["yes", "SEV2, though it could become SEV1. Who is running the incident?", unclear("SEV1", "SEV2")],
    ["SEV1 or SEV2, not sure", "", unclear("SEV1", "SEV2")],
    ["SEV1-SEV2", "", unclear("SEV1", "SEV2")],
    ["from SEV1 to SEV2, or maybe SEV3", "", unclear("SEV2", "SEV3")],
    ["SEV0", "", unclear()],
    ["SEV4", "", unclear()],
    ["P0", "", unclear()],
    ["It's a sev zero", "", unclear()],
    ["severity 4", "", unclear()],
    ["Downgrade from P0 to P1", "", unclear("SEV1")],
    ["yes, SEV0", "Should I set SEV1?", unclear()],
    ["yes", "Is this a P0?", unclear()],
    ["ok", "Severity here runs from SEV1 to SEV3. What is affected?", unclear("SEV1", "SEV3")], // a range the Guide states
    ["yes", "I'd move it from SEV2 to SEV1. Should I?", unclear("SEV1", "SEV2")], // a change the Guide states, not asks
  ])("%j after %j", (message, reply, want) => expect(severitiesStated(message, reply)).toEqual(want));

  it.each([
    "SEV12 is not a thing, p2p is fine",
    "P95 latency doubled",
    "P10 tickets are piling up",
    "It's not a SEV0",
    "Is this a SEV0?",
    "let's treat it as priority one", // DESIGN.md's example of a phrase the rules refuse (#57)
  ])("finds no level in %j", (message) => expect(severitiesStated(message, "")).toEqual(NONE)); // Review Focus 3
});

describe("statedButUnrecorded with a change of level (#13)", () => {
  it("names the level a change records, and nothing for an unclear one", () => {
    expect(statedButUnrecorded({ severity: "SEV1", roles: {} }, "downgrade from SEV1 to SEV2", "", "Priya")).toEqual(["severity SEV2"]);
    expect(statedButUnrecorded({ severity: null, roles: {} }, "yes", "SEV2, though it could become SEV1.", "Priya")).toEqual([]);
    expect(statedButUnrecorded({ severity: null, roles: {} }, "SEV0", "", "Priya")).toEqual([]);
  });
});
```
In `stated.test.ts` lines 17-82, change only the expected values: `["SEVn"]` becomes `{ kind: "level", level: "SEVn" }` and `[]` becomes `{ kind: "none" }`. Test names, row order and arguments stay as they are, and no call is added. In `case-mapping.test.ts`, give the two existing `severitiesStated` calls `result: { kind: "level", level: "SEV2" }` and `result: { kind: "none" }`, and add `it("maps an unclear result to no cases")` holding `expect(mapGateCall({ fn: "severitiesStated", test: "unclear", args: ["yes", "SEV2, though it could become SEV1."], result: { kind: "unclear", levels: ["SEV1", "SEV2"] } })).toEqual([])`. In `tools.test.ts`, the default context becomes `severitiesStated: { kind: "none" }` and both `allowed: { severitiesStated: ["SEV2"] }` become `{ kind: "level", level: "SEV2" }`.
- [ ] **Step 2: Run them.** `npx vitest run --project unit src/worker/llm/severity-stated.test.ts src/worker/llm/stated.test.ts`. Expected: FAIL. The results are still arrays.
- [ ] **Step 3: Implement `severitiesStated` in `stated.ts`.** Replace the private `severitiesIn` with a private `levelIn(text: string, { questionsCount }: { questionsCount: boolean }): SeverityStated`. It keeps today's `plain`, sentence, question and negation handling and applies them to off-scale mentions too:
  - **Named:** the distinct on-scale levels (`SEV_MENTION`, `P_MENTION`).
  - **Old mention:** an on-scale mention is old when its sentence's text before it ends (ignoring a trailing "a", "an" or "the") with the whole word or words from, was, were, used to be, instead of or rather than. It is also old when the text after it starts, after spaces, with `->`, `-->`, `→`, `=>`, `⇒` or the word "to", followed by another on-scale mention. With `questionsCount: true` (the Guide's reply), "from" and "to" mark a mention old only in a sentence that asks; the other markers apply in every sentence (Rulings, "Ranges in the Guide's reply").
  - **Current:** named levels with at least one mention that isn't old. **Candidates** are the current levels, or all named levels when no level is current.
  - **Off scale:** "sev"/"severity", optional spaces or hyphens, then 0, 4-9, zero, four or five as a whole word; or P0 or P4-P9 as a whole word.
  - **Result:** any off-scale mention gives `unclear` with the candidates. Otherwise no candidates gives `none`, one gives `level`, and two or more give `unclear`.
  - **`severitiesStated`** returns `levelIn(message, { questionsCount: false })` unless that is `none`. In that case it returns `levelIn(previousGuideReply, { questionsCount: true })` when `AGREES` matches the message, and `none` otherwise.
  - **Slack's entities:** `plain()` also decodes `&lt;` to `<` and `&gt;` to `>`, then `&amp;` to `&` last, so `&amp;gt;` isn't decoded twice. Slack sends a typed `>` as `&gt;` and nothing on the inbound path decodes it (`slack-inbound.ts`). It must happen in `plain()`, on the whole text: `sentences()` calls `plain()` before it splits on `;`, and the `;` of `&gt;` would otherwise split an arrow from the level after it. Every gate that calls `plain()` benefits. `stated.test.ts` has no entities, so the judge eval's capture is unchanged.
  - **Other changes:** `statedButUnrecorded` pushes `severity <level>` only for a `level` result that differs from the record. Don't export any new function: `GateCall` is built from `stated.ts`'s exported functions.
- [ ] **Step 4: Update the callers to the new result shape.** Behaviour changes already: the guard allows only a `level` result's level. A change's old level ("downgrade from SEV1 to SEV2" no longer allows SEV1) and two levels ("SEV1 or SEV2") now reach the judge instead of being allowed. The refusal wording and skipping the judge come in Task 3.
  - `tools.ts`: the `set_severity` guard reads `const levels = stated.kind === "level" ? [stated.level] : []` and otherwise runs as before. Update the field's doc comment.
  - `incident-agent.ts`: the held-change confirmation context becomes `entry.tool === "set_severity" ? { kind: "level", level: entry.input.severity } : { kind: "none" }`. The Slack pre-check condition becomes `!(stated.kind === "level" && stated.level === severity)`.
  - `case-mapping.ts`: `severitiesStated` returns `[]` for `unclear`, and otherwise passes `level` as `[level]` and `none` as `[]` to the existing code.
- [ ] **Step 5: Run them.** `npx vitest run --project unit src/worker/llm`. Expected: PASS. Then run `npm run typecheck` (expected: exit 0) and `npm test`, since this task edits Workers-only code in `incident-agent.ts`. Expected: Vitest `Test Files  64 passed (64)`, `Tests  1959 passed (1959)` (Task 1's 1,922 plus this task's 37), then node:test `pass 20`, `fail 0`. If a workers test fails because it relied on the old list result (a change's old level or one of two levels being allowed), report it rather than weaken the rules.
- [ ] **Step 6: Prove the judge eval is unchanged.** Run `npm run judge:cases`. Expected output: `Wrote 1673 judge cases from … captured calls and 30 hand labels (300 sampled).` Then run `git diff --exit-code -- src/worker/llm/judge-eval/cases.json src/worker/llm/judge-eval/suspect-lists.json`. Expected: exit 0, no output. If it shows a diff, run `git checkout -- src/worker/llm/judge-eval/cases.json src/worker/llm/judge-eval/suspect-lists.json`, stop, and report the changed case ids. Never commit a regenerated `cases.json`, because a changed sample needs a live re-record.
- [ ] **Step 7: Docs.**
  - **DESIGN.md:** extend the `set_severity` sub-bullet of "Severity and roles only as stated (#31)". A change of level records the level it moves to, using the old-level words and arrows above, with the three design examples. In the Guide's reply, "from" and "to" count only in a question, so a range it states ("runs from SEV1 to SEV3") isn't read as a change. Two levels left ("SEV1 or SEV2", a "yes" to "SEV2, though it could become SEV1"), or any level off the scale (SEV0, SEV4, P0), give an unclear result that records neither (#13). Slack's `&gt;`, `&lt;` and `&amp;` are decoded before the rules read a message, so an arrow typed in Slack counts.
  - **REFERENCE.md:** in the `npm run judge:cases` row, say the cases come from `stated.test.ts` and that `severity-stated.test.ts` is left out on purpose.
  - **`judge-eval/README.md`:** add one sentence saying the same, with the reason.
- [ ] **Step 8: Commit.** Paths: every file in this task's **Files**. Subject: `Record the level a change of severity moves to, and nothing for an unclear one`.

### Task 3: `set_severity` refuses without the judge, and asks what is affected first

**Files:** Create `src/worker/llm/tool-text.ts`, `src/worker/llm/tool-text.test.ts`, `test/severity.test.ts`. Modify `src/worker/llm/tools.ts`, `src/worker/agents/incident-agent.ts`, `src/worker/llm/tools.test.ts`, `src/worker/llm/prompt.test.ts`, `docs/DESIGN.md`, `docs/REFERENCE.md`, `README.md`.

**Interfaces:**
- Consumes: `SeverityStated`, `severitiesStated` (Task 2), `SEVERITY_RUBRIC_LINE` (Task 1).
- Produces, in `tool-text.ts`: `export const TOOL_TEXT` (`as const`) and `export function fillText(template: string, values: Readonly<Record<string, string>>): string`. `fillText` replaces each `{name}`, and a placeholder with no value throws an `Error` whose message contains `{name}`. The exact copy:
```ts
set_severity: {
  already: "Severity was already {severity}.",
  set: "Severity set to {severity}.",
  changed: "Severity changed from {from} to {severity}.",
  noneGiven: "Nobody has given a severity. Don't set one. If they have said what is affected, suggest one level with a one-line reason taken from that impact, and ask them to confirm. If they haven't, ask what is affected instead of suggesting a level.",
  otherLevel: "They said {stated}, not {severity}.",
  twoLevels: "It isn't clear whether they mean {levels}. Don't set one: ask whether they mean {levels}.",
  offScale: "There is no such level: the scale is SEV1, SEV2 and SEV3. Don't set one: ask which of SEV1, SEV2 or SEV3 they mean.",
},
```
`{levels}` is the unclear result's levels (already in `SEVERITIES` order), the last two joined with " or " and any before them with ", ": "SEV1 or SEV2", "SEV1, SEV2 or SEV3". A private `levelList(levels: readonly Severity[]): string` in `tools.ts` builds it.

- [ ] **Step 1: Write the failing tests.**
  - `tool-text.test.ts`:
    - `fillText(TOOL_TEXT.set_severity.changed, { from: "SEV1", severity: "SEV2" })` is `"Severity changed from SEV1 to SEV2."`.
    - `fillText(TOOL_TEXT.set_severity.otherLevel, { stated: "SEV1" })` throws `"{severity}"`.
    - `JSON.parse(JSON.stringify(TOOL_TEXT))` equals `TOOL_TEXT` (pull request 2 hashes it as JSON).
  - `prompt.test.ts`, a third `it` in "severity in the prompt (#13)":
    - `TOOL_TEXT.set_severity.noneGiven` contains `"ask what is affected instead of suggesting a level"`.
    - `TOOL_TEXT.set_severity.offScale` contains `"ask which of SEV1, SEV2 or SEV3 they mean"`, the words Task 1 pinned in the prompt.
    - `TOOL_TEXT.set_severity.twoLevels` contains `"ask whether they mean {levels}"`.
    - No value of `TOOL_TEXT.set_severity` matches Task 1's range pattern `/\bSEV\d\s*(?:to|->|→|=>)\s*SEV\d/i`.
  - `tools.test.ts`: the `set_severity` held case's `refusal` becomes `TOOL_TEXT.set_severity.noneGiven`. Add:
```ts
describe("set_severity and a level the rules found (#13)", () => {
  it.each<[string, SeverityStated, string]>([
    ["two levels", { kind: "unclear", levels: ["SEV1", "SEV2"] }, "It isn't clear whether they mean SEV1 or SEV2. Don't set one: ask whether they mean SEV1 or SEV2."],
    ["three levels", { kind: "unclear", levels: ["SEV1", "SEV2", "SEV3"] }, "It isn't clear whether they mean SEV1, SEV2 or SEV3. Don't set one: ask whether they mean SEV1, SEV2 or SEV3."],
    ["a level off the scale", { kind: "unclear", levels: [] }, TOOL_TEXT.set_severity.offScale],
    ["a level beside one off the scale", { kind: "unclear", levels: ["SEV1"] }, TOOL_TEXT.set_severity.offScale],
    ["another level", { kind: "level", level: "SEV1" }, "They said SEV1, not SEV2."],
  ])("refuses %s without asking the judge", async (_, stated, error) => {
    const judge = mockJudge("apply");
    const { before, record, tools } = setup({ severitiesStated: stated, judge });
    expect(await severity(tools)).toEqual({ ok: false, error });
    expect(judge).not.toHaveBeenCalled();
    expect(record.read()).toEqual(before);
    expect(record.write).not.toHaveBeenCalled();
  });

  it("keeps a severity already set when the message is unclear", async () => { // Review Focus 4
    const judge = mockJudge("apply");
    const { record, tools } = setup({ severitiesStated: { kind: "unclear", levels: ["SEV1", "SEV2"] }, judge });
    await record.write({ ...record.read(), severity: "SEV2" });
    expect(await tools.set_severity.execute({ severity: "SEV2" }, OPTIONS)).toEqual({ ok: true, message: "Severity was already SEV2." });
    expect(await tools.set_severity.execute({ severity: "SEV1" }, OPTIONS)).toEqual({
      ok: false,
      error: fillText(TOOL_TEXT.set_severity.twoLevels, { levels: "SEV1 or SEV2" }),
    });
    expect(record.read().severity).toBe("SEV2");
    expect(judge).not.toHaveBeenCalled();
  });
});

describe("the design's phrases, from the message through set_severity (#13)", () => {
  it.each<{ message: string; reply: string; start: Severity | null; after: Severity | null }>([
    { message: "downgrade from SEV1 to SEV2", reply: "", start: "SEV1", after: "SEV2" },
    { message: "sev1 -> sev2", reply: "", start: "SEV1", after: "SEV2" },
    { message: "bump it to SEV1, it was SEV2", reply: "", start: "SEV2", after: "SEV1" },
    { message: "yes", reply: "SEV2, though it could become SEV1. Who is running the incident?", start: null, after: null },
    { message: "SEV0", reply: "", start: null, after: null },
    { message: "SEV4", reply: "", start: null, after: null },
    { message: "P0", reply: "", start: null, after: null },
  ])("$message leaves $after", async ({ message, reply, start, after }) => {
    const judge = mockJudge("apply");
    const { record, tools } = setup({ severitiesStated: severitiesStated(message, reply), judge });
    await record.write({ ...record.read(), severity: start });
    for (const level of SEVERITIES) await tools.set_severity.execute({ severity: level }, OPTIONS);
    expect(record.read().severity).toBe(after);
    expect(judge).not.toHaveBeenCalled();
  });
});
```
  - `test/severity.test.ts` (workers): it has `afterEach(() => vi.restoreAllMocks())`, a local `setSeverity(level)` that returns `{ calls: [{ name: "set_severity", args: { severity: level } }] }`, and `TWO_LEVELS = "SEV2, though it could become SEV1. Who is running the incident?"`. The judge fake is always `() => said("SEV1")`, so a judge that was asked would apply SEV1.
    - **Chat route table:** rows `downgrade from SEV1 to SEV2` (start SEV1, after SEV2), `bump it to SEV1, it was SEV2` (SEV2, SEV1), `sev1 -> sev2` (SEV1, SEV2), and `SEV0`, `SEV4`, `P0` (null, null). Each row runs `fakeWorkersAI([...SEVERITIES.map(setSeverity), { text: "Noted." }], {}, () => said("SEV1"))`, `const { id } = await setupSlack(start)` and `chat(id, message, { author: "Sam" })` (status 200). Then `(await settled(id)).severity` is `after` and `ai.judged` is `[]`.
    - **The "yes" case:** turns are `[{ text: TWO_LEVELS }, ...SEVERITIES.map(setSeverity), { text: "Which do you mean, SEV1 or SEV2?" }]`. Chat `"Search is failing for about half of queries."`, then `"yes"`. The second reply's body contains `"ask whether they mean SEV1 or SEV2"` (the filled `twoLevels` refusal), the severity is `null` and `ai.judged` is `[]`.
    - **Slack table** (Review Focus 5): rows `{ text: "sev1 -> sev2", extracted: "SEV1", mentioned: false, after: null }`, `{ text: "sev1 -> sev2", extracted: "SEV2", mentioned: false, after: "SEV2" }`, `{ text: "sev1 -&gt; sev2", extracted: "SEV2", mentioned: false, after: "SEV2" }` (the encoded text written literally, as real Slack sends it; `slack()` and `slackEvents` pass text through unchanged), `{ text: "Moving this to SEV0", extracted: "SEV1", mentioned: false, after: null }` and `{ text: "Moving this to SEV0", extracted: "SEV1", mentioned: true, after: null }`. The extraction is `{ text: JSON.stringify({ changes: [{ message: 0, operation: { type: "severity", severity: extracted } }], replies: [] }) }`. Each row spies on `Outbox.prototype.add` as `watchSlackReplies` in `test/judge.test.ts` does (Slack `channel_reply` events only), then runs `const { id, stub } = await setupSlack()`, `stub.receiveInbound([slack(1, text, mentioned)])` and `finishSlackBatch(stub)`. Then `(await record(id)).severity` is `after` and `ai.judged` is `[]`. The mentioned row queues one thread reply whose text contains `"Not recorded, since your message doesn't say to: set the severity to SEV1"`; the unmentioned rows queue none.
- [ ] **Step 2: Run them.** `npx vitest run --project unit src/worker/llm/tool-text.test.ts src/worker/llm/tools.test.ts src/worker/llm/prompt.test.ts`, then `npx vitest run --project workers test/severity.test.ts`. Expected: FAIL. `tool-text.ts` doesn't exist. In the workers file the judge is asked, SEV1 is applied for "sev1 -> sev2" and "Moving this to SEV0" in Slack, and the mentioned row gets no "Not recorded" reply.
- [ ] **Step 3: Implement.** Create `tool-text.ts` with the copy above. In `set_severity`, every string comes from `TOOL_TEXT.set_severity` through `fillText`. After the `already` check:
  - `unclear` with two or more levels returns `{ ok: false, error: twoLevels }` filled with `levelList(stated.levels)`. Any other `unclear` returns `{ ok: false, error: offScale }`.
  - A `level` other than the call's returns `{ ok: false, error: otherLevel }`.
  - Only `none` goes to the judge, with `noneGiven` as its refusal (amended by ruling T3-R1: see Produces).
  - The apply path is unchanged.

  In `applySlackOperation`'s `severity` case, read `severitiesStated(message.text, "")` once. `unclear`, or a `level` other than the operation's, ends the case (`break`) with no judge. Before that `break`, when `this.state.severity !== severity`, add `pendingSummary({ tool: "set_severity", input: { severity } })` to `heard.asked`, so a mentioned message gets the existing "Not recorded" notice. `none` keeps today's `this.state.severity === severity` check and judge call.
- [ ] **Step 4: Run them.** The same two commands. Expected: PASS. Then run `npm test`. Expected: Vitest `Test Files  66 passed (66)`, `Tests  1988 passed (1988)` (Task 2's 1,959 plus this task's 29), node:test `pass 20`, `fail 0`. That includes `test/chat.test.ts`'s "Nobody has given a severity" and `test/judge.test.ts`. If an existing test relied on the judge for a level other than the stated one, report it rather than weaken the ruling.
- [ ] **Step 5: Docs.**
  - **DESIGN.md, #31's rejected-call sub-bullet** (now "A rejected call tells the model to suggest a severity with its reason…"). With no level given, it tells the model to suggest one level with its reason when people have said what is affected, and otherwise to ask what is affected. With two levels, it names them and tells the model to ask which of them is meant. With a level off the scale, it tells the model to ask which of SEV1, SEV2 or SEV3 they mean. It mentions `TOOL_TEXT` in `tool-text.ts`.
  - **DESIGN.md, #57's "Rules first" sub-bullet:** for severity the judge is asked only when the rules find no level. A different level and an unclear one are refused without it, in chat and in Slack, so the #13 phrases hold whatever the judge would say. In Slack, a mentioned person still gets the "Not recorded" notice for a refused level.
  - **DESIGN.md, #57's opening sentence:** replace "let's go with a SEV2 for now" with "let's treat it as priority one".
  - **README.md decision 6:** add that a message naming two levels records neither and the Guide asks which of the two, and that one off the scale (SEV0, SEV4, P0) records nothing and the Guide asks which of SEV1, SEV2 or SEV3 (#13).
  - **README.md Tests:** set "about 1,900 tests" to the new total (Vitest plus scripts) rounded to the nearest hundred.
  - **REFERENCE.md:** in the `src/worker/llm/` row, add "the strings the record tools send the model (`tool-text.ts`)".
- [ ] **Step 6: Commit.** Paths: every file in this task's **Files**. Subject: `Refuse an unclear or different severity without the judge, and ask what is affected first`.

### Task 4: Final check

- [ ] Run `npm run typecheck`, `npm test` and `npm run build`. Expected: typecheck exits 0. Vitest shows `Test Files  66 passed (66)` and `Tests  1988 passed (1988)`. node:test shows `pass 20`. The build exits 0.
- [ ] Repeat Task 2 Step 6 (`npm run judge:cases`, then `git diff --exit-code` on the two files). Expected: no diff.
- [ ] Run `git status --short -- src test docs README.md`. Expected: no output, or only this plan's ticked checkboxes, left uncommitted. ` M PROMPTS.md` from the prompt hook may show in a plain `git status`; never commit it. Then run `git log --oneline origin/main..HEAD`. Expected: the design commit (`Design evals, AI Gateway and an operating guide`), the plan commit (Task 0's, or the main session's), and the three task commits, newest first.
- [ ] Don't push. The main session runs the adversarial review, then pushes `claude/evals-13` and opens pull request 1.

## Produces for later pull requests

- `src/shared/incident.ts`: `SEVERITY_RUBRIC: Readonly<Record<Severity, string>>` and `SEVERITY_RUBRIC_LINE: string`, the rubric for pull request 2's labels.
- `src/worker/llm/stated.ts`:
  - `type SeverityStated = { kind: "level"; level: Severity } | { kind: "none" } | { kind: "unclear"; levels: Severity[] }` and `severitiesStated(message: string, previousGuideReply: string): SeverityStated`. The design's hard rule ("finds exactly one level") is `kind === "level"`.
  - `severitiesNamed(message: string, previousGuideReply: string): Severity[]`: every level on the scale that `severitiesStated` reads on its way to its result, the one it keeps and the ones it sets aside, in `SEVERITIES` order. It reads the Guide's reply only when the message takes the Guide's level.
  - To read a reply's suggested level, pull request 2 calls `severitiesStated("yes", reply)`: what a "yes" to the reply would record. That is the agreed-reply parser, with the Guide's questions counting. `severitiesIn` no longer exists (it became the private `levelIn`).
  - In a reply, "from" and "to" mark an old level only in a question with a change verb in the level's clause (move, lower, downgrade, bump and the like, but not "set" or "go ahead"), so a recap such as "Moved it from SEV1 to SEV2." reads as `unclear` with SEV1 and SEV2, and so does the question "Should I set it from SEV2 to SEV1?". A "Do you mean SEV1 or SEV2?" reads as `unclear` with exactly those two (the "ask which" shape).
  - `askedIn` is still private. Pull request 2 exports it and adds `case "askedIn": return [];` to `mapGateCall`, because `GateCall` covers every exported function.
- `src/worker/llm/tools.ts`: `ToolContext.severitiesNamed: readonly Severity[]` is required, beside `severitiesStated`. A stub context passed to `recordTools` must set it (`severitiesNamed(message, reply)`, or `[]`).
- `src/worker/llm/judge-eval/case-mapping.ts`: `mapGateCall` has `case "severitiesNamed": return [];`, beside `statedButUnrecorded`, `impactStated` and `clockTimeStated`.
- Ruling T3-R1 (Task 3) amends "only `none` goes to the judge": `set_severity` refuses without the judge an unclear result, and beside a `level` result a call for another level the message names. A `none` result, and a call for a level the message never names, still go to the judge, so the judge can apply a level beside a stated one. A `level` result therefore doesn't always end at that level.
- `src/worker/llm/tool-text.ts`: `TOOL_TEXT` (plain strings with `{name}` placeholders, `set_severity` only: `already`, `set`, `changed`, `noneGiven`, `otherLevel`, `twoLevels`, `offScale`) and `fillText(template, values)`. Pull request 2 adds every other tool's and the shared helpers' strings and hashes `JSON.stringify(TOOL_TEXT)`.
- `src/worker/llm/severity-stated.test.ts` holds severity phrasings that must stay out of the judge eval.
