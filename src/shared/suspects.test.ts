import { describe, expect, it } from "vitest";
import { blankIncident, type Incident, type SuspectedChange } from "./incident";
import {
  changeLanded,
  changeTiming,
  commitLinkText,
  confidenceText,
  decidedAfter,
  decideSuspect,
  escapeMarkdown,
  findSuspect,
  leadDetails,
  MAX_SUSPECTS,
  mergeSuspects,
  orderForDisplay,
  suspectBadge,
} from "./suspects";

const AT = "2026-12-05T10:05:00.000Z";
const record = (changes: Partial<Incident> = {}): Incident => ({ ...blankIncident("inc", new Date("2026-12-05T10:00:00Z")), ...changes });

function change(ref: string, fields: Partial<SuspectedChange> = {}): SuspectedChange {
  const slug = ref.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return {
    source: "github",
    where: "acme/checkout",
    kind: "pr",
    ref,
    title: `Change ${ref}`,
    url: `https://github.com/acme/checkout/${slug}`,
    at: "2026-12-05T09:58:00.000Z",
    score: 0.5,
    reason: `Reason for ${ref}`,
    status: "suspected",
    ...fields,
  };
}

const pr48 = change("PR #48", { kind: "deploy", url: "https://github.com/acme/checkout/pull/48", score: 0.98 });
const health = change("commit 3f9a2c1", {
  kind: "commit",
  url: "https://github.com/acme/checkout/commit/3f9a2c1d4e5f60718293a4b5c6d7e8f901234567",
  score: 0.48,
});
const release = change("v1.8.0", { kind: "release", url: "https://github.com/acme/checkout/releases/tag/v1.8.0", score: 0.23 });

describe("a Cloudflare deployment folded into its PR (#19)", () => {
  const DEPLOY_URL = "https://dash.cloudflare.com/acct/workers/services/view/acme-checkout/production/deployments#d42";
  const deployment = change("deploy 7f3a9c1", {
    source: "cloudflare", where: "acme-checkout", kind: "deploy", url: DEPLOY_URL, title: "Deployed version 42 of acme-checkout", score: 0.98,
  });
  const folded = { ...pr48, reason: "", aliases: [DEPLOY_URL] };
  const confirmed = (entry: SuspectedChange): SuspectedChange => ({ ...entry, status: "confirmed", decidedBy: "Sam", decidedAt: AT });

  it("becomes the PR, decision kept and nothing added, when GitHub is read again after a scan without it", () => {
    const { list, added } = mergeSuspects([confirmed(deployment)], [folded, health], { complete: true });
    expect(added.map((c) => c.ref)).toEqual(["commit 3f9a2c1"]);
    expect(list[0]).toEqual({
      ...pr48, reason: deployment.reason, status: "confirmed", decidedBy: "Sam", decidedAt: AT, aliases: [DEPLOY_URL],
    });
  });

  it("keeps the PR, decision and all, when a scan without GitHub finds the deployment on its own", () => {
    const stored = confirmed({ ...pr48, aliases: [DEPLOY_URL] });
    const { list, added } = mergeSuspects([stored], [deployment], { complete: false });
    expect(added).toEqual([]);
    expect(list).toEqual([stored]);
    // Not outdated by a complete scan either: it was found, under its other url.
    expect(mergeSuspects([stored], [deployment], { complete: true }).list).toEqual([stored]);
  });

  it("leaves a deployment entry alone when the PR it was folded into is listed already", () => {
    const pr = confirmed(pr48);
    const { list, added } = mergeSuspects([pr, deployment], [folded], { complete: true });
    expect(added).toEqual([]);
    expect(list.map((c) => c.url)).toEqual([pr48.url, DEPLOY_URL]);
    expect(list[1]!.outdated).toBeUndefined();
  });

  it("is decided and named by either url", () => {
    const incident = record({ suspectedChanges: [{ ...pr48, aliases: [DEPLOY_URL] }] });
    const decided = decideSuspect(incident, DEPLOY_URL, "rule_out", "Sam", AT);
    expect(decided).toMatchObject({ ok: true, changed: true });
    expect(decided.ok && decided.incident.suspectedChanges[0]).toMatchObject({ url: pr48.url, status: "ruled_out" });
    expect(findSuspect(incident.suspectedChanges, DEPLOY_URL)).toMatchObject({ ok: true, change: { url: pr48.url } });
  });
});

