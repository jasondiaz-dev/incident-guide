import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Incident, MetricsCheck } from "../../shared/incident";
import type { MetricsPlan } from "../signals/config";
import type { LiveCloudflareTarget, SimulatedCloudflareTarget } from "../signals/types";
import { changePlan, parseRepositories, scanInputs, windowHours, type ScanPlan } from "./config";
import { simulatedGitHub } from "./fixture";
import { MIN_SCORE, PRE_LIMIT, PRE_MIN, rankChanges, TOP } from "./score";

// Cloudflare's part of the plan comes from the metrics gate (src/worker/signals/config.ts), which
// these tests stand in for: off ("Cloudflare isn't connected") unless a test says otherwise.
const { metricsPlan } = vi.hoisted(() => ({
  metricsPlan: vi.fn<(env: Env, incident: Pick<Incident, "service" | "workspace">) => MetricsPlan>(() => ({ skip: "Cloudflare isn't connected" })),
}));
vi.mock("../signals/config", () => ({ metricsPlan }));

const WORKSPACE = "test-workspace";
const TOKEN = "github_pat_11TESTTOKEN";
const T = Date.parse("2026-12-05T10:00:00.000Z");
const HOUR = 3_600_000;

const env = (settings: Record<string, string>) => settings as unknown as Env;
const real = { GITHUB_TOKEN: TOKEN, CHANNELS_WORKSPACE: WORKSPACE, GITHUB_REPOSITORIES: "checkout=acme/checkout" };

const SIMULATED_WORKER: SimulatedCloudflareTarget = { source: "simulated", service: "checkout", worker: "acme-checkout" };
const LIVE_WORKER: LiveCloudflareTarget = {
  source: "cloudflare",
  accountId: "0123456789abcdef0123456789abcdef",
  token: "cf-read-token-TEST",
  service: "checkout",
  worker: "acme-checkout",
};

beforeEach(() => {
  metricsPlan.mockReset();
  metricsPlan.mockReturnValue({ skip: "Cloudflare isn't connected" });
});
afterEach(() => vi.restoreAllMocks());

