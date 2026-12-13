import { describe, expect, it } from "vitest";
import type { MetricsCheck } from "../../shared/incident";
import {
  AFTER_FACTOR,
  ANCHOR_MINUTE,
  CLOUDFLARE_ACCOUNT_REPO,
  cloudflareScopes,
  contentFactor,
  groupCandidates,
  isRollbackChange,
  KIND_WEIGHT,
  linkWorkerDeploys,
  metricsFor,
  MIN_SCORE,
  PRE_LIMIT,
  PRE_MIN,
  proximity,
  rankChanges,
  scanAnchor,
  scopeFactor,
  scoreChange,
  TOP,
  VERSION_MISMATCH_FACTOR,
  versionFactor,
} from "./score";
import type { ChangeCandidate, RawChanges, RepoScope } from "./types";

const REPO = "acme/checkout";
const T = Date.parse("2026-12-05T10:00:00.000Z");
const WHOLE: RepoScope = { repo: REPO, shared: false };
const SHA48 = "9c4e7b2a1d3f5e6c7b8a9d0e1f2a3b4c5d6e7f80";

/** An ISO time `minutes` before T (negative: after it). */
const before = (minutes: number) => new Date(T - minutes * 60_000).toISOString();

function candidate(kind: ChangeCandidate["kind"], minutes: number, fields: Partial<ChangeCandidate> = {}): ChangeCandidate {
  return {
    repo: REPO,
    kind,
    ref: `${kind} ${minutes}`,
    title: `A ${kind}`,
    description: "",
    url: `https://github.com/${REPO}/${kind}/${minutes}`,
    at: before(minutes),
    files: null,
    ...fields,
  };
}

const raw = (changes: Partial<RawChanges>): RawChanges => ({ pulls: [], commits: [], releases: [], deployments: [], ...changes });
const score = (change: ChangeCandidate, scope: RepoScope = WHOLE) => scoreChange(change, { anchorMs: T, scope });

describe("groupCandidates", () => {
  const shipped = raw({
    pulls: [{ number: 48, title: "checkout: lower payment provider timeout to 2s", description: "", mergedAt: before(6), mergeCommitSha: SHA48 }],
    commits: [{ sha: SHA48, title: "checkout: lower payment provider timeout to 2s (#48)", description: "", at: before(6), parents: 1 }],
    deployments: [
      { sha: SHA48, environment: "production", succeededAt: before(1) },
      { sha: SHA48, environment: "production", succeededAt: before(2) },
    ],
  });

  it("collapses a PR, its merge commit and its deployment into one deploy with the PR's link", () => {
    const [change, ...rest] = groupCandidates(shipped, REPO);
    expect(rest).toEqual([]);
    expect(change).toMatchObject({
      kind: "deploy",
      ref: "PR #48",
      url: `https://github.com/${REPO}/pull/48`,
      at: before(6),
      deployedAt: before(2),
      environment: "production",
      prNumber: 48,
      sha: SHA48,
    });
  });

  it("scores the seeded change: deployed 2 min before the start", () => {
    const [change] = groupCandidates(shipped, REPO);
    expect(score({ ...change, files: ["src/checkout/payment-client.ts", "wrangler.jsonc"] })).toBe(0.98);
  });

  it("drops merge commits and squash commits of listed PRs, and keeps the rest", () => {
    const changes = groupCandidates(
      raw({
        pulls: [{ number: 47, title: "Update README", description: "", mergedAt: before(25) }],
        commits: [
          { sha: "1111111aaaa", title: "Merge branch 'main'", description: "", at: before(30), parents: 2 },
          { sha: "2222222bbbb", title: "Update README (#47)", description: "", at: before(25), parents: 1 },
          { sha: "3333333cccc", title: "Bump deps (#12)", description: "", at: before(40), parents: 1 },
          { sha: "3f9a2c1dddd", title: "Add cart item count to /health", description: "Counts items.", at: before(50), parents: 1 },
        ],
        releases: [{ tag: "v1.8.0", name: "", description: "", publishedAt: before(180) }],
      }),
      REPO,
    );
    expect(changes.map((change) => [change.kind, change.ref, change.url])).toEqual([
      ["pr", "PR #47", `https://github.com/${REPO}/pull/47`],
      ["commit", "commit 3333333", `https://github.com/${REPO}/commit/3333333cccc`],
      ["commit", "commit 3f9a2c1", `https://github.com/${REPO}/commit/3f9a2c1dddd`],
      ["release", "v1.8.0", `https://github.com/${REPO}/releases/tag/v1.8.0`],
    ]);
    expect(changes[3].title).toBe("v1.8.0");
  });

  it("gives a deployment of an unlisted commit its own change with a unique link", () => {
    const changes = groupCandidates(
      raw({
        deployments: [
          { sha: "ABC1234DEF", environment: "production", succeededAt: before(3) },
          { sha: "abc1234def", environment: "production", succeededAt: before(4) },
          { sha: "fed4321cba", environment: "prod", succeededAt: before(9) },
        ],
      }),
      REPO,
    );
    expect(changes.map((change) => [change.ref, change.title, change.url, change.deployedAt])).toEqual([
      ["deploy abc1234", "Deploy of abc1234 to production", `https://github.com/${REPO}/commit/abc1234def`, before(4)],
      ["deploy fed4321", "Deploy of fed4321 to prod", `https://github.com/${REPO}/commit/fed4321cba`, before(9)],
    ]);
  });

  it("keeps a link the raw change carries", () => {
    const [change] = groupCandidates(
      raw({ pulls: [{ number: 48, title: "t", description: "", mergedAt: before(6), url: "https://example.test/fixture#pr-48" }] }),
      REPO,
    );
    expect(change.url).toBe("https://example.test/fixture#pr-48");
  });
});