describe("mergeSuspects", () => {
  it("adds new changes as suspected, in the order found", () => {
    const { list, added } = mergeSuspects([], [pr48, health], { complete: true });
    expect(list.map((c) => c.ref)).toEqual(["PR #48", "commit 3f9a2c1"]);
    expect(added).toEqual(list);
    expect(list.every((c) => c.status === "suspected")).toBe(true);
  });

  it("takes the scan's level, evidence and link, and drops a fix it no longer gives (#63)", () => {
    const stored = { ...pr48, status: "confirmed" as const, decidedBy: "Sam", decidedAt: AT, confidence: "medium" as const, evidence: "x", suggestedFix: "Revert PR #48" };
    const again = { ...pr48, confidence: "low" as const, evidence: "another version carries the failures", commitUrl: pr48.url };
    const [entry] = mergeSuspects([stored], [again], { complete: true }).list;
    expect(entry).toMatchObject({ status: "confirmed", decidedBy: "Sam", confidence: "low", evidence: again.evidence, commitUrl: pr48.url });
    expect(entry).not.toHaveProperty("suggestedFix");
  });

  describe("a change found only under one of its aliases (#63)", () => {
    const DEPLOY_URL = "https://dash.cloudflare.com/acct/workers/services/view/acme-checkout/production/deployments#d42";
    const FIX = "Roll back acme-checkout to version 1b2c3d4, the one live before this deploy; then revert PR #48";
    const stored: SuspectedChange = {
      ...pr48, status: "confirmed", decidedBy: "Sam", decidedAt: AT, aliases: [DEPLOY_URL],
      confidence: "high", evidence: "x", suggestedFix: FIX,
    };
    const deploy: SuspectedChange = change("deploy 7f3a9c1", {
      source: "cloudflare", where: "acme-checkout", kind: "deploy", url: DEPLOY_URL, score: 0.98,
      confidence: "high", evidence: "y", commitUrl: "https://github.com/acme/checkout/commit/9c4e7b2", suggestedFix: "Revert commit 9c4e7b2",
    });

    it("takes the scan's evidence, commit link and fix, and keeps the rest", () => {
      const [entry] = mergeSuspects([stored], [deploy], { complete: true }).list;
      expect(entry).toEqual({
        ...stored, evidence: "y", commitUrl: "https://github.com/acme/checkout/commit/9c4e7b2", suggestedFix: "Revert commit 9c4e7b2",
      });
      expect(entry).toMatchObject({ url: pr48.url, ref: "PR #48", title: pr48.title, status: "confirmed", decidedBy: "Sam" });
    });

    it("drops a fix the scan no longer gives", () => {
      const { suggestedFix: _fix, ...noFix } = deploy;
      const [entry] = mergeSuspects([stored], [noFix], { complete: true }).list;
      expect(entry).not.toHaveProperty("suggestedFix");
      expect(entry).toMatchObject({ evidence: "y", status: "confirmed" });
    });

    it("reports no change when the four fields are the same", () => {
      const current = [{ ...stored, evidence: "y", commitUrl: deploy.commitUrl, suggestedFix: "Revert commit 9c4e7b2" }];
      expect(mergeSuspects(current, [deploy], { complete: true }).list).toBe(current);
    });
  });

  it("adds at most 3 new changes per scan and never duplicates a url", () => {
    const found = [pr48, health, pr48, release, change("PR #45")];
    const { list, added } = mergeSuspects([], found, { complete: true });
    expect(added.map((c) => c.ref)).toEqual(["PR #48", "commit 3f9a2c1", "v1.8.0"]);
    expect(new Set(list.map((c) => c.url)).size).toBe(list.length);
  });

  it("keeps a person's decision, who made it and the stored reason when found again", () => {
    const decided = { ...pr48, status: "confirmed" as const, decidedBy: "Sam", decidedAt: AT, reason: "Lowers the timeout" };
    const again = { ...pr48, score: 0.7, title: "Renamed", at: "2026-12-05T09:50:00.000Z", reason: "" };
    const { list, added } = mergeSuspects([decided], [again], { complete: true });
    expect(added).toEqual([]);
    expect(list).toEqual([{ ...decided, score: 0.7, title: "Renamed", at: "2026-12-05T09:50:00.000Z" }]);
  });

  it("takes the scan's reason when the stored one is empty", () => {
    const { list } = mergeSuspects([{ ...pr48, reason: "" }], [pr48], { complete: true });
    expect(list[0].reason).toBe(pr48.reason);
  });

  it("marks a suspected change outdated only after a complete scan, and never a decided one", () => {
    const ruledOut = { ...health, status: "ruled_out" as const, decidedBy: "Sam", decidedAt: AT };
    const current = [pr48, ruledOut];

    const partial = mergeSuspects(current, [], { complete: false });
    expect(partial.list).toBe(current);

    const complete = mergeSuspects(current, [], { complete: true });
    expect(complete.list).toEqual([{ ...pr48, outdated: true }, ruledOut]);
    expect(complete.list[1]).toBe(ruledOut);
  });

  it("never marks outdated a change a person put back on the list", () => {
    const reopened = { ...health, decidedAt: AT };
    const { list } = mergeSuspects([pr48, reopened], [], { complete: true });
    expect(list).toEqual([{ ...pr48, outdated: true }, reopened]);
  });

  it("clears the outdated mark when a change is found again, even by a partial scan", () => {
    const { list } = mergeSuspects([{ ...pr48, outdated: true }], [pr48], { complete: false });
    expect(list).toEqual([pr48]);
  });

  it("follows the scan's simulated mark", () => {
    const simulated = { ...pr48, simulated: true as const };
    expect(mergeSuspects([pr48], [simulated], { complete: true }).list[0].simulated).toBe(true);
    expect(mergeSuspects([simulated], [pr48], { complete: true }).list[0]).not.toHaveProperty("simulated");
  });

  it("returns the very same list when nothing changed", () => {
    const current = [pr48, { ...health, outdated: true as const }];
    const result = mergeSuspects(current, [{ ...pr48, reason: "" }], { complete: true });
    expect(result.list).toBe(current);
    expect(result.added).toEqual([]);
  });

  it("drops only the lowest-scored outdated suspected changes past the cap", () => {
    const old = Array.from({ length: 8 }, (_, i) =>
      change(`PR #${i + 1}`, { score: 0.3 + i / 100, ...(i < 4 ? { outdated: true as const } : { status: "ruled_out" as const }) }),
    );
    const { list } = mergeSuspects(old, [pr48, health, release], { complete: false });
    expect(list).toHaveLength(MAX_SUSPECTS);
    expect(list.map((c) => c.ref)).not.toContain("PR #1");
    expect(list.map((c) => c.ref)).toContain("PR #3");
    expect(list.map((c) => c.ref)).toContain("v1.8.0");
  });

  it("keeps going past the cap rather than drop a change that isn't outdated", () => {
    const old = Array.from({ length: 9 }, (_, i) => change(`PR #${i + 1}`, { status: "confirmed" }));
    const { list } = mergeSuspects(old, [pr48, health], { complete: true });
    expect(list).toHaveLength(11);
  });
});

