# Confidence on changes worth a look Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each undecided lead shows a High, Medium or Low confidence computed in code, with one line of evidence, plus its GitHub commit link and a suggested fix when available, in the web record, Slack, Jira and the chat prompt (#63).

**Architecture:** A pure module, `src/worker/changes/confidence.ts`, turns the ranking's facts (version split, timing against `scanAnchor`, scope, files) into the level, evidence, commit link and fix; `findChanges` stores them on `SuspectedChange`, and `leadDetails` decides what each surface shows. The scan reads one more Cloudflare page, the last deployment before its window (decided by the user on 2026-12-13), so the window's first deployment, often the bad one, can get a rollback too. When that read fails or finds nothing, the first deployment gets "Revert commit <sha>" when its repository is certain, and otherwise no fix.

**Tech Stack:** TypeScript, Workers + Agents SDK, React (`react-dom/server` in tests), Vitest projects `unit`, `workers`, `workers-cloudflare`.

**Spec:** `docs/superpowers/specs/2026-12-13-suspect-confidence-design.md`

## Global Constraints

- "The score is never shown in the UI, the chat prompt or the channels". The level and evidence are shown instead, as words.
- "The level is never a number or a percentage, and High is still a lead until a person confirms it."
- Code computes level, evidence, link and fix; "the model may only quote it". The ranking order does not change.
- The fix is computed by code, "never written by the model". One new Cloudflare read is allowed (the user's decision, 2026-12-13, replacing the spec's "facts the scan already has"): the last deployment before the scan window, read once per scan. No new GitHub calls. That read failing never fails or cuts short the scan; it only leaves the first deployment without a rollback.
- Main now has #64, #65 and #66 merged. Task 0 merges main into this branch before any task starts.
- Levels "apply to undecided leads only. Confirmed and Ruled out replace the level once a person decides."
- Anchor: `scanAnchor`. Window: "a 30-minute window, as a named constant".
- Badges: "High confidence", "Medium confidence", "Low confidence". Records from before #63 keep "Worth a look".
- Slack and Jira add "· High confidence: <evidence>", then the commit link and the suggested fix, each on its own line.
- Commit link: `https://github.com/<repo>/commit/<sha>`.
- Fix copy: "Roll back acme-checkout to version 54528b2 (5322486), the one live before this deploy", "Revert PR #48", "Revert commit ff79b37"; for a folded deploy, the rollback first, then the revert.
- Leave `recordForPrompt` and `auditCandidates` alone (other branches edit them). Never read `.dev.vars`.
- Each commit: `git add <the task's files>`, then `git commit -m "<subject>" -m "Refs #63" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"`.

## Review Focus

1. The bad deploy is usually the window's first. The extra read of the deployment before the window gives it its rollback target. When that read fails, returns nothing, or returns a gradual or multi-version deployment, there is no wrong rollback: the link and "Revert commit <sha>" when its SHA is in the one mapped repository (also without a GitHub token), else no fix. Tasks 1, 3, 4.
2. A confirmed lead keeps its fix even if it scanned or rescans Low; a ruled-out lead or an earlier check shows no level and no fix. Task 5.
3. A lead found again takes the new level, evidence, link and fix, drops a fix the scan no longer gives, and keeps its decision. Task 4.
4. A PR folded into a tied deploy but touching only docs and tests, or only files outside the service's folder: High, the evidence says so, and the fix is the rollback without the revert. Tasks 2, 3.
5. A rollback deployment just before the onset never suggests "rolling back" to the newer version it replaced. Task 1.

## File Structure

| File | Responsibility |
|---|---|
| `src/worker/changes/confidence.ts` (+ test, new) | `CONFIDENCE_WINDOW_MIN`, `confidenceOf`, `suggestedFixOf`, `commitUrlOf` |
| `src/worker/changes/score.ts` | `versionMatch` (used by `versionFactor`), `anchorName`, exported `scopeOf`; `linkWorkerDeploys` carries `rollbackTo` |
| `src/worker/changes/types.ts`, `cloudflare.ts` | `ChangeCandidate.rollbackTo`, set by `deploymentCandidates` |
| `src/worker/changes/config.ts`, `scan.ts` | `ScanPlan.linkRepos`; the four fields stored on each lead |
| `src/shared/incident.ts`, `suspects.ts` | `SuspectConfidence`, the fields, `durationText`, refresh on merge, `leadDetails` and display helpers |
| `src/client/RecordPanel.tsx`, `styles.css` | `SuspectLead`, one lead, extracted so it can be tested |
| `src/worker/channels/slack.ts`, `jira-outbound.ts`, `simulated.ts` | The "Change worth a look" posts |
| `src/worker/llm/prompt.ts` | `changesForPrompt` and the rules text |

---

### Task 0: Bring in main

- [ ] Run `git fetch origin && git merge --no-edit origin/main` in this worktree. It brings in #64 (paths from the URL), #65 (links in the prompt) and #66 (audit suspects, unique audit refs, `readDeployments` returning `deployments`). Resolve any conflict in this plan's two docs files by keeping both sides.
- [ ] If `node_modules` is missing, run `npm ci --no-audit --no-fund`. Then run `npm test` and `npm run typecheck`. Expected: both pass before Task 1 starts.

### Task 1: The version live before a Cloudflare deployment

**Files:** Modify `src/worker/changes/types.ts`, `cloudflare.ts`, `score.ts`. Test: `cloudflare.test.ts`, `score.test.ts`.

**Interfaces:** Produces `ChangeCandidate.rollbackTo?: { worker: string; versionId: string; sha?: string }`, set only when the previous deployment in the list put a single version live at 100%, that version isn't this deployment's, and this deployment isn't a rollback. `sha` is `annotations(previous, byId.get(versionId)).sha`, lowercased.

