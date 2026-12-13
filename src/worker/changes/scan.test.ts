import { beforeEach, describe, expect, it, vi } from "vitest";
import { blankIncident, type Incident, type MetricsCheck, type SuspectedChange } from "../../shared/incident";
import { decideSuspect, mergeSuspects } from "../../shared/suspects";
import {
  CloudflareError,
  type CloudflareClient,
  type DashboardLinks,
  type LiveCloudflareTarget,
  type SimulatedCloudflareTarget,
} from "../signals/types";
import type { ScanPlan } from "./config";
import { simulatedGitHub } from "./fixture";
import { SCAN_DEADLINE_MS } from "./github";
import { CLOUDFLARE_MAX_CALLS, defaultCloudflare, defaultSource, findChanges, scanWhere, type ScanDeps } from "./scan";
import { GitHubError, type ChangeCandidate, type ChangeSource } from "./types";

// defaultCloudflare's builders, seen through these mocks; the rest of each module stays real.
const built = vi.hoisted(() => ({
  cloudflareChanges: vi.fn(),
  cloudflareClient: vi.fn(),
  dashboardLinks: vi.fn(),
  simulatedCloudflare: vi.fn(),
  simulatedFaultAt: vi.fn(),
}));
vi.mock("./cloudflare", async (importOriginal) => ({ ...(await importOriginal<object>()), cloudflareChanges: built.cloudflareChanges }));
vi.mock("../signals/cloudflare-api", async (importOriginal) => ({ ...(await importOriginal<object>()), cloudflareClient: built.cloudflareClient }));
vi.mock("../signals/links", async (importOriginal) => ({ ...(await importOriginal<object>()), dashboardLinks: built.dashboardLinks }));
vi.mock("../signals/simulated", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  simulatedCloudflare: built.simulatedCloudflare,
  simulatedFaultAt: built.simulatedFaultAt,
}));

const T = Date.parse("2026-12-05T10:00:00.000Z");
const NOW = T + 30 * 60_000;
const env = {} as Env;
const incident = { ...blankIncident("incident-7", new Date(T)), service: "checkout" };
const SIMULATED: ScanPlan = {
  source: "simulated",
  service: "checkout",
  scopes: [{ repo: "acme/checkout", shared: false }],
  windowHours: 24,
  simulated: true,
};
const REAL: ScanPlan = {
  source: "github",
  token: "github_pat_TEST",
  service: "checkout",
  scopes: [
    { repo: "acme/checkout", shared: false },
    { repo: "acme/platform", shared: false },
  ],
  windowHours: 24,
  simulated: false,
};

/** Reasons "reason for <ref>", recording each call's refs. */
function stubReasons() {
  const calls: string[][] = [];
  const writeReasons: ScanDeps["writeReasons"] = async (_env, _incident, changes) => {
    calls.push(changes.map((change) => change.ref));
    return changes.map((change) => `reason for ${change.ref}`);
  };
  return { calls, writeReasons };
}

/** The recorded history with its files hidden, as if they couldn't be read. */
function withoutFiles(): ChangeSource {
  const fixture = simulatedGitHub(T);
  return { ...fixture, files: async () => null };
}

function stubSource(list: ChangeSource["list"]): ChangeSource {
  return { kind: "github", label: "GitHub", list, files: async () => null };
}

const change = (fields: Partial<ChangeCandidate>): ChangeCandidate => ({
  repo: "acme/checkout",
  kind: "commit",
  ref: "commit 1234567",
  title: "A change",
  description: "",
  url: "https://github.com/acme/checkout/commit/1234567",
  at: new Date(T - 10 * 60_000).toISOString(),
  sha: "1234567",
  files: null,
  ...fields,
});