describe("changePlan", () => {
  const checkout = { service: "checkout", workspace: WORKSPACE };

  it("waits for the affected service", () => {
    expect(changePlan(env({ ...real, SIMULATED_CHANNELS: "github" }), { workspace: WORKSPACE })).toEqual({
      skip: "Waiting for the affected service",
    });
  });

  it("reads real GitHub only for CHANNELS_WORKSPACE's incidents with a mapped service", () => {
    expect(changePlan(env({ ...real, SIMULATED_CHANNELS: "github" }), checkout)).toEqual({
      source: "github",
      token: TOKEN,
      service: "checkout",
      scopes: [{ repo: "acme/checkout", shared: false }],
      windowHours: 24,
      simulated: false,
    });
    expect(changePlan(env(real), { ...checkout, service: "payments" })).toEqual({ skip: "No repository is mapped to payments" });
  });

  it("refuses a classic token without printing it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const classic = "ghp_CLASSICTOKEN123";
    expect(changePlan(env({ ...real, GITHUB_TOKEN: classic, SIMULATED_CHANNELS: "github" }), checkout)).toEqual({
      skip: "GITHUB_TOKEN must be a fine-grained, read-only token",
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain(classic);
  });

  it("gives other workspaces the simulated history, which covers checkout", () => {
    const simulated = env({ ...real, SIMULATED_CHANNELS: "slack,jira,github" });
    const plan: ScanPlan = {
      source: "simulated",
      service: "checkout",
      scopes: [{ repo: "acme/checkout", shared: false }],
      windowHours: 24,
      simulated: true,
    };
    expect(changePlan(simulated, { ...checkout, workspace: "public-demo" })).toEqual(plan);
    expect(changePlan(env({ SIMULATED_CHANNELS: "github", CHANNELS_WORKSPACE: WORKSPACE }), checkout)).toEqual(plan);
    expect(changePlan(simulated, { service: "payments", workspace: "public-demo" })).toEqual({
      skip: "No repository is mapped to payments (simulated GitHub covers checkout)",
    });
  });

  it("says GitHub isn't connected when it is neither real nor simulated", () => {
    expect(changePlan(env({ SIMULATED_CHANNELS: "slack,jira" }), checkout)).toEqual({ skip: "GitHub isn't connected" });
    expect(changePlan(env({ ...real, SIMULATED_CHANNELS: "slack" }), { ...checkout, workspace: "public-demo" })).toEqual({
      skip: "GitHub isn't connected",
    });
  });
});

describe("changePlan with Cloudflare (#19)", () => {
  const checkout = { service: "checkout", workspace: WORKSPACE };
  const simulatedGitHubPlan: ScanPlan = {
    source: "simulated",
    service: "checkout",
    scopes: [{ repo: "acme/checkout", shared: false }],
    windowHours: 24,
    simulated: true,
  };

  it("adds the Worker the metrics gate picks to GitHub's plan", () => {
    metricsPlan.mockReturnValue(SIMULATED_WORKER);
    const demo = env({ SIMULATED_CHANNELS: "slack,jira,github,cloudflare" });
    const publicDemo = { service: "checkout", workspace: "public-demo" };
    expect(changePlan(demo, publicDemo)).toEqual({ ...simulatedGitHubPlan, cloudflare: SIMULATED_WORKER });
    expect(metricsPlan).toHaveBeenCalledWith(demo, publicDemo);

    metricsPlan.mockReturnValue(LIVE_WORKER);
    expect(changePlan(env(real), checkout)).toMatchObject({ source: "github", token: TOKEN, simulated: false, cloudflare: LIVE_WORKER });
    // Real GitHub with the Cloudflare stand-in: not every source is simulated.
    metricsPlan.mockReturnValue(SIMULATED_WORKER);
    expect(changePlan(env(real), checkout)).toMatchObject({ source: "github", simulated: false, cloudflare: SIMULATED_WORKER });
  });

  it("names the service's repositories for commit links when Cloudflare is live, with or without a GitHub token (#63)", () => {
    metricsPlan.mockReturnValue(LIVE_WORKER);
    const { GITHUB_TOKEN: _token, ...noToken } = real;
    expect(changePlan(env(noToken), checkout)).toMatchObject({ source: "none", linkRepos: ["acme/checkout"] });
    expect(changePlan(env(real), checkout)).toMatchObject({ source: "github", linkRepos: ["acme/checkout"] });
    metricsPlan.mockReturnValue(SIMULATED_WORKER);
    expect(changePlan(env(real), checkout)).not.toHaveProperty("linkRepos");
  });

  it("reads Cloudflare alone when GitHub is skipped, keeping GitHub's reason", () => {
    metricsPlan.mockReturnValue(SIMULATED_WORKER);
    expect(changePlan(env({ SIMULATED_CHANNELS: "slack,jira,cloudflare" }), checkout)).toEqual({
      source: "none",
      service: "checkout",
      scopes: [],
      windowHours: 24,
      simulated: true,
      cloudflare: SIMULATED_WORKER,
      githubSkip: "GitHub isn't connected",
    });

    const payments: LiveCloudflareTarget = { ...LIVE_WORKER, service: "payments", worker: "acme-payments" };
    metricsPlan.mockReturnValue(payments);
    expect(changePlan(env({ ...real, CHANGE_WINDOW_HOURS: "6" }), { ...checkout, service: "Payments" })).toEqual({
      source: "none",
      service: "payments",
      scopes: [],
      windowHours: 6,
      simulated: false,
      cloudflare: payments,
      githubSkip: "No repository is mapped to payments",
    });
  });

  it("skips with GitHub's text, unchanged, only when Cloudflare is skipped too", () => {
    metricsPlan.mockReturnValue({ skip: "No Worker is mapped to payments (simulated Cloudflare covers checkout)" });
    const simulated = env({ SIMULATED_CHANNELS: "slack,jira,github,cloudflare" });
    expect(changePlan(simulated, { service: "payments", workspace: "public-demo" })).toEqual({
      skip: "No repository is mapped to payments (simulated GitHub covers checkout)",
    });
    metricsPlan.mockReturnValue({ skip: "Cloudflare isn't connected" });
    expect(changePlan(env({ SIMULATED_CHANNELS: "slack" }), checkout)).toEqual({ skip: "GitHub isn't connected" });
  });

  it("waits for the service without asking Cloudflare", () => {
    expect(changePlan(env({ SIMULATED_CHANNELS: "github,cloudflare" }), { workspace: WORKSPACE })).toEqual({
      skip: "Waiting for the affected service",
    });
    expect(metricsPlan).not.toHaveBeenCalled();
  });

  it("treats a metrics gate that throws as Cloudflare skipped, so GitHub's part stands", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const secret = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-";
    metricsPlan.mockImplementation(() => {
      throw new Error(`bad setting ${secret}`);
    });
    expect(changePlan(env({ SIMULATED_CHANNELS: "github" }), checkout)).toEqual(simulatedGitHubPlan);
    expect(changePlan(env({ SIMULATED_CHANNELS: "slack" }), checkout)).toEqual({ skip: "GitHub isn't connected" });
    // Warned once per isolate, without the token-like text.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]!.map(String).join(" ")).not.toContain(secret);
  });
});