describe("scoreChange", () => {
  it.each([
    ["a commit 50 min before", candidate("commit", 50), 0.48],
    ["a docs-only PR 25 min before", candidate("pr", 25, { files: ["README.md"] }), 0.2],
    ["a release 3 h before", candidate("release", 180), 0.23],
    ["a PR 20 h before", candidate("pr", 20 * 60), 0],
    ["a commit 10 min after", candidate("commit", -10), 0.28],
    ["a commit 20 min after", candidate("commit", -20), 0],
  ])("scores %s", (_name, change, expected) => {
    expect(score(change)).toBe(expected);
  });

  it("decays steadily before the start, with a short grace after it", () => {
    for (let minutes = 0; minutes < 24 * 60; minutes += 5) {
      expect(proximity(minutes + 5)).toBeLessThan(proximity(minutes));
    }
    expect(proximity(0)).toBe(1);
    expect(proximity(90)).toBeCloseTo(0.5);
    expect(proximity(-0.5)).toBe(1);
    expect(proximity(-ANCHOR_MINUTE)).toBe(AFTER_FACTOR);
    expect(proximity(-15)).toBe(AFTER_FACTOR);
    expect(proximity(-15.5)).toBe(0);
    expect(proximity(Number.NaN)).toBe(0);
  });

  it("weighs a change by the service's path in a shared repo", () => {
    const scope: RepoScope = { repo: "acme/platform", path: "services/checkout/", shared: true };
    const inside = candidate("pr", 0, { files: ["services/checkout/src/client.ts"] });
    const outside = candidate("pr", 0, { files: ["services/payments/src/client.ts"] });
    expect(scopeFactor(inside, scope)).toBe(1);
    expect(scopeFactor(outside, scope)).toBe(0.25);
    expect(scopeFactor(candidate("pr", 0), scope)).toBe(0.6);
    expect(scopeFactor(candidate("pr", 0, { files: [] }), scope)).toBe(0.6);
    expect(scopeFactor(inside, { repo: "acme/platform", shared: true })).toBe(0.6);
    expect(scopeFactor(outside, WHOLE)).toBe(1);
    expect(scopeFactor(outside, undefined)).toBe(1);
  });

  it("treats a file list cut short as unsure, never as outside the path", () => {
    const scope: RepoScope = { repo: "acme/platform", path: "services/checkout", shared: true };
    const cut = (files: string[]) => candidate("pr", 0, { files, filesIncomplete: true });
    expect(scopeFactor(cut(["services/checkout/src/client.ts"]), scope)).toBe(1);
    expect(scopeFactor(cut(["services/payments/src/client.ts"]), scope)).toBe(0.6);
    expect(scopeFactor(candidate("pr", 0, { files: ["services/payments/src/client.ts"] }), scope)).toBe(0.25);
  });

  it("weighs down a change that only touches docs or tests", () => {
    expect(contentFactor(["docs/setup.md", "src/cart.test.ts", "tests/e2e/flow.ts", "LICENSE"])).toBe(0.3);
    expect(contentFactor(["README.md", "src/cart.ts"])).toBe(1);
    expect(contentFactor([])).toBe(1);
    expect(contentFactor(null)).toBe(1);
    expect(contentFactor(["README.md", "docs/setup.md"], false)).toBe(0.3);
    expect(contentFactor(["README.md", "docs/setup.md"], true)).toBe(1);
  });

  it("keeps a PR merged at the start whose first page of files is all docs but may have more", () => {
    const docs = Array.from({ length: 100 }, (_, i) => `docs/page-${i}.md`);
    const complete = candidate("pr", 0, { files: docs });
    const cut = candidate("pr", 0, { files: docs, filesIncomplete: true });
    expect(score(complete)).toBe(0.24);
    expect(score(cut)).toBe(0.8);
    expect(score(cut)).toBeGreaterThanOrEqual(MIN_SCORE);
    expect(rankChanges([complete, cut], { anchorMs: T, scopes: [WHOLE] }, { min: MIN_SCORE, limit: TOP }).map(({ score }) => score)).toEqual([0.8]);
  });

  it("scores a cut-short list with no path match as unsure, and a complete one as outside", () => {
    const scope: RepoScope = { repo: "acme/platform", path: "services/checkout", shared: true };
    const files = ["services/payments/a.ts"];
    expect(score(candidate("pr", 0, { files, filesIncomplete: true }), scope)).toBe(0.48);
    expect(score(candidate("pr", 0, { files }), scope)).toBe(0.2);
  });
});