describe("findChanges", () => {
  it("finds the seeded deploy and then the health commit in the recorded history", async () => {
    const { calls, writeReasons } = stubReasons();
    const result = await findChanges(env, incident, SIMULATED, { now: NOW, writeReasons });

    expect(result.found).toEqual([
      {
        source: "github",
        where: "acme/checkout",
        kind: "deploy",
        ref: "PR #48",
        title: "checkout: lower payment provider timeout to 2s",
        url: "https://github.com/tacomaboy/cf_ai_incident_guide/blob/main/src/worker/changes/fixture.ts#pr-48",
        at: new Date(T - 2 * 60_000).toISOString(),
        score: 0.98,
        reason: "reason for PR #48",
        status: "suspected",
        simulated: true,
        confidence: "medium",
        evidence: "deployed 2 min before the start; no version data",
        suggestedFix: "Revert PR #48",
      },
      {
        source: "github",
        where: "acme/checkout",
        kind: "commit",
        ref: "commit 3f9a2c1",
        title: "Add cart item count to /health",
        url: "https://github.com/tacomaboy/cf_ai_incident_guide/blob/main/src/worker/changes/fixture.ts#commit-3f9a2c1",
        at: new Date(T - 50 * 60_000).toISOString(),
        score: 0.48,
        reason: "reason for commit 3f9a2c1",
        status: "suspected",
        simulated: true,
        confidence: "low",
        evidence: "committed 50 min before the start",
        suggestedFix: "Revert commit 3f9a2c1",
      },
    ]);
    expect(calls).toEqual([["PR #48", "commit 3f9a2c1"]]);
    // The commit 20 minutes after the start is past the window's end, so it isn't checked.
    expect(result).toMatchObject({
      complete: true,
      checked: 5,
      detail: "2 changes worth a look in acme/checkout (simulated); top PR #48",
    });
  });

  it("asks for reasons only for changes the record doesn't list yet", async () => {
    const first = await findChanges(env, incident, SIMULATED, { now: NOW, writeReasons: stubReasons().writeReasons });
    const [deploy, health] = first.found;

    const some = stubReasons();
    const again = await findChanges(env, incident, SIMULATED, { now: NOW, known: new Set([deploy!.url]), writeReasons: some.writeReasons });
    expect(some.calls).toEqual([["commit 3f9a2c1"]]);
    expect(again.found.map((found) => found.reason)).toEqual(["", "reason for commit 3f9a2c1"]);

    const none = stubReasons();
    const known = new Set([deploy!.url, health!.url]);
    const repeat = await findChanges(env, incident, SIMULATED, { now: NOW, known, writeReasons: none.writeReasons });
    expect(none.calls).toEqual([]);
    expect(repeat.found.map((found) => found.reason)).toEqual(["", ""]);
  });

  it("reads files to drop a docs-only PR that timing alone would keep", async () => {
    const withFiles = await findChanges(env, incident, SIMULATED, { now: NOW, writeReasons: stubReasons().writeReasons });
    expect(withFiles.found.map((found) => found.ref)).not.toContain("PR #47");

    const blind = await findChanges(env, incident, SIMULATED, {
      now: NOW,
      writeReasons: stubReasons().writeReasons,
      sourceFor: withoutFiles,
    });
    expect(blind.found.map((found) => `${found.ref} ${found.score}`)).toEqual(["PR #48 0.98", "PR #47 0.66", "commit 3f9a2c1 0.48"]);
  });

  it("keeps a change whose first page of docs files was full, and drops one whose docs list was complete", async () => {
    const pr = change({ kind: "pr", ref: "PR #7", url: "https://github.com/acme/checkout/pull/7", prNumber: 7, at: new Date(T).toISOString() });
    const run = (complete: boolean) =>
      findChanges(env, incident, REAL, {
        now: NOW,
        writeReasons: stubReasons().writeReasons,
        sourceFor: () => ({
          kind: "github",
          label: "GitHub",
          list: async (repo) => ({ candidates: repo === "acme/checkout" ? [pr] : [], partial: false }),
          files: async () => ({ names: ["docs/a.md", "docs/b.md"], complete }),
        }),
      });
    expect((await run(false)).found.map((found) => found.ref)).toEqual(["PR #7"]);
    expect((await run(true)).found).toEqual([]);
  });

  it("lists every mapped repository over the window before the start, up to the grace after it", async () => {
    const list = vi.fn<ChangeSource["list"]>(async (repo) => ({
      candidates: repo === "acme/platform" ? [change({ repo, url: "https://github.com/acme/platform/commit/1234567" })] : [],
      partial: false,
    }));
    const result = await findChanges(env, incident, REAL, { now: NOW, sourceFor: () => stubSource(list), writeReasons: stubReasons().writeReasons });
    // Later changes score nothing, so a rollback or a fix since can't crowd out the deploy before.
    expect(list.mock.calls).toEqual([
      ["acme/checkout", T - 24 * 3_600_000, T + 15 * 60_000],
      ["acme/platform", T - 24 * 3_600_000, T + 15 * 60_000],
    ]);
    // Within the grace, the window ends now.
    const early = vi.fn<ChangeSource["list"]>(async () => ({ candidates: [], partial: false }));
    await findChanges(env, incident, REAL, { now: T + 5 * 60_000, sourceFor: () => stubSource(early) });
    expect(early.mock.calls[0]).toEqual(["acme/checkout", T - 24 * 3_600_000, T + 5 * 60_000]);
    expect(result.found.map((found) => [found.where, found.simulated])).toEqual([["acme/platform", undefined]]);
    expect(result.detail).toBe("1 change worth a look in acme/checkout and acme/platform: commit 1234567");
  });

  it("says when nothing is worth a look", async () => {
    const list = async () => ({ candidates: [change({ at: new Date(T - 23 * 3_600_000).toISOString() })], partial: false });
    const result = await findChanges(env, incident, SIMULATED, { now: NOW, sourceFor: () => stubSource(list) });
    expect(result).toEqual({
      found: [], complete: true, checked: 1, where: "acme/checkout (simulated)", detail: "Nothing worth a look in the 24 h before the start (1 checked)",
    });
  });

  it("marks a scan cut short by GitHub's limits as partial", async () => {
    const partialList = async () => ({ candidates: [change({})], partial: true });
    const partial = await findChanges(env, incident, SIMULATED, {
      now: NOW,
      sourceFor: () => stubSource(partialList),
      writeReasons: stubReasons().writeReasons,
    });
    expect(partial.complete).toBe(false);
    expect(partial.detail).toBe("1 change worth a look in acme/checkout (simulated): commit 1234567 (partial: GitHub limit reached)");

    const oneRepoOutOfCalls = async (repo: string) => {
      if (repo === "acme/platform") throw new GitHubError("budget", "The scan reached its limit of 20 GitHub requests.");
      return { candidates: [], partial: false };
    };
    const cut = await findChanges(env, incident, REAL, { now: NOW, sourceFor: () => stubSource(oneRepoOutOfCalls) });
    expect(cut).toMatchObject({ found: [], complete: false, detail: "Nothing worth a look in the 24 h before the start (0 checked) (partial: GitHub limit reached)" });
  });

  it("leaves other GitHub failures to the caller", async () => {
    const unreadable = async (repo: string) => {
      if (repo === "acme/platform") throw new GitHubError("not_found", "acme/platform isn't readable with this token.");
      return { candidates: [change({})], partial: false };
    };
    await expect(findChanges(env, incident, REAL, { now: NOW, sourceFor: () => stubSource(unreadable) })).rejects.toMatchObject({
      kind: "not_found",
    });

    const timedOut = async () => {
      throw new GitHubError("timeout", "GitHub didn't answer in time.");
    };
    await expect(findChanges(env, incident, REAL, { now: NOW, sourceFor: () => stubSource(timedOut) })).rejects.toMatchObject({
      kind: "timeout",
    });
  });
});

