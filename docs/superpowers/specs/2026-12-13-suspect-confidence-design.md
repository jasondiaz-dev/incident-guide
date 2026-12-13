# Confidence on changes worth a look (#63)

## Intent

Every lead under **Changes worth a look** shows the same "Worth a look" badge today. In the live #19 run on 2026-12-13, that badge sat on the bad deploy (commit ff79b37, whose Worker version carried 100% of the failures). It also sat on two Cloudflare audit entries from the same minute that had nothing to do with it. Responders need to see which lead to check first, and why. A deploy the metrics point at must not look as credible as noise that only shares its timing.

## Goals

- Each undecided lead shows a confidence level, **High**, **Medium** or **Low**, with the evidence behind it in one short line.
- Each lead shows its GitHub commit link and a suggested fix when those are available.
- The same level, evidence, link and fix appear in the web record, the Slack and Jira posts, and the chat prompt.

## Non-goals

- Changing the ranking order. Code still ranks by score, and the level is a label next to it.
- The Guide carrying out a fix. It stays read-only and only suggests.

## Anti-goals

- A level that reads as a probability or as "the cause". The level is never a number or a percentage, and High is still a lead until a person confirms it.
- The model choosing or changing a level. Code computes it, and the model may only quote it.

## Constraints

- docs/DESIGN.md: "The score is never shown in the UI, the chat prompt or the channels, because it would read as a probability." The score stays hidden. That rule gets a sentence saying the level and its evidence are shown instead, as words.
- Code computes every score, and the model only writes the one-line reason (src/worker/changes/score.ts).

## Approaches

1. **Thresholds on the score.** For example, High from 0.7. Rejected: in the live run all three leads landed in the onset minute and scored alike, so the score couldn't tell them apart.
2. **Evidence tiers computed in code.** Picked by the user on 2026-12-13. The level comes from named evidence: the metrics tie, timing, scope and content. The same facts produce the evidence line, so the level always says why.
3. **The model assigns the level.** Rejected: it breaks "code computes, the model quotes", and a model can talk itself into High.

## Design

**Levels.** These apply to undecided leads only. Confirmed and Ruled out replace the level once a person decides.

- **High**: all of these:
  - the metrics tie the change to the failures (decided by the user);
  - it is in the service's scope;
  - it landed in the anchor's minute or up to 30 minutes before it.
- **Medium**: in scope and in that 30-minute window, not docs- or tests-only, nothing against it, and no metrics tie.
- **Low**: anything else. That covers:
  - another version carries the failures (the version factor's mismatch case);
  - docs or tests only;
  - unsure scope (account-wide, or outside the service's folder in a shared repo);
  - landed after the anchor;
  - landed more than 30 minutes before it.

**Metrics tie.** The lead put a Worker version live (its own, or through a deployment folded into it), and that version carries at least `VERSION_FAILED_SHARE` of the failures or fails at `VERSION_RATE_RATIO` times the other versions' rate. These are the conditions under which `versionFactor` returns 1 because of the data, not because the data is missing. With no version data there is no tie, so nothing can be High. That follows the user's rule.

**Anchor and window.** *My call*: use the same anchor the ranking uses (`scanAnchor`: the metrics onset when there is one, otherwise the reported start), with a 30-minute window, as a named constant.

**Evidence line.** Built by code from the same facts, as short clauses joined by "; ". For example:
- "deployed in the onset minute; its version b65c8a0 carries 100% of failures"
- "landed 12 min before the onset; no version data"
- "touches only docs and tests"
- "account-wide change"
- "landed after the start"
- "another version carries the failures"

**Commit link.** The GitHub commit (or PR) link when the lead has one. GitHub leads already link to their commit or PR. A Cloudflare deployment whose tag or message carries a commit SHA, in a repository mapped to the service, gets `https://github.com/<repo>/commit/<sha>` even when GitHub wasn't read. Otherwise there is no link.

**Suggested fix.** *My call*: computed by code, never written by the model, and shown only on High and Medium leads. The scan reads one more Cloudflare page, the last deployment before its window, so the window's first deployment (often the bad one) has a version to roll back to. That was the user's decision on 2026-12-13; without it, the bad deploy usually got only a revert.
- A deployment that put a version live, when the version live before it is known: "Roll back acme-checkout to version 54528b2 (5322486), the one live before this deploy".
- A merged PR: "Revert PR #48". A lone commit: "Revert commit ff79b37".
- A folded deploy and PR: the rollback first, then the revert.
- Configuration and audit changes: none, because the audit log doesn't say what the setting was before.

**Where it shows.**
- **Web record**: the badge reads "High confidence", "Medium confidence" or "Low confidence" instead of "Worth a look". The evidence line goes under the title, then the commit link and "Suggested fix: …". The reason stays where it is.
- **Slack and Jira** "Change worth a look" posts add "· High confidence: <evidence>", then the commit link and the suggested fix on their own lines.
- **Chat prompt**: each entry in `changesWorthALook` gains `confidence`, `evidence`, `commitUrl` and `suggestedFix`, and never the score. The prompt says the level comes from code and is quoted as words, never as a percentage. It also says High is still a lead to check, never the cause.

**Records from before this change.** Their leads have no level and keep showing "Worth a look" until the next scan.

## Left to the builder

- Field names and where the level is computed (next to `scoreChange` or in a `confidenceOf` helper in score.ts), and how it reaches the record (`SuspectedChange`).
- Whether folded GitHub leads carry the deployment's `workerVersion`. If not, carry it, so a PR deployed through Cloudflare can be High.
- Tests for each rule: High needs the tie; no version data means at most Medium; a mismatch means Low; docs-only means Low; after the start means Low; the 30-minute edge; decided leads show no level; the suggested fix for each kind; the commit link for an unfolded deploy with a SHA.
- docs/DESIGN.md: the score sentence, "Recent changes", and the prompt bullet that lists the `changesWorthALook` fields.