- [ ] **Step 1: Write the failing tests.** `cloudflare.test.ts`, in "Cloudflare deployment candidates":
```ts
it("names the version live before a deployment, for a rollback (#63)", () => {
  const tagged = { ...version(good, 41), annotations: { "workers/tag": "5322486" } };
  const [first, second, back] = deploymentCandidates([deploy("stable", 1, good), deploy("bad-deploy", 2, bad), deploy("rollback", 3, good)], [tagged, version(bad, 42)], context);
  expect(first).not.toHaveProperty("rollbackTo");
  expect(second?.rollbackTo).toEqual({ worker, versionId: good, sha: "5322486" });
  expect(back).toMatchObject({ ref: "rollback 41a0000" }); // Review Focus 5
  expect(back).not.toHaveProperty("rollbackTo");
  expect(deploymentCandidates([deploy("stable", 1, good), deploy("again", 2, good)], [version(good, 41)], context)[1]).not.toHaveProperty("rollbackTo");
  const gradual = deploy("gradual", 2, bad, 10);
  gradual.versions.unshift({ version_id: good, percentage: 90 });
  const [, split, after] = deploymentCandidates([deploy("stable", 1, good), gradual, deploy("third", 3, third)], [version(good, 41), version(bad, 42), version(third, 43)], context);
  expect(split?.rollbackTo).toEqual({ worker, versionId: good });
  expect(after).not.toHaveProperty("rollbackTo");
});
```
`score.test.ts`, in "linkWorkerDeploys":
```ts
it("carries the rollback target from the earliest deployment (#63)", () => {
  const pr = candidate("pr", 10, { ref: "PR #48", sha: SHA48, prNumber: 48 });
  const early = workerDeploy(5, V42, 42, { sha: "9c4e7b2", rollbackTo: { worker: WORKER, versionId: V41 } });
  expect(linkWorkerDeploys([pr], [workerDeploy(2, V42, 42, { sha: "9c4e7b2" }), early])[0]?.rollbackTo).toEqual({ worker: WORKER, versionId: V41 });
  expect(linkWorkerDeploys([pr], [early, workerDeploy(6, V42, 42, { sha: "9c4e7b2" })])[0]).not.toHaveProperty("rollbackTo");
});
```
- [ ] **Step 2:** Run `npx vitest run --project unit src/worker/changes -t "rollback"`. Expected: FAIL (`rollbackTo` undefined).
- [ ] **Step 3: Implement.**
  - Private `versionLiveBefore(previous: Deployment | undefined, selectedId: string, byId: ReadonlyMap<string, WorkerVersion>, worker: string): ChangeCandidate["rollbackTo"]` in `cloudflare.ts`; its version id must pass `safeId`. `deploymentCandidates` spreads it in unless its `rollback` flag is set.
  - `linkWorkerDeploys` sets or deletes `target.rollbackTo` where it sets `workerVersion`, as it does `versionNumber`.
  - `readDeployments` reads the last deployment before the window once per scan, whenever the window holds a deployment. That is one more `deployments` page ending at the window's start, reusing the read `mayRollBack` already makes when it makes one, so the scan never reads it twice. That deployment goes first in the list `deploymentCandidates` gets, so the window's first deployment gets its `rollbackTo`. It is still left out of the candidates by `within`. The version's `sha` comes from the versions list the scan already reads. If that version isn't in the list, set `rollbackTo` without `sha`. Don't add a version-detail call.
  - If the extra read throws, is refused or returns nothing, the scan goes on exactly as before: not partial, with no note, and the first deployment just has no `rollbackTo`.