describe("defaultSource", () => {
  it("reads real GitHub with a token, and the recorded history otherwise", () => {
    expect(defaultSource(REAL, T, NOW).kind).toBe("github");
    expect(defaultSource(SIMULATED, T, NOW).kind).toBe("simulated");
  });
});

// ---- Cloudflare (#19) ----

const WORKER = "acme-checkout";
const V42 = "7f3a9c1e-5b2d-4c8a-9e1f-0a2b3c4d5e42";
const V41 = "1b2c3d4e-5f60-4718-8293-a4b5c6d7e841";
const SIMULATED_WORKER: SimulatedCloudflareTarget = { source: "simulated", service: "checkout", worker: WORKER };
const WITH_CLOUDFLARE: ScanPlan = { ...SIMULATED, cloudflare: SIMULATED_WORKER };
const CLOUDFLARE_ONLY: ScanPlan = {
  source: "none",
  service: "checkout",
  scopes: [],
  windowHours: 24,
  simulated: true,
  cloudflare: SIMULATED_WORKER,
  githubSkip: "GitHub isn't connected",
};

/** The metrics after the first check: the onset at T, version 42 carrying the failures. */
const METRICS: MetricsCheck = {
  status: "done",
  at: new Date(T + 6 * 60_000).toISOString(),
  detail: "",
  worker: WORKER,
  simulated: true,
  phase: "elevated",
  onset: new Date(T).toISOString(),
  versions: [
    { id: V42, number: 42, requests: 270, failed: 50 },
    { id: V41, number: 41, requests: 900, failed: 1 },
  ],
  checks: 1,
};
/** Reported 4 minutes after the onset the metrics found. */
const measured: Incident = { ...incident, startedAt: new Date(T + 4 * 60_000).toISOString(), metrics: METRICS };

/**
 * The simulated Worker's changes as src/worker/changes/cloudflare.ts reads them from the recorded
 * stand-in (plan 1.9), placed around the fault at `faultMs`: version 42 two minutes before it,
 * tagged with PR #48's SHA; version 41 at −26 h; a DNS update on the account at −4 h and a secret
 * on the Worker at −5 h (the decoys). Left without `origin` and `simulated`: the scan sets them.
 */
