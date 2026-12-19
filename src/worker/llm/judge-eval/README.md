# Judge eval (#57)

`npm run judge:cases` runs the stated-rule tests in Node, captures their gate calls, and regenerates `cases.json` and `suspect-lists.json` offline. The case ID hashes the fields the judge reads when the cases are built. Rule cases use the originating test as their label source and rebuild record context with the current `judgeContext` for recording and replay. The calls come from `stated.test.ts` only: the severity phrasings added by #13 live in `severity-stated.test.ts`, which `judge:cases` doesn't read, so adding one never changes `cases.json` and never makes the recording stale. The 30 hand labels include eight examples from the issue comment, 20 resolve examples, and two negated change decisions. When two suspects share a PR number, the proposal names the repository so the judge can distinguish them. The generic action-item cases carry the reporter's raw message in `input.text` because that gate returns only a boolean.

`label-fixes.json` overrides four rule labels a careful reader would set the other way (each with its reason); the rules are deliberately cautious, and the judge is scored on what the message means.

The sample includes every hand label, at least 15 cases per tool and expected value wherever available, and enough remaining cases in hash order to reach 300.

| Tool | True | False | Sampled true | Sampled false |
| --- | ---: | ---: | ---: | ---: |
| `add_action_item` | 10 | 18 | 10 | 15 |
| `assign_role` | 214 | 151 | 25 | 23 |
| `mark_suspect` | 238 | 770 | 31 | 107 |
| `resolve_incident` | 10 | 10 | 10 | 10 |
| `set_severity` | 19 | 17 | 15 | 15 |
| `set_status` | 44 | 172 | 15 | 24 |
| **Total** | **535** | **1,138** | **106** | **194** |

## Record and compare

Run these from the repository root with a Cloudflare account that has Workers AI access.

```sh
npx wrangler login
npm run record:judge -- --model gemma
npm run record:judge -- --model gpt-oss
```

Both commands record the 300-case sample through the remote AI binding in `wrangler.jsonc`. Add `--all` for the full 1,673 cases or `--limit N` to cap new calls for a run. Each entry stores the raw structured answer or call error, the hash of the exact prompt sent, and the elapsed time. Reruns keep successful entries whose fingerprint and prompt hash still match, fill missing and stale entries first, and retry failed calls with any remaining capacity. The summaries report outcomes by tool and expected value and the p50/p95 latency for recorded cases in scope. Compare the two models on the same sample.

CI reads `verdicts.<model>.json` for `JUDGE_MODEL_NAME` and scores each saved answer with the current judge logic, without credentials or model calls. Add the live recording for that model to the repository. The replay requires an entry for every sampled ID. Changes to the model, instructions, generation settings, or answer schema make the recording stale. An entry goes stale when its prompt changes. The limits are 3% wrong applies among expected-false cases, 10% asks among expected-true cases, and 3% failed calls overall. The eight issue examples also appear in their own table.

## Results (2026-12-07)

The first judge was shown the proposed change and asked whether the message states it. Both models talked themselves into it: gemma applied 38 of 198 changes the message doesn't state, among them ruling out a change the message called the cause. The judge now reports what the message says about the subject the change touches, without the proposed value, and code compares (see judge.ts). On the 300-case sample:

| Model | Wrong applies (of 194 not stated) | Stated: applied / held / asked (of 106) | Failed calls | p50 / p95 |
| --- | ---: | ---: | ---: | ---: |
| gemma (`@cf/google/gemma-4-26b-a4b-it`, reasoning off) | 5 (2.6%) | 80 / 21 / 4 | 1 | 2.5 s / 5.5 s |
| gpt-oss (`@cf/openai/gpt-oss-20b`) | 32 (16.5%) | 87 / 10 / 8 | 4 | 1.9 s / 4.6 s |

Gemma is the judge (`JUDGE_MODEL_NAME`). Two of its five wrong applies are arguable ("Confirm PR 48 as the cause, it broke payments and the health change broke checkout"). Two miss a limit the instructions name (an alert in another tool, an id two listed changes share). One reads "I'm passing IC to whoever is free" as the writer taking IC; a role still waits for the named person to confirm it. Gemma marks "PR 48 isn't the cause" as a negated not_cause, so code reads that as a rule-out (see verdictOf); it reads "don't rule it out" and "we can't rule it out" as unsure. Gemma with reasoning on timed out on most calls at 20 seconds.