describe("decideSuspect", () => {
  const open = record({ suspectedChanges: [pr48, health] });

  it("confirms a change as a cause and names the person", () => {
    const result = decideSuspect(open, pr48.url, "confirm", "Sam", AT);
    expect(result).toMatchObject({ ok: true, changed: true, message: "Sam confirmed PR #48 as a cause." });
    if (!result.ok) return;
    expect(result.incident.suspectedChanges[0]).toEqual({ ...pr48, status: "confirmed", decidedBy: "Sam", decidedAt: AT });
    expect(result.incident.suspectedChanges[1]).toBe(health);
  });

  it("rules a change out and clears its outdated mark", () => {
    const incident = record({ suspectedChanges: [pr48, { ...health, outdated: true }] });
    const result = decideSuspect(incident, health.url, "rule_out", "Sam", AT);
    expect(result).toMatchObject({ ok: true, message: "Sam ruled out commit 3f9a2c1." });
    if (!result.ok) return;
    expect(result.incident.suspectedChanges[1]).toEqual({ ...health, status: "ruled_out", decidedBy: "Sam", decidedAt: AT });
  });

  it("puts a change back on the list, forgets who decided it and keeps when", () => {
    const incident = record({ suspectedChanges: [{ ...pr48, status: "confirmed", decidedBy: "Sam", decidedAt: AT }] });
    const later = "2026-12-05T10:09:00.000Z";
    const result = decideSuspect(incident, pr48.url, "reopen", "Ana", later);
    expect(result).toMatchObject({ ok: true, changed: true, message: "Ana put PR #48 back on the list." });
    if (!result.ok) return;
    // The time keeps an older Slack statement from overriding it (decidedAfter).
    expect(result.incident.suspectedChanges[0]).toEqual({ ...pr48, decidedAt: later });
    expect(decidedAfter(result.incident.suspectedChanges[0]!, AT)).toBe(true);
    expect(decidedAfter(result.incident.suspectedChanges[0]!, "2026-12-05T10:10:00.000Z")).toBe(false);
    expect(decidedAfter(pr48, AT)).toBe(false);
  });

  it("changes nothing when the change already has that status", () => {
    const confirmed = record({ suspectedChanges: [{ ...pr48, status: "confirmed", decidedBy: "Sam", decidedAt: AT }] });
    const result = decideSuspect(confirmed, pr48.url, "confirm", "Ana", AT);
    expect(result).toMatchObject({ ok: true, changed: false, message: "PR #48 is already confirmed as a cause." });
    if (!result.ok) return;
    expect(result.incident).toBe(confirmed);

    expect(decideSuspect(open, health.url, "reopen", "Sam", AT)).toMatchObject({
      changed: false,
      message: "Commit 3f9a2c1 is already on the list.",
    });
  });

  it("says Someone and records no decider for an empty or emoji name", () => {
    for (const author of [undefined, "", "🦊"]) {
      const result = decideSuspect(open, pr48.url, "rule_out", author, AT);
      expect(result).toMatchObject({ ok: true, message: "Someone ruled out PR #48." });
      if (!result.ok) return;
      expect(result.incident.suspectedChanges[0]).not.toHaveProperty("decidedBy");
      expect(result.incident.suspectedChanges[0].decidedAt).toBe(AT);
    }
  });

  it("refuses a change that isn't listed", () => {
    expect(decideSuspect(open, "https://github.com/acme/checkout/pull/99", "confirm", "Sam", AT)).toEqual({
      ok: false,
      status: 404,
      error: "That change isn't in the list of changes worth a look.",
    });
  });

  it("refuses every decision once the incident is resolved", () => {
    const resolved = { ...open, status: "resolved" as const };
    expect(decideSuspect(resolved, pr48.url, "confirm", "Sam", AT)).toMatchObject({ ok: false, status: 409 });
  });
});