- [ ] **Step 1b: Failing tests for the extra read**, in `cloudflare.test.ts` "cloudflareChanges" (use the file's fake client):
  - "reads the deployment before the window so the first deployment can be rolled back (#63)": the window holds only the bad deployment, and the page before the window returns the stable one on version 41 (tag `5322486`). The bad deploy's candidate has `rollbackTo: { worker, versionId: <version 41 id>, sha: "5322486" }`, the stable deployment is not a candidate, and the deployments endpoint is called exactly once more than before.
  - "a failed read before the window leaves no rollback and doesn't cut the scan short (#63)": that page throws a 500. The result has the bad deploy without `rollbackTo`, `partial` false, and no new note.
- [ ] **Step 4:** Run `npx vitest run --project unit src/worker/changes`. Expected: PASS. Update the exact call list in "uses version details…" for the one extra deployments read, and nothing else in it.
- [ ] **Step 5:** Commit the five files: "Record the Worker version live before each deployment".

### Task 2: Confidence level and evidence

**Files:** Create `src/worker/changes/confidence.ts`, `confidence.test.ts`. Modify `score.ts`, `src/shared/incident.ts`, `src/shared/suspects.ts`, `docs/DESIGN.md`.

**Interfaces (Produces):**
```ts
export type SuspectConfidence = "high" | "medium" | "low";                 // shared/incident.ts
export function durationText(minutes: number): string;                     // shared/suspects.ts: "45 min", "3 h", "3 h 10 min"; changeTiming uses it
export type VersionMatch = { kind: "carries"; id: string; share: number } | { kind: "faster"; id: string; share: number; ratio: number }
  | { kind: "other" } | { kind: "no-data" } | { kind: "no-version" } | { kind: "not-in-data" };  // score.ts
export function versionMatch(change: Pick<ChangeCandidate, "workerVersion">, versions?: readonly VersionShare[]): VersionMatch;
export function anchorName(incident: Pick<Incident, "metrics">): "onset" | "start";              // same test as scanAnchor
export function scopeOf(scopes: readonly RepoScope[], repo: string): RepoScope | undefined;       // rankChanges uses it too
export const CONFIDENCE_WINDOW_MIN = 30;                                                          // confidence.ts
export type ConfidenceContext = { anchorMs: number; anchor: "onset" | "start"; scope?: RepoScope; versions?: readonly VersionShare[] };
export function confidenceOf(change: ChangeCandidate, context: ConfidenceContext): { confidence: SuspectConfidence; evidence: string };
```
`versionMatch` returns the first that holds: (1) `no-data`: no versions, an empty list, or zero failures; (2) `no-version`: no `workerVersion`; (3) `not-in-data`; (4) `carries`: share ≥ `VERSION_FAILED_SHARE`; (5) `faster`: `ownRate > 0 && ownRate >= VERSION_RATE_RATIO * otherRate` with `versionFactor`'s rates, `ratio = ownRate / otherRate` (`Infinity` when `otherRate` is 0); (6) `other`. `versionFactor` becomes `kind === "other" ? VERSION_MISMATCH_FACTOR : 1`; its tests and `changeTiming`'s keep both refactors honest.

- [ ] **Step 1: Write the failing tests** in `confidence.test.ts`. Fixtures: `T = Date.parse("2026-12-05T10:00:00.000Z")`, `before(m)`, `V42`/`V41` as in `score.test.ts`; `WHOLE = { repo: "acme/checkout", shared: false }`, `SHARED = { ...WHOLE, shared: true }`, `PATHED = { ...WHOLE, path: "services/checkout" }`; `TIED = [{ id: V42, number: 42, requests: 270, failed: 50 }, { id: V41, number: 41, requests: 900, failed: 1 }]`, and `OTHER` with the `failed` counts swapped; `change(kind, m, fields)` (repo `acme/checkout`, ref `` `${kind} ${m}` ``, a github.com url, `at: before(m)`, `files: null`); `deploy(m, fields)` adds `deployedAt` and `workerVersion: V42`. Import `type ChangeCandidate, type RepoScope` from `./types` and `type SuspectConfidence` from `../../shared/incident`, so `npm run typecheck` passes.
```ts
const TIE = "its version 7f3a9c1 carries 98% of failures";
const FASTER = [{ id: V42, number: 42, requests: 100, failed: 20 }, { id: V41, number: 41, requests: 1000, failed: 30 }];
const ODD = [{ id: V42, number: 42, requests: 100, failed: 4 }, { id: V41, number: 41, requests: 0, failed: 6 }];
const cases: [ChangeCandidate, Partial<ConfidenceContext>, SuspectConfidence, string][] = [
  [deploy(2), {}, "high", `deployed 2 min before the onset; ${TIE}`],
  [deploy(-0.5), {}, "high", `deployed in the onset minute; ${TIE}`],
  [deploy(2), { versions: FASTER }, "high", "deployed 2 min before the onset; its version 7f3a9c1 fails at 6.6 times the other versions' rate"],
  [deploy(2), { scope: SHARED }, "high", `deployed 2 min before the onset; ${TIE}`], // in scope through its Worker version
  [deploy(2, { files: ["docs/timeouts.md"] }), {}, "high", `deployed 2 min before the onset; ${TIE}; touches only docs and tests`], // Review Focus 4
  [deploy(2, { files: ["services/cart/a.ts"] }), { scope: PATHED }, "high", `deployed 2 min before the onset; ${TIE}; outside the service's folder`],
  [deploy(2), { versions: undefined }, "medium", "deployed 2 min before the onset; no version data"],
  [change("pr", 12), { anchor: "start" }, "medium", "merged 12 min before the start; not tied to a Worker version"],
  [change("commit", 30), { versions: undefined }, "medium", "committed 30 min before the onset; no version data"],
  [change("commit", 30 + 1 / 60), { versions: undefined }, "low", "committed 31 min before the onset"],
  [deploy(2), { versions: OTHER }, "low", "another version carries the failures"],
  [change("pr", 5, { files: ["docs/timeouts.md", "src/pay.test.ts"] }), {}, "low", "touches only docs and tests"],
  [change("commit", 5), { scope: SHARED }, "low", "may not be the service's"],
  [change("config", 1, { repo: CLOUDFLARE_ACCOUNT_REPO }), { scope: { repo: CLOUDFLARE_ACCOUNT_REPO, shared: true } }, "low", "account-wide change"],
  [change("pr", 5, { files: ["services/cart/a.ts"] }), { scope: PATHED }, "low", "outside the service's folder"],
  [deploy(-1), { anchor: "start" }, "low", `deployed after the start; ${TIE}`],
  // Guards for input the scan never passes (rankChanges drops unreadable times; failures never exceed requests):
  [deploy(2), { versions: ODD }, "high", "deployed 2 min before the onset; its version 7f3a9c1 carries 40% of failures"],
  [change("deploy", 2, { at: "not a time", workerVersion: V42 }), {}, "low", `landing time unknown; ${TIE}`],
];
it.each(cases)("rates case %# (#63)", (c, ctx, confidence, evidence) =>
  expect(confidenceOf(c, { anchorMs: T, anchor: "onset", scope: WHOLE, versions: TIED, ...ctx })).toEqual({ confidence, evidence }));