describe("parseRepositories", () => {
  it("maps normalized service names to repositories and paths", () => {
    const map = parseRepositories("Checkout API=acme/checkout-api;\npayments = acme/payments, acme/platform:services/payments/");
    expect(Object.fromEntries(map)).toEqual({
      "checkout-api": [{ repo: "acme/checkout-api", shared: false }],
      payments: [
        { repo: "acme/payments", shared: false },
        { repo: "acme/platform", path: "services/payments", shared: false },
      ],
    });
  });

  it("drops bad entries, repositories and paths with a warning that names them", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const map = parseRepositories(
      "acme/checkout; =acme/x; !!!=acme/x; checkout=acme, acme/a/b, a b/c, acme/ok:/abs, acme/ok:../up, acme/ok:a/../b, acme/ok:, acme/checkout",
    );
    expect(Object.fromEntries(map)).toEqual({ checkout: [{ repo: "acme/checkout", shared: false }] });
    const warnings = warn.mock.calls.map(([message]) => String(message));
    expect(warnings).toHaveLength(10);
    expect(warnings.some((message) => message.includes('"acme/ok:../up"'))).toBe(true);
  });

  it("keeps at most two repositories per service and skips a repeat", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const map = parseRepositories("checkout=acme/a,ACME/A,acme/b,acme/c; checkout=acme/d");
    expect(map.get("checkout")?.map(({ repo }) => repo)).toEqual(["acme/a", "acme/b"]);
  });

  it("marks a repository mapped to more than one service as shared", () => {
    const map = parseRepositories("checkout=acme/platform:services/checkout,acme/checkout; payments=Acme/Platform:services/payments");
    expect(map.get("checkout")).toEqual([
      { repo: "acme/platform", path: "services/checkout", shared: true },
      { repo: "acme/checkout", shared: false },
    ]);
    expect(map.get("payments")).toEqual([{ repo: "Acme/Platform", path: "services/payments", shared: true }]);
  });

  it("never prints a token pasted into the map", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    parseRepositories("checkout=github_pat_11SECRET");
    expect(String(warn.mock.calls[0][0])).not.toContain("github_pat_11SECRET");
  });

  it("is empty when unset", () => {
    expect(parseRepositories(undefined).size).toBe(0);
  });
});