describe("rankChanges", () => {
  const ctx = { anchorMs: T, scopes: [WHOLE] };

  it("keeps the top changes at the threshold, best first", () => {
    const changes = [
      candidate("commit", 50),
      candidate("pr", 25, { files: ["README.md"] }),
      candidate("release", 180),
      candidate("deploy", 2),
      candidate("commit", -20),
    ];
    const ranked = rankChanges(changes, ctx, { min: MIN_SCORE, limit: TOP });
    expect(ranked.map(({ change, score }) => [change.kind, score])).toEqual([
      ["deploy", 0.98],
      ["commit", 0.48],
    ]);
  });

  it("breaks exact ties by url, whatever the input order", () => {
    const a = candidate("pr", 10, { url: "https://github.com/acme/checkout/pull/2" });
    const b = candidate("pr", 10, { url: "https://github.com/acme/checkout/pull/1" });
    const c = candidate("pr", -10, { url: "https://github.com/acme/checkout/pull/3" });
    const d = candidate("commit", 10, { url: "https://github.com/acme/checkout/commit/x" });
    const expected = [b.url, a.url, d.url, c.url];
    for (const order of [[a, b, c, d], [d, c, b, a], [b, d, a, c], [c, a, d, b]]) {
      expect(rankChanges(order, ctx, { min: 0, limit: 10 }).map(({ change }) => change.url)).toEqual(expected);
    }
  });

  it("ranks a deploy that landed in the onset minute above an older commit", () => {
    // The onset is the start of the first failing minute, so the bad deploy is up to a minute
    // after the anchor. It must still beat an unrelated commit from 90 minutes earlier.
    const bad = candidate("deploy", -20 / 60, { url: "https://github.com/acme/checkout/commit/bad", deployedAt: before(-20 / 60) });
    const older = candidate("commit", 90, { url: "https://github.com/acme/checkout/commit/older" });
    expect(score(bad)).toBe(1);
    expect(score(bad)).toBeGreaterThan(score(older));
    expect(rankChanges([older, bad], ctx, { min: 0, limit: 2 }).map(({ change }) => change.url)).toEqual([bad.url, older.url]);
  });

  it("prefers the nearer change on an equal score", () => {
    // Commits 1 and 2 min before the start both round to 0.69.
    const near = candidate("commit", 1, { url: "https://github.com/acme/checkout/commit/z" });
    const far = candidate("commit", 2, { url: "https://github.com/acme/checkout/commit/a" });
    expect(score(near)).toBe(score(far));
    expect(rankChanges([far, near], ctx, { min: 0, limit: 2 }).map(({ change }) => change.url)).toEqual([near.url, far.url]);
  });
});