it("uses a 30-minute window", () => expect(CONFIDENCE_WINDOW_MIN).toBe(30));
```
- [ ] **Step 2:** Run `npx vitest run --project unit src/worker/changes/confidence.test.ts`. Expected: FAIL (`./confidence` missing).
- [ ] **Step 3: Implement.** The facts:
  - `minutes = minutesBefore(change, anchorMs)`; `verb = LANDED_VERB[change.kind]`; `inWindow = minutes > -ANCHOR_MINUTE && minutes <= CONFIDENCE_WINDOW_MIN`.
  - `factor = scopeFactor(change, scope)`; `inScope = change.workerVersion !== undefined || factor === 1`. A change that put this Worker's version live is the service's, since `linkWorkerDeploys` folds only this Worker's deployments, and folded GitHub leads already carry `workerVersion` (#19), as the spec's last open question asks. Ranking keeps `scopeFactor`.
  - `docsOnly = contentFactor(change.files, change.filesIncomplete === true) === DOCS_FACTOR`; `outside = factor === OUTSIDE_PATH_FACTOR`; `tie`: the match is `carries` or `faster`.

| Level | When | Clauses, in order |
|---|---|---|
| **High** | `tie && inScope && inWindow` | timing, version, content if `docsOnly`, scope if `outside` |
| **Medium** | `!tie && inScope && inWindow && !docsOnly`, match isn't `other` | timing, version, scope if `outside` |
| **Low** | anything else | version if `other`, content if `docsOnly`, scope if not `inScope`, timing if not `inWindow`, version if `tie` |

Clauses join with `"; "`; `short` is `workerVersion.slice(0, 7).toLowerCase()`.

| Clause | Text |
|---|---|
| timing | Unreadable: `landing time unknown`. Minutes ≤ −1: `${verb} after the ${anchor}`. ≤ 0: `${verb} in the ${anchor} minute`. < 1: `${verb} under a minute before the ${anchor}`. Else `${verb} ${durationText(Math.ceil(minutes))} before the ${anchor}` (`ceil` keeps the number on the right side of the 30-minute edge). |
| version | carries, or faster with a non-finite ratio: `its version ${short} carries ${Math.floor(share * 100)}% of failures`. faster: `its version ${short} fails at ${Math.floor(ratio * 10) / 10} times the other versions' rate`. other: `another version carries the failures`. no-data: `no version data`. no-version: `not tied to a Worker version`. not-in-data: `its version isn't in the metrics`. |
| content | `touches only docs and tests` |
| scope | `account-wide change` for `CLOUDFLARE_ACCOUNT_REPO` (any case); `outside the service's folder` when `outside`; else `may not be the service's` |

DESIGN.md: after the score sentence add "A confidence level and its evidence are shown instead, as words (#63, below)." Before **Reasons** add a **Confidence** (#63, `confidence.ts`) bullet with this step's decisions: the levels, anchor and window, the evidence line (spec's example), Worker-version scope, the docs-only or outside-folder High case, and an unchanged ranking.
- [ ] **Step 4:** Run `npx vitest run --project unit src/worker/changes src/shared`. Expected: PASS.
- [ ] **Step 5:** Commit the six files: "Confidence level and evidence for changes worth a look".

### Task 3: Suggested fix and commit link

**Files:** Modify `confidence.ts`, `docs/DESIGN.md`. Test: `confidence.test.ts`.

**Interfaces:** Consumes `rollbackTo` (Task 1). Produces:
- `commitUrlOf(change: ChangeCandidate, linkRepos: readonly string[]): string | undefined`. `linkRepos` holds only real mapped repositories (Task 4).
- `suggestedFixOf(change: ChangeCandidate, context: { scope?: RepoScope; commitUrl?: string }): string | undefined`. It ignores the level; `leadDetails` (Task 5) decides when it shows.

Link: a GitHub lead whose url matches `/^https:\/\/github\.com\/[^/]+\/[^/]+\/(pull\/\d+|commit\/[0-9a-f]{7,40})$/i` uses it. A Cloudflare `deploy` with a `sha`, not `simulated`, when `linkRepos` has exactly one entry, gets `https://github.com/${linkRepos[0]}/commit/${sha}`.

Fix:
- **Rollback** when `rollbackTo` and `workerVersion` are set: `Roll back ${worker} to version ${versionId.slice(0, 7)}${sha ? ` (${sha})` : ""}, the one live before this deploy`.
- **Revert target:** the ref of a lead with `origin !== "cloudflare"` matching `/^(PR #\d+|commit [0-9a-f]{7,40})$/`, unless its files rule it out (docs-only, or `scopeFactor` is `OUTSIDE_PATH_FACTOR`); or `commit ${sha.slice(0, 7)}` for a Cloudflare `deploy` that isn't `isRollbackChange`, has a `sha` and was given a `commitUrl`.
- Result: the rollback, `Revert ${target}`, or `${rollback}; then revert ${target}`.