function workerChanges(faultMs: number): ChangeCandidate[] {
  const at = (minutes: number) => new Date(faultMs + minutes * 60_000).toISOString();
  const deployments = "https://github.com/tacomaboy/cf_ai_incident_guide/blob/main/src/worker/signals/fixtures/checkout-5xx.json";
  const deploy = (minutes: number, version: string, number: number, title: string, sha?: string): ChangeCandidate => ({
    repo: WORKER,
    kind: "deploy",
    ref: `deploy ${version.slice(0, 7)}`,
    title,
    description: "",
    url: `${deployments}#deployment-${number}`,
    at: at(minutes),
    deployedAt: at(minutes),
    files: null,
    workerVersion: version,
    versionNumber: number,
    ...(sha ? { sha } : {}),
  });
  const config = (minutes: number, repo: string, id: string, title: string): ChangeCandidate => ({
    repo,
    kind: "config",
    ref: `config ${id}`,
    title,
    description: "",
    url: `${deployments}#audit-${id}`,
    at: at(minutes),
    files: null,
  });
  return [
    deploy(-26 * 60, V41, 41, `Deployed version 41 of ${WORKER}`),
    deploy(-2, V42, 42, `Deployed version 42 of ${WORKER}: checkout: lower payment provider timeout to 2s (#48)`, "9c4e7b2"),
    config(-240, "Cloudflare account", "a1b2c3d", "Updated DNS record api.acme.test"),
    config(-300, WORKER, "e4f5a6b", "Updated secret PAYMENT_KEY"),
  ];
}

function cloudflareSource(list: ChangeSource["list"]): ChangeSource {
  return { kind: "cloudflare", label: "Cloudflare (simulated)", list, files: async () => null };
}

/**
 * The stand-in's changes between `since` and `until`, as a source. As cloudflare.ts reads the last
 * deployment before the window (#63), the window's first deployment can be rolled back to the
 * version that one put live (version 41, at −26 h).
 */
function simulatedWorker(faultMs: number) {
  const list = vi.fn<ChangeSource["list"]>(async (worker, since, until) => {
    if (worker !== WORKER) return { candidates: [], partial: false };
    const changes = workerChanges(faultMs);
    const at = (change: ChangeCandidate) => Date.parse(change.deployedAt ?? change.at);
    const deploys = changes.filter((change) => change.kind === "deploy").sort((a, b) => at(a) - at(b));
    const before = deploys.filter((change) => at(change) < since).at(-1);
    const first = deploys.find((change) => at(change) >= since && at(change) <= until);
    if (first && before?.workerVersion && before.workerVersion !== first.workerVersion) {
      first.rollbackTo = { worker, versionId: before.workerVersion, ...(before.sha ? { sha: before.sha } : {}) };
    }
    return { candidates: changes.filter((change) => at(change) >= since && at(change) <= until), partial: false };
  });
  return { list, source: cloudflareSource(list) };
}