describe("scanAnchor", () => {
  const metrics = (onset?: string): MetricsCheck => ({ status: "done", at: before(-1), detail: "", checks: 1, ...(onset ? { onset } : {}) });

  it("is the incident's start", () => {
    expect(scanAnchor({ startedAt: "2026-12-05T10:00:00.000Z" })).toBe(T);
    expect(scanAnchor({ startedAt: "2026-12-05T10:00:00.000Z", metrics: metrics() })).toBe(T);
  });

  it("prefers the metric onset once it is known, so a moved start no longer moves the window", () => {
    expect(scanAnchor({ startedAt: before(-5), metrics: metrics(before(4)) })).toBe(T - 4 * 60_000);
    expect(scanAnchor({ startedAt: before(30), metrics: metrics(before(4)) })).toBe(T - 4 * 60_000);
    expect(scanAnchor({ startedAt: before(0), metrics: metrics("not a time") })).toBe(T);
  });
});

describe("metricsFor", () => {
  const check: MetricsCheck = { status: "done", at: before(-1), detail: "", checks: 1, worker: "acme-checkout" };

  it("gives the metrics only for the Worker they describe, or when they name none", () => {
    expect(metricsFor({ metrics: check }, "acme-checkout")).toBe(check);
    expect(metricsFor({ metrics: check }, "acme-cart")).toBeUndefined();
    expect(metricsFor({ metrics: check }, undefined)).toBeUndefined();
    expect(metricsFor({}, "acme-checkout")).toBeUndefined();
    const { worker: _worker, ...unnamed } = check;
    expect(metricsFor({ metrics: unnamed }, "acme-cart")).toBe(unnamed);
  });
});

// ---- Cloudflare (#19) ----

const WORKER = "acme-checkout";
const V42 = "7f3a9c1e-5b2d-4c8a-9e1f-0a2b3c4d5e42";
const V41 = "1b2c3d4e-5f60-4718-8293-a4b5c6d7e841";

/** A Cloudflare deployment of `version`, as src/worker/changes/cloudflare.ts builds it. */
function workerDeploy(minutes: number, version: string, number: number, fields: Partial<ChangeCandidate> = {}): ChangeCandidate {
  return candidate("deploy", minutes, {
    repo: WORKER,
    ref: `deploy ${version.slice(0, 7)}`,
    title: `Deployed version ${number} of ${WORKER}`,
    url: `https://dash.cloudflare.com/0123/workers/services/view/${WORKER}/production/deployments#dep-${number}-${minutes}`,
    deployedAt: before(minutes),
    origin: "cloudflare",
    workerVersion: version,
    versionNumber: number,
    ...fields,
  });
}

/** An audit-log change, on the Worker or (repo "Cloudflare account") on the account. */
function configChange(minutes: number, repo: string, title: string): ChangeCandidate {
  return candidate("config", minutes, { repo, ref: `config ${minutes}`, title, url: `https://dash.cloudflare.com/?to=/:account/audit-log#${minutes}`, origin: "cloudflare" });
}