- [ ] **Step 1: Write the failing tests** (Task 2's fixtures).
```ts
const cf = { origin: "cloudflare" as const, repo: "acme-checkout", ref: "deploy 7f3a9c1", sha: "9c4e7b2" };
const LINK = "https://github.com/acme/checkout/commit/9c4e7b2";
const BACK = "Roll back acme-checkout to version 1b2c3d4, the one live before this deploy";
const to41 = { rollbackTo: { worker: "acme-checkout", versionId: V41 } };
const fix = (c: ChangeCandidate, ctx: { scope?: RepoScope; commitUrl?: string } = {}) => suggestedFixOf(c, { scope: WHOLE, ...ctx });
it("suggests a rollback, a revert, or both (#63)", () => {
  expect(fix(deploy(2, { ...cf, rollbackTo: { worker: "acme-checkout", versionId: "54528b2c-0000-4000-8000-000000000040", sha: "5322486" } })))
    .toBe("Roll back acme-checkout to version 54528b2 (5322486), the one live before this deploy");
  expect(fix(change("pr", 5, { ref: "PR #48", prNumber: 48 }))).toBe("Revert PR #48");
  expect(fix(change("commit", 5, { ref: "commit ff79b37" }))).toBe("Revert commit ff79b37");
  expect(fix(deploy(2, { ref: "PR #48", prNumber: 48, ...to41 }))).toBe(`${BACK}; then revert PR #48`);
  expect(fix(deploy(2, cf), { commitUrl: LINK })).toBe("Revert commit 9c4e7b2"); // Review Focus 1
  expect(fix(deploy(2, { ...cf, ...to41 }), { commitUrl: LINK })).toBe(`${BACK}; then revert commit 9c4e7b2`);
  expect(fix(deploy(2, { ref: "PR #50", prNumber: 50, files: ["docs/timeouts.md"], ...to41 }))).toBe(BACK); // Review Focus 4
  expect(fix(deploy(2, { ref: "PR #50", prNumber: 50, files: ["services/cart/a.ts"], ...to41 }), { scope: PATHED })).toBe(BACK);
  for (const none of [change("config", 1, { origin: "cloudflare" }), change("release", 5, { ref: "v1.8.0" }), deploy(2, cf)]) expect(fix(none)).toBeUndefined();
  expect(fix(deploy(2, { ...cf, ref: "rollback 41a0000", title: "Rolled back acme-checkout to version 41" }), { commitUrl: LINK })).toBeUndefined();
});
it("links a commit only when the repository is certain (#63)", () => {
  const unfolded = deploy(2, { ...cf, url: "https://dash.cloudflare.com/0123/workers/services/view/acme-checkout/production/deployments#d42" });
  expect(commitUrlOf(change("pr", 5, { url: "https://github.com/acme/checkout/pull/48" }), [])).toBe("https://github.com/acme/checkout/pull/48");
  expect(commitUrlOf(unfolded, ["acme/checkout"])).toBe(LINK);
  for (const repos of [["acme/checkout", "acme/platform"], []]) expect(commitUrlOf(unfolded, repos)).toBeUndefined();
  expect(commitUrlOf({ ...unfolded, simulated: true }, ["acme/checkout"])).toBeUndefined();
});
```
- [ ] **Step 2:** Run `npx vitest run --project unit src/worker/changes/confidence.test.ts`. Expected: FAIL (functions not exported).
- [ ] **Step 3: Implement**, and append the link and fix rules above to the DESIGN.md **Confidence** bullet, with the spec's three examples, no fix for configuration changes or releases, the scan reading the last deployment before its window once so the first deployment can get a rollback (a failed read only leaves it out), and nothing ever carrying a fix out.
- [ ] **Step 4:** Rerun Step 2. Expected: PASS.
- [ ] **Step 5:** Commit the three files: "Suggested fix and commit link for changes worth a look".

### Task 4: The scan stores them on the record

**Files:** Modify `src/shared/incident.ts`, `src/worker/changes/config.ts`, `scan.ts`, `src/shared/suspects.ts` (`refreshed`), `docs/DESIGN.md`. Test: `config.test.ts`, `scan.test.ts`, `suspects.test.ts`, `test/signals.test.ts`.

**Interfaces:** Consumes Tasks 2 and 3. Produces:
- `SuspectedChange` gains `confidence?: SuspectConfidence` (unset on records from before #63), `evidence?: string`, `commitUrl?: string`, `suggestedFix?: string`, each left out when unset.
- `ScanPlan.linkRepos?: string[]`: `changePlan` sets it, from one parse of `GITHUB_REPOSITORIES`, only when Cloudflare is read live and the service is mapped, with or without `GITHUB_TOKEN`. Live Cloudflare is read only for `CHANNELS_WORKSPACE`'s incidents, so no other workspace sees a repository name.

Each `found` entry, with `scope = scopeOf(context.scopes, change.repo)`, gets `confidenceOf(change, { anchorMs: anchor, anchor: anchorName(incident), scope, versions })`, `commitUrl = commitUrlOf(change, plan.linkRepos ?? [])` and `suggestedFixOf(change, { scope, commitUrl })` at every level. `refreshed` takes all four from the scan and drops any it no longer gives.

- [ ] **Step 1: Write the failing tests.** `scan.test.ts`, extending the exact `found` lists:
  - "finds the seeded deploy…": PR #48 gains `confidence: "medium", evidence: "deployed 2 min before the start; no version data", suggestedFix: "Revert PR #48"`; commit 3f9a2c1 gains `confidence: "low", evidence: "committed 50 min before the start", suggestedFix: "Revert commit 3f9a2c1"` (stored though Low; Task 5 hides it).
  - `CLOUDFLARE_ONLY`: `deploy 7f3a9c1` gains only `confidence: "high", evidence: "deployed 2 min before the onset; its version 7f3a9c1 carries 98% of failures"`: simulated, so no link or revert. It also gains `suggestedFix: "Roll back acme-checkout to version <first 7 characters of the fixture's version 41 id>…, the one live before this deploy"`, because the extra read finds version 41's deployment before the window. Put the fixture's real id and, if it has one, the tag in the expectation. If the simulated replay can't answer a deployments read that ends at the window's start, make it answer one from the fixture's deployments, the same way it filters other reads by time (Review Focus 1).

New, in "findChanges with Cloudflare" (Review Focus 1):
```ts
it("links and reverts an unfolded deployment's commit only in the one mapped repository (#63)", async () => {
  const live: LiveCloudflareTarget = { source: "cloudflare", accountId: "0".repeat(32), token: "t", service: "checkout", worker: WORKER };
  const run = async (linkRepos: string[]) => (await findChanges(env, measured, { ...CLOUDFLARE_ONLY, simulated: false, cloudflare: live, linkRepos },
    { now: NOW, cloudflareFor: () => simulatedWorker(T).source, writeReasons: stubReasons().writeReasons })).found[0];
  expect(await run(["acme/checkout"])).toMatchObject({ ref: "deploy 7f3a9c1", commitUrl: "https://github.com/acme/checkout/commit/9c4e7b2", suggestedFix: "Revert commit 9c4e7b2" });
  const unsure = await run(["acme/checkout", "acme/platform"]);
  expect(unsure).not.toHaveProperty("commitUrl");
  expect(unsure).not.toHaveProperty("suggestedFix");
});
```
`config.test.ts`, in "changePlan with Cloudflare (#19)":
```ts
it("names the service's repositories for commit links when Cloudflare is live, with or without a GitHub token (#63)", () => {
  metricsPlan.mockReturnValue(LIVE_WORKER);
  const { GITHUB_TOKEN: _token, ...noToken } = real;
  expect(changePlan(env(noToken), checkout)).toMatchObject({ source: "none", linkRepos: ["acme/checkout"] });
  expect(changePlan(env(real), checkout)).toMatchObject({ source: "github", linkRepos: ["acme/checkout"] });
  metricsPlan.mockReturnValue(SIMULATED_WORKER);
  expect(changePlan(env(real), checkout)).not.toHaveProperty("linkRepos");
});
```
`suspects.test.ts`, in "mergeSuspects" (Review Focus 3):
```ts
it("takes the scan's level, evidence and link, and drops a fix it no longer gives (#63)", () => {
  const stored = { ...pr48, status: "confirmed" as const, decidedBy: "Sam", decidedAt: AT, confidence: "medium" as const, evidence: "x", suggestedFix: "Revert PR #48" };
  const again = { ...pr48, confidence: "low" as const, evidence: "another version carries the failures", commitUrl: pr48.url };
  const [entry] = mergeSuspects([stored], [again], { complete: true }).list;
  expect(entry).toMatchObject({ status: "confirmed", decidedBy: "Sam", confidence: "low", evidence: again.evidence, commitUrl: pr48.url });
  expect(entry).not.toHaveProperty("suggestedFix");
});
```
`test/signals.test.ts`, in "anchors the look for changes at the onset…" (revert only: version 41 deployed before the 24 h window):
```ts
expect(top).toMatchObject({ confidence: "high", evidence: expect.stringMatching(/^deployed 2 min before the onset; its version 7f3a9c1 carries \d+% of failures$/), suggestedFix: "Revert PR #48" });
```
- [ ] **Step 2:** Run `npx vitest run --project unit src/worker/changes/scan.test.ts src/worker/changes/config.test.ts src/shared/suspects.test.ts`. Expected: FAIL (no fields, no `linkRepos`).
- [ ] **Step 3: Implement**, then in DESIGN.md: add the four fields to the data model's `suspectedChanges` line; in **Merging**, "takes the new score, time and title" becomes "…title, and its confidence level, evidence, commit link and suggested fix (#63)"; in **Confidence**, the link's repositories come from `GITHUB_REPOSITORIES` whenever Cloudflare is read live, with or without a GitHub token.
- [ ] **Step 4:** Run `npx vitest run --project unit src/worker/changes src/shared` and `npx vitest run --project workers-cloudflare test/signals.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit the files above: "Store each lead's confidence, evidence, commit link and fix".