describe("windowHours", () => {
  it.each([
    [undefined, 24],
    ["", 24],
    ["soon", 24],
    ["12", 12],
    ["6.4", 6],
    ["0", 1],
    ["-3", 1],
    ["500", 168],
  ])("reads %s as %i hours", (value, hours) => {
    expect(windowHours(env(value === undefined ? {} : { CHANGE_WINDOW_HOURS: value }))).toBe(hours);
  });
});

describe("scanInputs", () => {
  const plan = changePlan(env({ SIMULATED_CHANNELS: "github" }), { service: "checkout" }) as ScanPlan;

  it("changes with the start's minute, not its seconds", () => {
    const a = scanInputs(plan, { startedAt: "2026-12-05T10:00:05.000Z" });
    expect(a).toBe(scanInputs(plan, { startedAt: "2026-12-05T10:00:55.000Z" }));
    expect(a).not.toBe(scanInputs(plan, { startedAt: "2026-12-05T09:40:00.000Z" }));
    expect(JSON.parse(a)).toEqual(["simulated", "checkout", "2026-12-05T10:00", 24, ["acme/checkout"]]);
  });

  it("includes each repository's path", () => {
    const scoped: ScanPlan = { ...plan, scopes: [{ repo: "acme/platform", path: "services/checkout", shared: true }] };
    expect(JSON.parse(scanInputs(scoped, { startedAt: "2026-12-05T10:00:00.000Z" }))[4]).toEqual(["acme/platform:services/checkout"]);
  });

  it("adds the Cloudflare source and Worker when Cloudflare is read", () => {
    const at = { startedAt: "2026-12-05T10:00:00.000Z" };
    expect(JSON.parse(scanInputs({ ...plan, cloudflare: SIMULATED_WORKER }, at))).toEqual([
      "simulated",
      "checkout",
      "2026-12-05T10:00",
      24,
      ["acme/checkout"],
      ["simulated", "acme-checkout"],
    ]);
    const alone: ScanPlan = { ...plan, source: "none", scopes: [], cloudflare: LIVE_WORKER, githubSkip: "GitHub isn't connected" };
    const inputs = scanInputs(alone, at);
    expect(JSON.parse(inputs)).toEqual(["none", "checkout", "2026-12-05T10:00", 24, [], ["cloudflare", "acme-checkout"]]);
    // Never the token or the account id.
    expect(inputs).not.toContain(LIVE_WORKER.token);
    expect(inputs).not.toContain(LIVE_WORKER.accountId);
  });

  it("follows the metric onset once it is known, not a start a person moves later", () => {
    const metrics: MetricsCheck = { status: "done", at: "2026-12-05T10:06:00.000Z", detail: "", checks: 1, onset: "2026-12-05T09:56:00.000Z" };
    const withOnset = scanInputs(plan, { startedAt: "2026-12-05T09:56:00.000Z", metrics });
    expect(JSON.parse(withOnset)[2]).toBe("2026-12-05T09:56");
    expect(scanInputs(plan, { startedAt: "2026-12-05T09:30:00.000Z", metrics })).toBe(withOnset);
    expect(withOnset).not.toBe(scanInputs(plan, { startedAt: "2026-12-05T10:00:00.000Z" }));
  });

  it("changes once when the Worker's onset arrives in the start's own minute, for its version split", () => {
    const withCloudflare: ScanPlan = { ...plan, cloudflare: SIMULATED_WORKER };
    const startedAt = "2026-12-05T10:00:40.000Z";
    const metrics: MetricsCheck = {
      status: "done",
      at: "2026-12-05T10:06:00.000Z",
      detail: "",
      checks: 1,
      worker: "acme-checkout",
      onset: "2026-12-05T10:00:00.000Z",
      versions: [{ id: "7f3a9c1e", requests: 270, failed: 50 }],
    };
    const before = scanInputs(withCloudflare, { startedAt });
    const after = scanInputs(withCloudflare, { startedAt, metrics });
    // Same anchor minute, but the ranking now has the version split: the scan looks again.
    expect(JSON.parse(after)[2]).toBe(JSON.parse(before)[2]);
    expect(after).not.toBe(before);
    expect(JSON.parse(after)[5]).toEqual(["simulated", "acme-checkout", "onset"]);
    // Later reads of the same onset don't move it, so there is no loop.
    expect(scanInputs(withCloudflare, { startedAt, metrics: { ...metrics, checks: 7, versions: [] } })).toBe(after);
    // Another Worker's onset (the service changed since) isn't this Worker's split.
    expect(JSON.parse(scanInputs(withCloudflare, { startedAt, metrics: { ...metrics, worker: "acme-cart" } }))[5]).toEqual([
      "simulated",
      "acme-checkout",
    ]);
    // Without Cloudflare, #17's inputs are unchanged.
    expect(scanInputs(plan, { startedAt, metrics })).toBe(scanInputs(plan, { startedAt }));
  });
});