describe("versionFactor", () => {
  const bad = [
    { id: V42, number: 42, requests: 300, failed: 55 },
    { id: V41, number: 41, requests: 300, failed: 1 },
  ];

  it("is 1 when there is nothing to tell versions apart", () => {
    expect(versionFactor({}, bad)).toBe(1);
    expect(versionFactor({ workerVersion: V42 })).toBe(1);
    expect(versionFactor({ workerVersion: V42 }, [])).toBe(1);
    expect(versionFactor({ workerVersion: "0000000-not-in-the-data" }, bad)).toBe(1);
    expect(versionFactor({ workerVersion: V41 }, [{ id: V41, requests: 100, failed: 0 }, { id: V42, requests: 100, failed: 0 }])).toBe(1);
  });

  it("is 1 for the version carrying half the failures or more, its id in any case", () => {
    expect(versionFactor({ workerVersion: V42 }, bad)).toBe(1);
    expect(versionFactor({ workerVersion: V42.toUpperCase() }, bad)).toBe(1);
    expect(versionFactor({ workerVersion: V42 }, [{ id: V42, requests: 100, failed: 5 }, { id: V41, requests: 100, failed: 5 }])).toBe(1);
  });

  it("is 1 for a version failing at twice the others' rate, though it carries fewer failures", () => {
    const canary = [
      { id: V42, requests: 10, failed: 2 },
      { id: V41, requests: 1000, failed: 50 },
    ];
    expect(versionFactor({ workerVersion: V42 }, canary)).toBe(1);
  });

  it("halves a change whose version isn't the failing one", () => {
    expect(versionFactor({ workerVersion: V41 }, bad)).toBe(VERSION_MISMATCH_FACTOR);
    expect(VERSION_MISMATCH_FACTOR).toBe(0.5);
    expect(versionFactor({ workerVersion: V41 }, [{ id: V41, requests: 0, failed: 0 }, { id: V42, requests: 300, failed: 55 }])).toBe(0.5);
  });

  it("weighs the score: a deploy 2 min before the start of a version that isn't failing", () => {
    const deploy = workerDeploy(2, V41, 41);
    const scopes = cloudflareScopes(WORKER);
    expect(scoreChange(deploy, { anchorMs: T, scope: scopes[0] })).toBe(0.98);
    expect(scoreChange(deploy, { anchorMs: T, scope: scopes[0], versions: bad })).toBe(0.49);
    expect(scoreChange(workerDeploy(2, V42, 42), { anchorMs: T, scope: scopes[0], versions: bad })).toBe(0.98);
    expect(rankChanges([deploy], { anchorMs: T, scopes, versions: bad }, { min: 0, limit: 1 })[0]!.score).toBe(0.49);
  });
});

describe("Cloudflare configuration changes", () => {
  const scopes = cloudflareScopes(WORKER);

  it("weigh like a release, the Worker's own in scope and the account's unsure", () => {
    expect(KIND_WEIGHT.config).toBe(0.9);
    expect(scopes).toEqual([
      { repo: WORKER, shared: false },
      { repo: CLOUDFLARE_ACCOUNT_REPO, shared: true },
    ]);
    const ranked = rankChanges(
      [configChange(0, CLOUDFLARE_ACCOUNT_REPO, "Updated WAF rule"), configChange(0, WORKER, "Updated a Worker setting")],
      { anchorMs: T, scopes },
      { min: 0, limit: 5 },
    );
    expect(ranked.map(({ change, score }) => [change.repo, score])).toEqual([
      [WORKER, 0.9],
      [CLOUDFLARE_ACCOUNT_REPO, 0.54],
    ]);
  });

  it("drop the simulated decoys before files are read: a DNS update 4 h before and a secret 5 h before", () => {
    const dns = configChange(240, CLOUDFLARE_ACCOUNT_REPO, "Updated DNS record");
    const secret = configChange(300, WORKER, "Updated secret");
    expect(scoreChange(dns, { anchorMs: T, scope: scopes[1] })).toBe(0.09);
    expect(scoreChange(secret, { anchorMs: T, scope: scopes[0] })).toBe(0.09);
    expect(rankChanges([dns, secret], { anchorMs: T, scopes }, { min: PRE_MIN, limit: PRE_LIMIT })).toEqual([]);
  });
});