### Task 5: What a lead shows, and the web record

**Files:** Modify `src/shared/suspects.ts`, `src/client/RecordPanel.tsx`, `src/client/styles.css`, `docs/DESIGN.md`. Test: `src/shared/suspects.test.ts`, `src/client/RecordPanel.test.ts`.

**Interfaces:** Consumes Task 4's fields. Produces, in `suspects.ts`:
```ts
export const CONFIDENCE_LABELS: Record<SuspectConfidence, string>; // "High confidence", "Medium confidence", "Low confidence"
export type LeadDetails = { confidence?: SuspectConfidence; evidence?: string; commitUrl?: string; suggestedFix?: string };
export function leadDetails(change: SuspectedChange): LeadDetails;
export function suspectBadge(change: SuspectedChange): string;
export function confidenceText(change: SuspectedChange): string;  // "High confidence: <evidence>", the bare label, or ""
export function commitLinkText(url: string): string;             // "GitHub PR #48" | "GitHub commit 9c4e7b2" (7, lowercase) | "GitHub link"
```
A lead is **current** when `suspected` and not `outdated`. `leadDetails`: `confidence` and `evidence` only for a current lead; `commitUrl` as `httpsUrl(commitUrl)` when it differs from the lead's url; `suggestedFix` always on a confirmed lead, on a current lead only at high or medium, never on a ruled-out or outdated one. `suspectBadge`: "Earlier check" when outdated, the level's label for a current lead that has one, else `STATUS_LABELS[status]`.

`RecordPanel.tsx` exports `SuspectLead({ change, startedAt, decider, resolved }: { change: SuspectedChange; startedAt: string; decider?: SuspectDecider; resolved: boolean })`, today's `<li>` moved out of the `map`. The badge's class gains `" confidence-" + level` and its text comes from `suspectBadge`. Between the simulated tag and the reason, in order: `<p className="evidence">`; `<p className="commit-link">` holding a link (`target="_blank" rel="noopener noreferrer"`) labelled by `commitLinkText`; `<p className="suggested-fix">{`Suggested fix: ${fix}`}</p>`. CSS: those classes get `flex-basis: 100%; margin: 0; font-size: 0.88rem`; `.badge.confidence-low` uses `--surface-2` with `--muted` text.