describe("simulatedGitHub", () => {
  const source = simulatedGitHub(T);

  it("anchors the recorded history to the start and leaves out what hasn't happened yet", async () => {
    const { candidates, partial } = await source.list("acme/checkout", T - 24 * HOUR, T + 10 * 60_000);
    expect(partial).toBe(false);
    expect(candidates.map(({ ref, kind }) => [ref, kind])).toEqual([
      ["PR #48", "deploy"],
      ["PR #47", "pr"],
      ["PR #45", "pr"],
      ["commit 3f9a2c1", "commit"],
      ["v1.8.0", "release"],
    ]);
    expect(candidates.every((change) => change.simulated === true && change.files === null)).toBe(true);
    expect(candidates[0]).toMatchObject({
      at: new Date(T - 6 * 60_000).toISOString(),
      deployedAt: new Date(T - 2 * 60_000).toISOString(),
      url: "https://github.com/tacomaboy/cf_ai_incident_guide/blob/main/src/worker/changes/fixture.ts#pr-48",
    });
    expect(new Set(candidates.map((change) => change.url)).size).toBe(candidates.length);

    const later = await source.list("acme/checkout", T - 2 * HOUR, T + 30 * 60_000);
    expect(later.candidates.map(({ ref }) => ref)).toEqual(["PR #48", "PR #47", "commit 3f9a2c1", "commit 7d1e0f4"]);
  });

  it("knows only acme/checkout", async () => {
    expect((await source.list("acme/payments", T - 24 * HOUR, T)).candidates).toEqual([]);
  });

  it("gives files from the record, and none for a release", async () => {
    const { candidates } = await source.list("acme/checkout", T - 24 * HOUR, T);
    const byRef = new Map(candidates.map((change) => [change.ref, change]));
    expect(await source.files("acme/checkout", byRef.get("PR #47")!)).toEqual({ names: ["README.md"], complete: true });
    expect(await source.files("acme/checkout", byRef.get("PR #48")!)).toEqual({
      names: ["src/checkout/payment-client.ts", "wrangler.jsonc"],
      complete: true,
    });
    expect(await source.files("acme/checkout", byRef.get("v1.8.0")!)).toBeNull();
  });

  it("ranks the seeded deploy first and the health commit second", async () => {
    const ctx = { anchorMs: T, scopes: [{ repo: "acme/checkout", shared: false }] };
    const { candidates } = await source.list("acme/checkout", T - 24 * HOUR, T + 10 * 60_000);
    const first = rankChanges(candidates, ctx, { min: PRE_MIN, limit: PRE_LIMIT });
    const enriched = await Promise.all(
      first.map(async ({ change }) => ({ ...change, files: (await source.files(change.repo, change))?.names ?? null })),
    );
    const kept = rankChanges(enriched, ctx, { min: MIN_SCORE, limit: TOP });
    expect(kept.map(({ change, score }) => [change.ref, score])).toEqual([
      ["PR #48", 0.98],
      ["commit 3f9a2c1", 0.48],
    ]);
  });
});