describe("findChanges with Cloudflare", () => {
  it("carries a decision on the Cloudflare deployment over to PR #48 once GitHub is read again, and back", async () => {
    const { source } = simulatedWorker(T);
    const down = stubSource(async () => { throw new GitHubError("timeout", "GitHub didn't answer in time."); });
    const scan = (github: ChangeSource | null, known: Set<string>) => findChanges(env, measured, WITH_CLOUDFLARE, {
      now: NOW, cloudflareFor: () => source, known, writeReasons: stubReasons().writeReasons,
      ...(github ? { sourceFor: () => github } : {}),
    });
    const known = (list: SuspectedChange[]) => new Set(list.flatMap((change) => [change.url, ...(change.aliases ?? [])]));

    // GitHub is down: the deployment stands on its own, and a person confirms it.
    const first = await scan(down, new Set());
    const deployment = first.found.find((change) => change.ref === "deploy 7f3a9c1")!;
    expect(deployment).toMatchObject({ source: "cloudflare", score: 0.98 });
    const listed = mergeSuspects([], first.found, { complete: first.complete }).list;
    const decided = decideSuspect({ ...measured, suspectedChanges: listed }, deployment.url, "confirm", "Sam", new Date(NOW).toISOString());
    expect(decided.ok).toBe(true);
    const record = decided.ok ? decided.incident.suspectedChanges : [];

    // GitHub is back: the deployment is folded into PR #48, which carries its url along.
    const second = await scan(null, known(record));
    const pr = second.found.find((change) => change.ref === "PR #48")!;
    expect(pr.aliases).toEqual([deployment.url]);
    const merged = mergeSuspects(record, second.found, { complete: second.complete });
    expect(merged.added.map((change) => change.ref)).not.toContain("PR #48");
    expect(merged.list.find((change) => change.ref === "PR #48")).toMatchObject({ status: "confirmed", decidedBy: "Sam", url: pr.url });
    expect(merged.list.filter((change) => change.status === "confirmed")).toHaveLength(1);

    // GitHub is down again: the deployment found on its own is the confirmed PR, not news.
    const third = await scan(down, known(merged.list));
    const again = mergeSuspects(merged.list, third.found, { complete: third.complete });
    expect(again.added.map((change) => change.url)).not.toContain(deployment.url);
  });

  it("reads the files of a path-scoped PR however many Cloudflare changes outrank it before they're read", async () => {
    // A PR in a shared repository scores low until its files show it touched the service's folder;
    // a Cloudflare change has no files, so its first score is its last.
    const pr = change({
      repo: "acme/mono", kind: "pr", ref: "PR #9", prNumber: 9, sha: "abcdef0",
      url: "https://github.com/acme/mono/pull/9", at: new Date(T).toISOString(),
    });
    const files = vi.fn(async () => ({ names: ["services/checkout/src/pay.ts"], complete: true }));
    const github: ChangeSource = { kind: "github", label: "GitHub", list: async () => ({ candidates: [pr], partial: false }), files };
    const configs = Array.from({ length: 5 }, (_, i): ChangeCandidate => ({
      repo: WORKER, kind: "config", ref: `config c${i}`, title: `Updated route ${i}`, description: "",
      url: `https://dash.cloudflare.com/audit#c${i}`, at: new Date(T - 44 * 60_000).toISOString(), files: null,
    }));
    const mono: ScanPlan = { ...SIMULATED, scopes: [{ repo: "acme/mono", shared: true, path: "services/checkout" }] };
    const deps = { now: NOW, sourceFor: () => github, writeReasons: stubReasons().writeReasons };

    const alone = await findChanges(env, incident, mono, deps);
    expect(alone.found.map(({ ref, score }) => [ref, score])).toEqual([["PR #9", 0.8]]);

    const crowded = await findChanges(env, incident, { ...mono, cloudflare: SIMULATED_WORKER }, {
      ...deps,
      cloudflareFor: () => cloudflareSource(async () => ({ candidates: configs, partial: false })),
    });
    expect(files).toHaveBeenCalledTimes(2);
    expect(crowded.found.map(({ ref, score }) => [ref, score])).toEqual([["PR #9", 0.8], ["config c0", 0.64], ["config c1", 0.64]]);
  });


  it("folds the Cloudflare deployment into PR #48 and ranks the same two changes, anchored at the onset", async () => {
    const { list, source } = simulatedWorker(T);
    const { calls, writeReasons } = stubReasons();
    const seen: ChangeCandidate[][] = [];
    const result = await findChanges(env, measured, WITH_CLOUDFLARE, {
      now: NOW,
      cloudflareFor: () => source,
      writeReasons: async (env, incident, changes) => {
        seen.push([...changes]);
        return writeReasons(env, incident, changes);
      },
    });

    expect(result.found.map(({ source, where, kind, ref, at, score, simulated }) => ({ source, where, kind, ref, at, score, simulated }))).toEqual([
      { source: "github", where: "acme/checkout", kind: "deploy", ref: "PR #48", at: new Date(T - 2 * 60_000).toISOString(), score: 0.98, simulated: true },
      { source: "github", where: "acme/checkout", kind: "commit", ref: "commit 3f9a2c1", at: new Date(T - 50 * 60_000).toISOString(), score: 0.48, simulated: true },
    ]);
    expect(result.found[0]!.url).toBe("https://github.com/tacomaboy/cf_ai_incident_guide/blob/main/src/worker/changes/fixture.ts#pr-48");
    // PR #48 carries the Worker version, and there is no separate "deploy 7f3a9c1".
    expect(seen[0]![0]).toMatchObject({ ref: "PR #48", workerVersion: V42, versionNumber: 42 });
    // And the version live before that deployment, read from before the window (#63).
    expect(seen[0]![0]!.rollbackTo).toEqual({ worker: WORKER, versionId: V41 });
    expect(calls).toEqual([["PR #48", "commit 3f9a2c1"]]);
    // The window is the 24 h before the onset (not the reported start), up to the grace after it.
    expect(list.mock.calls).toEqual([[WORKER, T - 24 * 3_600_000, T + 15 * 60_000]]);
    expect(result).toMatchObject({
      complete: true,
      // GitHub's 5, and Cloudflare's two decoys; version 41 is outside the window and 42 folded in.
      checked: 7,
      detail: "2 changes worth a look in acme/checkout (simulated) and acme-checkout (simulated Cloudflare); top PR #48",
      // Both sources, though each change found is GitHub's: PR #48 carries the Worker's deploy.
      where: "acme/checkout (simulated) and acme-checkout (simulated Cloudflare)",
    });
  });

  it("ranks the Cloudflare deployment first on its own", async () => {
    const { source } = simulatedWorker(T);
    const github = vi.fn<ScanDeps["sourceFor"]>();
    const result = await findChanges(env, measured, CLOUDFLARE_ONLY, {
      now: NOW,
      sourceFor: github,
      cloudflareFor: () => source,
      writeReasons: stubReasons().writeReasons,
    });
    expect(github).not.toHaveBeenCalled();
    expect(result.found).toEqual([
      {
        source: "cloudflare",
        where: WORKER,
        kind: "deploy",
        ref: "deploy 7f3a9c1",
        title: "Deployed version 42 of acme-checkout: checkout: lower payment provider timeout to 2s (#48)",
        url: "https://github.com/tacomaboy/cf_ai_incident_guide/blob/main/src/worker/signals/fixtures/checkout-5xx.json#deployment-42",
        at: new Date(T - 2 * 60_000).toISOString(),
        score: 0.98,
        reason: "reason for deploy 7f3a9c1",
        status: "suspected",
        simulated: true,
        confidence: "high",
        evidence: "deployed 2 min before the onset; its version 7f3a9c1 carries 98% of failures",
        suggestedFix: "Roll back acme-checkout to version 1b2c3d4, the one live before this deploy",
      },
    ]);
    expect(result).toMatchObject({ complete: true, checked: 3, detail: "1 change worth a look in acme-checkout (simulated Cloudflare): deploy 7f3a9c1" });
  });

  it("links and reverts an unfolded deployment's commit only in the one mapped repository, and still suggests the rollback (#63)", async () => {
    const live: LiveCloudflareTarget = { source: "cloudflare", accountId: "0".repeat(32), token: "t", service: "checkout", worker: WORKER };
    const run = async (linkRepos: string[]) =>
      (
        await findChanges(
          env,
          measured,
          { ...CLOUDFLARE_ONLY, simulated: false, cloudflare: live, linkRepos },
          { now: NOW, cloudflareFor: () => simulatedWorker(T).source, writeReasons: stubReasons().writeReasons },
        )
      ).found[0];
    const rollback = "Roll back acme-checkout to version 1b2c3d4, the one live before this deploy";
    expect(await run(["acme/checkout"])).toMatchObject({
      ref: "deploy 7f3a9c1",
      commitUrl: "https://github.com/acme/checkout/commit/9c4e7b2",
      suggestedFix: `${rollback}; then revert commit 9c4e7b2`,
    });
    const unsure = await run(["acme/checkout", "acme/platform"]);
    expect(unsure).not.toHaveProperty("commitUrl");
    expect(unsure).toMatchObject({ suggestedFix: rollback });
  });

  it("weighs a deployment by the metrics' version split, when the split is this Worker's", async () => {
    const { source } = simulatedWorker(T);
    const run = (metrics: MetricsCheck) =>
      findChanges(env, { ...measured, metrics }, CLOUDFLARE_ONLY, { now: NOW, cloudflareFor: () => source, writeReasons: stubReasons().writeReasons });
    const versions = [
      { id: V41, number: 41, requests: 900, failed: 50 },
      { id: V42, number: 42, requests: 270, failed: 1 },
    ];
    expect((await run({ ...METRICS, versions })).found.map(({ ref, score }) => [ref, score])).toEqual([["deploy 7f3a9c1", 0.49]]);
    expect((await run({ ...METRICS, versions, worker: "acme-cart" })).found.map(({ ref, score }) => [ref, score])).toEqual([["deploy 7f3a9c1", 0.98]]);
  });

  it("keeps GitHub's part when Cloudflare can't be read, marked partial", async () => {
    const failing = cloudflareSource(async () => {
      throw new CloudflareError("rate_limited", "Cloudflare's rate limit was reached; try again in 60 s.", { status: 429, retryAfter: 60 });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await findChanges(env, measured, WITH_CLOUDFLARE, { now: NOW, cloudflareFor: () => failing, writeReasons: stubReasons().writeReasons });
    expect(result.found.map(({ ref, score }) => [ref, score])).toEqual([
      ["PR #48", 0.98],
      ["commit 3f9a2c1", 0.48],
    ]);
    expect(result.complete).toBe(false);
    expect(result.detail).toBe(
      "2 changes worth a look in acme/checkout (simulated); top PR #48; Cloudflare changes couldn't be read: Cloudflare's rate limit was reached; try again in 60 s",
    );
    expect(result.where).toBe("acme/checkout (simulated)");

    // A source that can't even be built fails the same way, without its message.
    const broken = await findChanges(env, measured, WITH_CLOUDFLARE, {
      now: NOW,
      cloudflareFor: () => {
        throw new Error("not built");
      },
      writeReasons: stubReasons().writeReasons,
    });
    expect(broken.complete).toBe(false);
    expect(broken.found.map(({ ref }) => ref)).toEqual(["PR #48", "commit 3f9a2c1"]);
    expect(broken.detail).toMatch(/; Cloudflare changes couldn't be read: an unexpected error$/);
    warn.mockRestore();
  });

  it("keeps Cloudflare's part when GitHub can't be read, and throws only when every source failed", async () => {
    const { source } = simulatedWorker(T);
    const unreadable = stubSource(async (repo) => {
      throw new GitHubError("not_found", `${repo} isn't readable with this token.`);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realWithCloudflare: ScanPlan = { ...REAL, cloudflare: SIMULATED_WORKER };
    const result = await findChanges(env, measured, realWithCloudflare, {
      now: NOW,
      sourceFor: () => unreadable,
      cloudflareFor: () => source,
      writeReasons: stubReasons().writeReasons,
    });
    expect(result.found.map(({ source, ref, score }) => [source, ref, score])).toEqual([["cloudflare", "deploy 7f3a9c1", 0.98]]);
    expect(result).toMatchObject({
      complete: false,
      detail: "1 change worth a look in acme-checkout (simulated Cloudflare): deploy 7f3a9c1; GitHub changes couldn't be read: acme/checkout isn't readable with this token",
    });

    const down = cloudflareSource(async () => {
      throw new CloudflareError("timeout", "Cloudflare didn't answer in time.");
    });
    await expect(
      findChanges(env, measured, realWithCloudflare, { now: NOW, sourceFor: () => unreadable, cloudflareFor: () => down }),
    ).rejects.toBeInstanceOf(GitHubError);
    await expect(findChanges(env, measured, CLOUDFLARE_ONLY, { now: NOW, cloudflareFor: () => down })).rejects.toMatchObject({
      name: "CloudflareError",
      kind: "timeout",
    });
    warn.mockRestore();
  });

  it("names whose limits cut the scan short", async () => {
    const cut = cloudflareSource(async () => ({ candidates: [], partial: true }));
    const cloudflareCut = await findChanges(env, measured, { ...WITH_CLOUDFLARE }, { now: NOW, cloudflareFor: () => cut, writeReasons: stubReasons().writeReasons });
    expect(cloudflareCut.complete).toBe(false);
    expect(cloudflareCut.detail).toBe("2 changes worth a look in acme/checkout (simulated) and acme-checkout (simulated Cloudflare); top PR #48 (partial: Cloudflare limit reached)");

    const both = await findChanges(env, measured, WITH_CLOUDFLARE, {
      now: NOW,
      sourceFor: () => stubSource(async () => ({ candidates: [], partial: true })),
      cloudflareFor: () => cut,
    });
    expect(both.detail).toBe("Nothing worth a look in the 24 h before the start (0 checked) (partial: GitHub and Cloudflare limits reached)");
  });

  it("adds Cloudflare's notes to the detail without calling an unreadable audit log a limit", async () => {
    const noted = cloudflareSource(async () => ({ candidates: [], partial: false, notes: ["Cloudflare audit log unavailable."] }));
    const result = await findChanges(env, measured, WITH_CLOUDFLARE, { now: NOW, cloudflareFor: () => noted, writeReasons: stubReasons().writeReasons });
    expect(result.complete).toBe(true);
    expect(result.detail).toBe("2 changes worth a look in acme/checkout (simulated) and acme-checkout (simulated Cloudflare); top PR #48; Cloudflare audit log unavailable");

    const cutAndNoted = cloudflareSource(async () => ({ candidates: [], partial: true, notes: ["Cloudflare audit log read cut short."] }));
    const cut = await findChanges(env, measured, WITH_CLOUDFLARE, { now: NOW, cloudflareFor: () => cutAndNoted, writeReasons: stubReasons().writeReasons });
    expect(cut.complete).toBe(false);
    expect(cut.detail).toBe("2 changes worth a look in acme/checkout (simulated) and acme-checkout (simulated Cloudflare); top PR #48 (partial: Cloudflare limit reached); Cloudflare audit log read cut short");
  });
});

describe("defaultCloudflare", () => {
  const links = { metrics: "https://dash.cloudflare.com/m" } as DashboardLinks;
  const client = { simulated: false } as unknown as CloudflareClient;
  const source = cloudflareSource(async () => ({ candidates: [], partial: false }));
  const FAULT = new Date(T - 4 * 60_000).toISOString();

  beforeEach(() => {
    for (const mock of Object.values(built)) mock.mockReset();
    built.dashboardLinks.mockReturnValue(links);
    built.cloudflareClient.mockReturnValue(client);
    built.simulatedCloudflare.mockReturnValue(client);
    built.simulatedFaultAt.mockReturnValue(FAULT);
    built.cloudflareChanges.mockReturnValue(source);
  });

  it("reads no Cloudflare when the plan has no Worker", () => {
    expect(defaultCloudflare(SIMULATED, incident, NOW)).toBeNull();
    expect(defaultCloudflare(REAL, incident, NOW)).toBeNull();
    expect(built.cloudflareChanges).not.toHaveBeenCalled();
  });

  it("reads a live account within the scan's own budget of 6 calls and its deadline", () => {
    const live: LiveCloudflareTarget = { source: "cloudflare", accountId: "0".repeat(32), token: "t", service: "checkout", worker: WORKER };
    expect(defaultCloudflare({ ...REAL, cloudflare: live }, incident, NOW)).toBe(source);
    expect(CLOUDFLARE_MAX_CALLS).toBe(6);
    expect(built.cloudflareClient).toHaveBeenCalledWith(live, { maxCalls: CLOUDFLARE_MAX_CALLS, deadline: NOW + SCAN_DEADLINE_MS });
    expect(built.dashboardLinks).toHaveBeenCalledWith(live);
    expect(built.cloudflareChanges).toHaveBeenCalledWith(client, { worker: WORKER, service: "checkout" }, links);
    expect(built.simulatedCloudflare).not.toHaveBeenCalled();
  });

  it("places the stand-in at the simulated fault, with a rollback only at a mitigation later than the fault", () => {
    expect(defaultCloudflare(WITH_CLOUDFLARE, incident, NOW)).toBe(source);
    expect(built.simulatedFaultAt).toHaveBeenCalledWith(incident);
    expect(built.simulatedCloudflare).toHaveBeenLastCalledWith({ faultAt: FAULT, now: NOW });
    expect(built.cloudflareChanges).toHaveBeenLastCalledWith(client, { worker: WORKER, service: "checkout" }, links);
    expect(built.cloudflareClient).not.toHaveBeenCalled();

    const mitigatedAt = new Date(T + 10 * 60_000).toISOString();
    defaultCloudflare(WITH_CLOUDFLARE, { ...incident, mitigatedAt }, NOW);
    expect(built.simulatedCloudflare).toHaveBeenLastCalledWith({ faultAt: FAULT, rollbackAt: mitigatedAt, now: NOW });
    // A mitigation stated before the fault can't be its rollback.
    defaultCloudflare(WITH_CLOUDFLARE, { ...incident, mitigatedAt: new Date(T - 30 * 60_000).toISOString() }, NOW);
    expect(built.simulatedCloudflare).toHaveBeenLastCalledWith({ faultAt: FAULT, now: NOW });
  });

  it("is used by findChanges when no source is given, and a builder that throws leaves GitHub's part", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    built.cloudflareChanges.mockImplementation(() => {
      throw new Error("not built: #19 WP3");
    });
    const result = await findChanges(env, measured, WITH_CLOUDFLARE, { now: NOW, writeReasons: stubReasons().writeReasons });
    expect(built.simulatedCloudflare).toHaveBeenCalledTimes(1);
    expect(result.found.map(({ ref }) => ref)).toEqual(["PR #48", "commit 3f9a2c1"]);
    expect(result.complete).toBe(false);
    warn.mockRestore();
  });
});

describe("scanWhere", () => {
  it("names the repositories and the Worker, saying which are simulated", () => {
    expect(scanWhere(SIMULATED)).toBe("acme/checkout (simulated)");
    expect(scanWhere(REAL)).toBe("acme/checkout and acme/platform");
    expect(scanWhere(WITH_CLOUDFLARE)).toBe("acme/checkout (simulated) and acme-checkout (simulated Cloudflare)");
    expect(scanWhere(CLOUDFLARE_ONLY)).toBe("acme-checkout (simulated Cloudflare)");
    const live = { source: "cloudflare" as const, accountId: "0".repeat(32), token: "t", service: "checkout", worker: WORKER };
    expect(scanWhere({ ...REAL, cloudflare: live })).toBe("acme/checkout, acme/platform and acme-checkout (Cloudflare)");
    expect(scanWhere({ ...REAL, cloudflare: SIMULATED_WORKER })).toBe("acme/checkout, acme/platform and acme-checkout (simulated Cloudflare)");
  });
});