- [ ] **Step 1: Write the failing tests.** `suspects.test.ts`:
```ts
describe("what a lead shows (#63)", () => {
  const high = change("deploy 7f3a9c1", { source: "cloudflare", kind: "deploy", url: "https://dash.cloudflare.com/0123/deployments#d42", confidence: "high", evidence: "deployed in the onset minute", commitUrl: "https://github.com/acme/checkout/commit/9c4e7b2", suggestedFix: "Revert commit 9c4e7b2" });
  const { commitUrl, suggestedFix } = high;
  const low = { ...high, confidence: "low" as const };
  it("gives an undecided lead its level, evidence, link and fix", () => {
    expect([suspectBadge(high), confidenceText(high)]).toEqual(["High confidence", "High confidence: deployed in the onset minute"]);
    expect(leadDetails(high)).toEqual({ confidence: "high", evidence: "deployed in the onset minute", commitUrl, suggestedFix });
    expect([commitUrl!, pr48.url].map(commitLinkText)).toEqual(["GitHub commit 9c4e7b2", "GitHub PR #48"]);
  });
  it("shows a fix on High, Medium and confirmed leads only; a decision replaces the level", () => { // Review Focus 2
    expect(leadDetails(low)).toEqual({ confidence: "low", evidence: high.evidence, commitUrl });
    for (const lead of [high, low]) expect(leadDetails({ ...lead, status: "confirmed" })).toEqual({ commitUrl, suggestedFix });
    expect([suspectBadge({ ...high, status: "confirmed" }), suspectBadge({ ...high, outdated: true })]).toEqual(["Confirmed cause", "Earlier check"]);
    expect(leadDetails({ ...high, status: "ruled_out" })).toEqual({ commitUrl });
    expect(leadDetails({ ...high, outdated: true })).toEqual({ commitUrl });
  });
  it("keeps Worth a look on a lead from before the levels, and doesn't repeat the title's link", () => {
    expect(suspectBadge(pr48)).toBe("Worth a look");
    expect(leadDetails({ ...pr48, commitUrl: pr48.url })).toEqual({});
  });
});
```
`RecordPanel.test.ts`: `lead` is a Cloudflare `deploy b65c8a0` with `reason: "Lowers the payment timeout."`, `confidence: "high"`, `evidence: "deployed in the onset minute; its version b65c8a0 carries 100% of failures"`, `commitUrl: "https://github.com/acme/checkout/commit/ff79b37"`, `suggestedFix: "Roll back acme-checkout to version 54528b2 (5322486), the one live before this deploy"`; `html(c)` renders `SuspectLead` with `startedAt: "2026-12-13T10:00:00Z"`, `resolved: false`.
```ts
it("shows the level, its evidence, the commit link and the suggested fix above the reason (#63)", () => {
  const shown = html(lead);
  expect(shown).toContain(">High confidence<");
  const at = [lead.evidence!, `href="${lead.commitUrl}"`, `Suggested fix: ${lead.suggestedFix}`, lead.reason].map((t) => shown.indexOf(t));
  expect(at.every((index, i) => index >= 0 && (i === 0 || index > at[i - 1]!))).toBe(true);
});
```
- [ ] **Step 2:** Run `npx vitest run --project unit src/shared/suspects.test.ts src/client/RecordPanel.test.ts`. Expected: FAIL (helpers and `SuspectLead` missing).
- [ ] **Step 3: Implement**, and append to the DESIGN.md **Confidence** bullet what the record shows: the badge, then evidence, link and fix above the reason; the `leadDetails` rules; "Worth a look" on records from before #63.
- [ ] **Step 4:** Run `npx vitest run --project unit src/shared src/client`. Expected: PASS.
- [ ] **Step 5:** Commit the files above: "Show the confidence, evidence, commit link and fix in the record".

### Task 6: Slack and Jira posts

**Files:** Modify the `suspect_found` case in `src/worker/channels/slack.ts`, `jira-outbound.ts`, `simulated.ts`, and `docs/DESIGN.md`. Test: `slack.test.ts`, `jira-outbound.test.ts`, `test/changes.test.ts`.

**Interfaces:** Consumes `leadDetails`, `confidenceText`, `commitLinkText`. Produces `addComment(api, key, delivery, text, url?, more: ReturnType<typeof paragraph>[] = [])`; the `comment` closure passes `more` through. Each reason stays where it is.
- **Slack:** ` · ${confidenceText}` after the landing time on line 1; then the reason line, `link(commitUrl, commitLinkText(…))`, `Suggested fix: …`, each on its own line, escaped with `escapeSlack`.
- **Jira:** ` · ${confidenceText}` before the paragraph's `.`; then a linked paragraph for the commit and a plain one for the fix.
- **Simulated feed:** the same order, `[GitHub commit …](url)`, evidence and fix through `escapeMarkdown`.

- [ ] **Step 1: Write the failing tests.** In each file, `cfLead = { ...change, source: "cloudflare", where: "acme-checkout", ref: "deploy 7f3a9c1", title: "Deployed version 42 of acme-checkout", url: "https://dash.cloudflare.com/0123/workers/services/view/acme-checkout/production/deployments#d42", confidence: "high", evidence: "deployed in the onset minute; its version 7f3a9c1 carries 98% of failures", commitUrl: "https://github.com/acme/checkout/commit/9c4e7b2", suggestedFix: "Roll back acme-checkout to version 41a0000, the one live before this deploy" }`.