describe("linkWorkerDeploys", () => {
  const [pr48] = groupCandidates(
    raw({ pulls: [{ number: 48, title: "checkout: lower payment provider timeout to 2s", description: "", mergedAt: before(6), mergeCommitSha: SHA48 }] }),
    REPO,
  );

  it("folds a deployment tagged with a PR's SHA into the PR, keeping its url", () => {
    const deploy = workerDeploy(2, V42, 42, { sha: "9c4e7b2" });
    const github = [pr48!];
    const linked = linkWorkerDeploys(github, [deploy]);
    expect(linked).toHaveLength(1);
    expect(linked[0]).toMatchObject({
      kind: "deploy",
      ref: "PR #48",
      url: `https://github.com/${REPO}/pull/48`,
      at: before(6),
      deployedAt: before(2),
      workerVersion: V42,
      versionNumber: 42,
    });
    expect(linked[0]!.origin).toBeUndefined();
    // The inputs are left as they were.
    expect(github[0]).toMatchObject({ kind: "pr" });
    expect(github[0]!.workerVersion).toBeUndefined();
    expect(scoreChange({ ...linked[0]!, files: ["src/checkout/payment-client.ts"] }, { anchorMs: T, scope: WHOLE })).toBe(0.98);
  });

  it("keeps the earlier of GitHub's and Cloudflare's deploy times, and the earliest deployment's version", () => {
    const deployed = { ...pr48!, kind: "deploy" as const, deployedAt: before(3), environment: "production" };
    const [linked] = linkWorkerDeploys([deployed], [workerDeploy(2, V42, 42, { sha: SHA48 })]);
    expect(linked).toMatchObject({ deployedAt: before(3), workerVersion: V42 });

    const gradual = linkWorkerDeploys(
      [pr48!],
      [workerDeploy(2, V42, 43, { sha: SHA48, workerVersion: "ffffffff-later" }), workerDeploy(5, V42, 42, { sha: "9c4e7b2" })],
    );
    expect(gradual).toHaveLength(1);
    expect(gradual[0]).toMatchObject({ deployedAt: before(5), workerVersion: V42, versionNumber: 42 });
  });

  it("prefers the PR when a commit carries the same SHA", () => {
    const commit = candidate("commit", 6, { sha: SHA48, ref: "commit 9c4e7b2" });
    const linked = linkWorkerDeploys([commit, pr48!], [workerDeploy(2, V42, 42, { sha: "9c4e7b2" })]);
    expect(linked.map((change) => [change.ref, change.kind, change.workerVersion])).toEqual([
      ["commit 9c4e7b2", "commit", undefined],
      ["PR #48", "deploy", V42],
    ]);
  });

  it("leaves a deployment with no matching SHA, a rollback and a configuration change on their own", () => {
    const untagged = workerDeploy(2, V42, 42);
    const other = workerDeploy(3, V42, 42, { sha: "abcdef1" });
    const rollback = workerDeploy(1, V41, 41, { sha: SHA48, title: `Rolled back ${WORKER} to version 41` });
    const config = configChange(10, WORKER, "Updated secret");
    const linked = linkWorkerDeploys([pr48!], [untagged, other, rollback, config]);
    expect(linked).toEqual([pr48, untagged, other, rollback, config]);
    expect(isRollbackChange(rollback)).toBe(true);
    expect(isRollbackChange(untagged)).toBe(false);
  });

  it("carries the rollback target from the earliest deployment (#63)", () => {
    const pr = candidate("pr", 10, { ref: "PR #48", sha: SHA48, prNumber: 48 });
    const early = workerDeploy(5, V42, 42, { sha: "9c4e7b2", rollbackTo: { worker: WORKER, versionId: V41 } });
    expect(linkWorkerDeploys([pr], [workerDeploy(2, V42, 42, { sha: "9c4e7b2" }), early])[0]?.rollbackTo).toEqual({ worker: WORKER, versionId: V41 });
    expect(linkWorkerDeploys([pr], [early, workerDeploy(6, V42, 42, { sha: "9c4e7b2" })])[0]).not.toHaveProperty("rollbackTo");
  });
});
