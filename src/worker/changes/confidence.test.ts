import { expect, it } from "vitest";
import type { SuspectConfidence } from "../../shared/incident";
import { CONFIDENCE_WINDOW_MIN, confidenceOf, type ConfidenceContext } from "./confidence";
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