`slack.test.ts`, delivering `suspect_found` for `cfLead`, expects `calls[0]?.args.text`:
```ts
`*Change worth a look:* <${cfLead.url}|deploy 7f3a9c1 Deployed version 42 of acme-checkout> · deployed 2026-12-05 10:00 UTC · High confidence: ${cfLead.evidence}\n${change.reason}\n<${cfLead.commitUrl}|GitHub commit 9c4e7b2>\nSuggested fix: ${cfLead.suggestedFix}`
```
`jira-outbound.test.ts`: a new `paragraphsFor(event)` maps each `body.content` entry to `{ text, href }` (`commentFor` stays, so its `toEqual`s hold). Expect:
```ts
[{ text: `Change worth a look: deploy 7f3a9c1 Deployed version 42 of acme-checkout, deployed 2026-12-05 10:00 UTC · High confidence: ${cfLead.evidence}. ${change.reason}`, href: cfLead.url },
 { text: "GitHub commit 9c4e7b2", href: cfLead.commitUrl },
 { text: `Suggested fix: ${cfLead.suggestedFix}`, href: undefined }]
```
`test/changes.test.ts` (PR #48 is Medium: the workers project has no metrics). The simulated posts' regexes end:
- Slack: `` `UTC · Medium confidence: deployed 2 min before the start; no version data\\n${escapeRegExp(PR_48_REASON)}\\nSuggested fix: Revert PR #48$` ``
- Jira: `` `…no version data\\. ${escapeRegExp(PR_48_REASON)}\\nSuggested fix: Revert PR #48$` ``
- [ ] **Step 2:** Run `npx vitest run --project unit src/worker/channels -t "#63"` and `npx vitest run --project workers test/changes.test.ts`. Expected: FAIL (posts lack the new parts).
- [ ] **Step 3: Implement**; existing post tests pass unchanged. DESIGN.md: **Output**'s "each with a score, a reason…" becomes "…a score, a confidence level and its evidence (#63), a reason…", and after "never as "the cause."" add the "· High confidence: …" format and the two extra lines. **Merging**'s "Slack and Jira get the ref, the title, when it landed, the reason and a "(simulated)" label" becomes "…when it landed, its confidence level and evidence, the reason, the commit link and suggested fix when there are any, and a "(simulated)" label".
- [ ] **Step 4:** Rerun both Step 2 commands. Expected: PASS.
- [ ] **Step 5:** Commit the files above: "Post the confidence, commit link and fix to Slack and Jira".

### Task 7: The chat prompt

**Files:** Modify `src/worker/llm/prompt.ts` (only `changesForPrompt` and the rules text), `docs/DESIGN.md`. Test: `prompt.test.ts`.

**Interfaces:** Consumes `leadDetails`. Each `changesWorthALook` entry gains `confidence`, `evidence`, `suggestedFix` (from `leadDetails`, so a decided lead has no level) and `commitUrl: change.commitUrl ? httpsUrl(change.commitUrl) : undefined` (kept when it equals the lead's url: the prompt has no other url). Never `score`.

- [ ] **Step 1: Write the failing test**, in "incidentPromptContext":
```ts
it("gives each lead's level, evidence, link and fix, never the score (#63)", () => {
  const url = "https://github.com/acme/checkout/pull/48";
  const lead = change("acme/checkout", "PR #48", url, { score: 0.98, confidence: "high", evidence: "e", commitUrl: url, suggestedFix: "Revert PR #48" });
  const now = new Date("2026-12-05T10:05:00Z");
  const context = incidentPromptContext({ ...incident, suspectedChanges: [lead] }, now, "UTC");
  const [entry] = (JSON.parse(context.slice(context.indexOf("{"))) as { changesWorthALook: Record<string, unknown>[] }).changesWorthALook;
  expect(entry).toMatchObject({ confidence: "high", evidence: "e", commitUrl: url, suggestedFix: "Revert PR #48" });
  expect(entry).not.toHaveProperty("score");
  const rules = chatInstructions(incident, now, "UTC");
  expect(rules).toContain("never as a number or a percentage");
  expect(rules).toContain("High is still a lead to check, never the cause.");
});
```
- [ ] **Step 2:** Run `npx vitest run --project unit src/worker/llm/prompt.test.ts`. Expected: FAIL (fields missing).
- [ ] **Step 3: Implement.** Add the fields; the doc comment says entries carry no score and no url but `commitUrl`. Under "Recent code changes", "by its ref and timing" becomes "by its ref, timing and confidence", and add:
  - "- A change's confidence (high, medium or low) and its evidence come from code, from the metrics, the timing, the service's scope and the files. Quote the level as a word, like "high confidence", never as a number or a percentage, and never change it. High is still a lead to check, never the cause."
  - "- commitUrl is the change's GitHub link and suggestedFix is code's suggestion for the team, such as a rollback or a revert. You may quote them; never carry out a fix or offer to."

  In DESIGN.md's "The record is in the prompt", list the four fields and these two rules.
- [ ] **Step 4:** Run `npx vitest run --project unit src/worker/llm`. Expected: PASS.
- [ ] **Step 5:** Commit the three files: "Give the chat prompt each lead's confidence, link and fix".

### Task 8: README and full verification

**Files:** Modify `README.md`.

- [ ] **Step 1:** In the README's `src/worker/changes/` row, append ", and each lead's confidence level with its evidence, commit link and suggested fix (#63)".
- [ ] **Step 2:** Run `npm test`. Expected: `unit`, `workers`, `workers-cloudflare` and `test:scripts` all pass.
- [ ] **Step 3:** Run `npm run typecheck`. Expected: exit 0 (it checks the tests under `src/worker`, such as `confidence.test.ts`'s typed `cases`).
- [ ] **Step 4:** Run `git diff main -- src/client src/worker/channels src/worker/llm/prompt.ts | grep "^+.*score"`. Expected: no output.
- [ ] **Step 5:** Commit `README.md`: "README: confidence on changes worth a look".