describe("findSuspect", () => {
  const list = [pr48, health, release];

  it.each([
    ["the exact url", pr48.url, "PR #48"],
    ["the ref", "PR #48", "PR #48"],
    ["lowercase without the hash", "pr 48", "PR #48"],
    ["just the hash", "#48", "PR #48"],
    ["just the number", "48", "PR #48"],
    ["a pull request", "pull request #48", "PR #48"],
    ["the commit ref", "commit 3f9a2c1", "commit 3f9a2c1"],
    ["a SHA prefix", "3f9a2c1d", "commit 3f9a2c1"],
    ["a full SHA", "3f9a2c1d4e5f60718293a4b5c6d7e8f901234567", "commit 3f9a2c1"],
    ["the tag", "v1.8.0", "v1.8.0"],
    ["the release", "release 1.8.0", "v1.8.0"],
  ])("matches %s", (_name, text, ref) => {
    expect(findSuspect(list, text)).toMatchObject({ ok: true, change: { ref } });
  });

  it("matches a short SHA ref from a longer SHA", () => {
    const short = change("commit 7d1e0f4", { kind: "commit", url: "https://example.test/fixture#commit-7d1e0f4" });
    expect(findSuspect([short], "7d1e0f4aa")).toMatchObject({ ok: true, change: { ref: "commit 7d1e0f4" } });
  });

  it("lists the refs when nothing matches", () => {
    expect(findSuspect(list, "PR 99")).toEqual({
      ok: false,
      error: 'No change worth a look matches "PR 99". The list has PR #48, commit 3f9a2c1, v1.8.0.',
    });
    expect(findSuspect([], "PR 48")).toMatchObject({ ok: false, error: "There are no changes worth a look yet." });
  });

  it("reports ambiguity with repository-qualified refs, and takes a repository to settle it", () => {
    const other = { ...pr48, where: "acme/platform", url: "https://github.com/acme/platform/pull/48" };
    const both = [pr48, other];
    const result = findSuspect(both, "PR #48");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("acme/checkout PR #48, acme/platform PR #48");

    expect(findSuspect(both, "acme/platform PR #48")).toMatchObject({ ok: true, change: { url: other.url } });
    expect(findSuspect(both, other.url)).toMatchObject({ ok: true, change: { url: other.url } });
  });
});

