import { expect, it } from "vitest";
import type { SuspectConfidence } from "../../shared/incident";
import { changeTiming } from "../../shared/suspects";
import { CONFIDENCE_WINDOW_MIN, commitUrlOf, confidenceOf, suggestedFixOf, type ConfidenceContext } from "./confidence";
import { CLOUDFLARE_ACCOUNT_REPO } from "./score";
import type { ChangeCandidate, RepoScope } from "./types";

const T = Date.parse("2026-12-05T10:00:00.000Z");
const before = (minutes: number) => new Date(T - minutes * 60_000).toISOString();
const V42 = "7f3a9c1e-5b2d-4c8a-9e1f-0a2b3c4d5e42";
const V41 = "1b2c3d4e-5f60-4718-8293-a4b5c6d7e841";
const WHOLE: RepoScope = { repo: "acme/checkout", shared: false };
const SHARED: RepoScope = { ...WHOLE, shared: true };
const PATHED: RepoScope = { ...WHOLE, path: "services/checkout" };
const TIED = [
  { id: V42, number: 42, requests: 270, failed: 50 },
  { id: V41, number: 41, requests: 900, failed: 1 },
];
const OTHER = [
  { id: V42, number: 42, requests: 270, failed: 1 },
  { id: V41, number: 41, requests: 900, failed: 50 },
];

function change(kind: ChangeCandidate["kind"], minutes: number, fields: Partial<ChangeCandidate> = {}): ChangeCandidate {
  return {
    repo: "acme/checkout",
    kind,
    ref: `${kind} ${minutes}`,
    title: "A change",
    description: "",
    url: `https://github.com/acme/checkout/${kind}/${minutes}`,
    at: before(minutes),
    files: null,
    ...fields,
  };
}
const deploy = (minutes: number, fields: Partial<ChangeCandidate> = {}) =>
  change("deploy", minutes, { deployedAt: before(minutes), workerVersion: V42, ...fields });

const TIE = "its version 7f3a9c1 carries 98% of failures";
const FASTER = [
  { id: V42, number: 42, requests: 100, failed: 20 },
  { id: V41, number: 41, requests: 1000, failed: 30 },
];
const ODD = [
  { id: V42, number: 42, requests: 100, failed: 4 },
  { id: V41, number: 41, requests: 0, failed: 6 },
];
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
  // Rounded to the nearest minute, as the card's timing line (changeTiming) rounds it:
  [change("commit", 30 + 1 / 60), { versions: undefined }, "medium", "committed 30 min before the onset; no version data"],
  [change("commit", 30.5 + 1 / 60), { versions: undefined }, "low", "committed 31 min before the onset"],
  [deploy(40 / 60), {}, "high", `deployed 1 min before the onset; ${TIE}`],
  [deploy(20 / 60), {}, "high", `deployed under a minute before the onset; ${TIE}`],
  [deploy(2, { workerVersion: "0000000-x" }), {}, "medium", "deployed 2 min before the onset; its version isn't in the metrics"],
  // Floored exactly: 29/50 isn't 57%, and 92/93 isn't 99%.
  [deploy(2), { versions: [{ ...TIED[0]!, failed: 29 }, { ...TIED[1]!, failed: 21 }] }, "high", "deployed 2 min before the onset; its version 7f3a9c1 carries 58% of failures"],
  [deploy(2), { versions: [{ ...TIED[0]!, failed: 92 }, { ...TIED[1]!, failed: 1 }] }, "high", "deployed 2 min before the onset; its version 7f3a9c1 carries 98% of failures"],
  [deploy(2), { versions: [{ id: V42, number: 42, requests: 10, failed: 3 }, { id: V41, number: 41, requests: 1000, failed: 100 }] }, "high", "deployed 2 min before the onset; its version 7f3a9c1 fails at 3 times the other versions' rate"],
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
it("gives an 80-second gap as 1 min, as the card's timing line does (#63)", () => {
  const at = new Date(T - 80_000).toISOString();
  const { evidence } = confidenceOf(deploy(2, { at, deployedAt: at }), { anchorMs: T, anchor: "start", scope: WHOLE, versions: TIED });
  expect(evidence).toBe(`deployed 1 min before the start; ${TIE}`);
  expect(changeTiming(at, new Date(T).toISOString())).toBe("1 min before the start");
});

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
  // A version tagged with the full $GITHUB_SHA is named by its first 7 characters, like the revert.
  const fullTag = { worker: "acme-checkout", versionId: "54528b2c-0000-4000-8000-000000000040", sha: "5322486f0e1d2c3b4a5968778695a4b3c2d1e0f9" };
  expect(fix(deploy(2, { ...cf, rollbackTo: fullTag }), { commitUrl: LINK }))
    .toBe("Roll back acme-checkout to version 54528b2 (5322486), the one live before this deploy; then revert commit 9c4e7b2");
  // A run of digits ("Release 20261213") is never taken for a commit to revert.
  expect(fix(deploy(2, { ...cf, sha: "20261213" }), { commitUrl: LINK })).toBeUndefined();
  expect(fix(deploy(2, { ...cf, sha: "20261213", ...to41 }), { commitUrl: LINK })).toBe(BACK);
});
it("links a commit only when the repository is certain (#63)", () => {
  const unfolded = deploy(2, { ...cf, url: "https://dash.cloudflare.com/0123/workers/services/view/acme-checkout/production/deployments#d42" });
  expect(commitUrlOf(change("pr", 5, { url: "https://github.com/acme/checkout/pull/48" }), [])).toBe("https://github.com/acme/checkout/pull/48");
  expect(commitUrlOf(unfolded, ["acme/checkout"])).toBe(LINK);
  for (const repos of [["acme/checkout", "acme/platform"], []]) expect(commitUrlOf(unfolded, repos)).toBeUndefined();
  expect(commitUrlOf({ ...unfolded, simulated: true }, ["acme/checkout"])).toBeUndefined();
  // A rollback's SHA is the restored, known-good commit's: it isn't the lead's.
  expect(commitUrlOf({ ...unfolded, ref: "rollback 41a0000", title: "Rolled back acme-checkout to version 41" }, ["acme/checkout"])).toBeUndefined();
  // Nor is a run of digits from a deploy message ("Release 20261213").
  expect(commitUrlOf({ ...unfolded, sha: "20261213" }, ["acme/checkout"])).toBeUndefined();
});