describe("changeTiming", () => {
  const start = "2026-12-05T10:00:00.000Z";

  it.each([
    ["2026-12-05T09:58:00.000Z", "2 min before the start"],
    ["2026-12-05T09:57:31.000Z", "2 min before the start"],
    ["2026-12-05T06:50:00.000Z", "3 h 10 min before the start"],
    ["2026-12-05T07:00:00.000Z", "3 h before the start"],
    ["2026-12-05T10:05:00.000Z", "5 min after the start"],
    ["2026-12-05T10:00:20.000Z", "at the start"],
    ["not a time", ""],
  ])("puts %s as %s", (at, text) => {
    expect(changeTiming(at, start)).toBe(text);
  });
});

describe("changeLanded", () => {
  it("gives the absolute time in the incident's zone, UTC without a known one", () => {
    expect(changeLanded(pr48, "America/Los_Angeles")).toBe("deployed 2026-12-05 01:58 PST");
    expect(changeLanded(health, undefined)).toBe("committed 2026-12-05 09:58 UTC");
    expect(changeLanded(release, "Not/AZone")).toBe("released 2026-12-05 09:58 UTC");
    expect(changeLanded({ kind: "pr", at: "not a time" }, "UTC")).toBe("");
  });
});

describe("orderForDisplay", () => {
  it("lists confirmed causes, then leads by score, then ruled-out and outdated changes", () => {
    const list = [
      change("PR #1", { status: "ruled_out" }),
      change("PR #2", { score: 0.4 }),
      change("PR #3", { score: 0.9, outdated: true }),
      change("PR #4", { status: "confirmed", score: 0.2 }),
      change("PR #5", { score: 0.8 }),
    ];
    expect(orderForDisplay(list).map((c) => c.ref)).toEqual(["PR #4", "PR #5", "PR #2", "PR #1", "PR #3"]);
    expect(list[0].ref).toBe("PR #1");
  });
});

describe("escapeMarkdown", () => {
  it("escapes the characters that would break a link or format text", () => {
    expect(escapeMarkdown("Fix [x](y) *now* `a_b` <c> | \\")).toBe("Fix \\[x\\]\\(y\\) \\*now\\* \\`a\\_b\\` \\<c\\> \\| \\\\");
  });
});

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
