import { describe, expect, it } from "vitest";
import { blankIncident, type Incident } from "../../shared/incident";
import { IMPACT_CHUNK_MIN, readImpact, readSignals } from "./check";
import { MAX_CALLS_PER_CHECK } from "./cloudflare-api";
import { simulatedCloudflare, SIMULATED_WORKER } from "./simulated";
import { applySignalsRead } from "./state";
import { CloudflareError, TELEMETRY_KEYS, type CloudflareClient, type DashboardLinks, type SeriesData, type SimulatedCloudflareTarget } from "./types";

const epoch = Date.parse("2026-12-06T21:00:00Z");
const at = (minutes: number) => new Date(epoch + minutes * 60_000).toISOString();
const target: SimulatedCloudflareTarget = { source: "simulated", service: "checkout", worker: SIMULATED_WORKER };
const links: DashboardLinks = {
  metrics: "https://example.test/metrics", logs: "https://example.test/logs",
  deployments: "https://example.test/deployments", auditLog: "", workers: "",
};
const BAD = "7f3a9c10-0000-4000-8000-000000000042";
const GOOD = "41a00000-0000-4000-8000-000000000041";

/** Reported 4 minutes after the fault (at 0), as the simulated anchor assumes. */
function incident(patch: Partial<Incident> = {}): Incident {
  return { ...blankIncident("check-test", new Date(at(6))), startedAt: at(4), detectedAt: at(6), timeZone: "UTC", ...patch };
}

/** The simulated client, with every call counted and refused past `limit`, like the live client's budget. */
function budgeted(inner: CloudflareClient, limit = MAX_CALLS_PER_CHECK): CloudflareClient & { attempts: number } {
  let attempts = 0;
  const spend = () => {
    attempts++;
    if (attempts > limit) throw new CloudflareError("budget", "The Cloudflare read reached its request limit.");
  };
  return {
    accountId: inner.accountId,
    simulated: inner.simulated,
    get calls() { return inner.calls; },
    get attempts() { return attempts; },
    async get(path, query) { spend(); return inner.get(path, query); },
    async graphql(operation, query, variables) { spend(); return inner.graphql(operation, query, variables); },
    async telemetry(endpoint, body) { spend(); return inner.telemetry(endpoint, body); },
  };
}

const context = (now: number) => ({ now: new Date(now), demo: true, inputs: "inputs", target, links });

describe("readImpact", () => {
  /** A Worker with 100 requests and 20 errors a minute, whose GraphQL rows stop at the query's limit. */
  function capped(budget = MAX_CALLS_PER_CHECK): CloudflareClient {
    let calls = 0;
    const fail = () => { throw new CloudflareError("budget", "The Cloudflare read reached its request limit."); };
    return {
      accountId: "a".repeat(32), simulated: false, get calls() { return calls; },
      get: async () => fail(),
      telemetry: async () => fail(),
      async graphql<T>(_operation: string, query: string, variables: { start: string; end: string }) {
        if (++calls > budget) fail();
        const limit = Number(query.match(/limit: (?<n>[0-9]+)/)?.groups?.n);
        const rows: NonNullable<SeriesData["viewer"]["accounts"][number]["workersInvocationsAdaptive"]> = [];
        for (let time = Date.parse(variables.start); time < Date.parse(variables.end) && rows.length < limit; time += 60_000) {
          rows.push({ sum: { requests: 100, errors: 20 }, dimensions: { datetimeMinute: new Date(time).toISOString() } });
        }
        return { viewer: { accounts: [{ workersInvocationsAdaptive: rows }] } } as T;
      },
    } as CloudflareClient;
  }
  const days = (n: number) => ({ worker: "acme-checkout", from: at(0), to: at(n * 24 * 60) });

  it("counts a window longer than the row limit in full, chunk by chunk", async () => {
    // 4 days is 5,760 minutes: one query would stop at 5,000.
    const read = await readImpact(capped(), days(4), "metrics");
    expect(read.impact).toEqual({ failedRequests: 115_200, requests: 576_000, percentAffected: 20, minutes: 5760, from: at(0), to: at(5760) });
    expect(read).toMatchObject({ source: "metrics", partial: false });
  });

  it("stops at the last chunk read in full, marked partial, when the budget runs out", async () => {
    const read = await readImpact(capped(1), days(4), "metrics");
    expect(read.impact).toMatchObject({ failedRequests: 20 * IMPACT_CHUNK_MIN, minutes: IMPACT_CHUNK_MIN, to: at(IMPACT_CHUNK_MIN) });
    expect(read.partial).toBe(true);
    await expect(readImpact(capped(0), days(4), "metrics")).rejects.toMatchObject({ kind: "budget" });
  });
});

describe("readSignals against the simulated Cloudflare", () => {
  it("reads the series, the scope and no deployments while errors are still elevated", async () => {
    const now = epoch + 12 * 60_000;
    const client = budgeted(simulatedCloudflare({ faultAt: at(0), now }));
    const record = incident();
    const read = await readSignals(client, target, record, { now: new Date(now) });

    // The window ends two minutes before now and starts two hours before the reported start.
    expect(read.series).toMatchObject({ worker: SIMULATED_WORKER, source: "metrics", from: at(-116), to: at(10), sampled: false });
    expect(read.series.buckets).toHaveLength(126);
    expect(read.series.buckets.find((bucket) => bucket.minute === at(0))).toEqual({ minute: at(0), requests: 30, failed: 5 });
    expect(read.series.buckets.find((bucket) => bucket.minute === at(1))).toEqual({ minute: at(1), requests: 30, failed: 6 });
    expect(read).toMatchObject({ readAt: new Date(now).toISOString(), partial: false, notes: [] });
    expect(read.rollback).toBeUndefined();

    // The scope covers the onset onward: the bad version, /checkout and the timeout.
    expect(read.breakdown).toMatchObject({ from: at(0), to: at(10) });
    expect(read.breakdown.versions).toEqual([{ id: BAD, requests: 300, failed: 55 }]);
    expect(read.breakdown.paths.find((path) => path.path === "/checkout")).toMatchObject({ failed: 55 });
    expect(read.breakdown.exceptions[0]).toMatchObject({ message: "payment provider timed out after 2000 ms", versionId: BAD });
    expect(read.breakdown.statuses).toEqual(expect.arrayContaining([expect.objectContaining({ status: "500", source: "logs" })]));
    // Series, GraphQL scope and three Workers Logs queries: no deployments while errors are elevated.
    expect(client.attempts).toBe(5);

    // Applied, it finds the onset at the fault, at the fixture's rates.
    const { incident: next, added } = applySignalsRead(record, read, context(now));
    expect(next.metrics).toMatchObject({ onset: at(0), phase: "elevated", reportedStart: at(4) });
    expect(next.startedAt).toBe(at(0));
    expect(added).toHaveLength(1);
    expect(added[0]!.summary).toContain("rose from 0.1% to 16.7%");
    expect(added[0]!.summary).toContain("/checkout");
    expect(added[0]!.summary).toContain("Version 7f3a9c1 carries 100% of failures.");
    expect(added[0]!.summary).toContain("payment provider timed out after 2000 ms");
  });

  it("names the rollback once errors are back near baseline, within the call budget", async () => {
    const now = epoch + 30 * 60_000;
    const client = budgeted(simulatedCloudflare({ faultAt: at(0), rollbackAt: at(15), now }));
    const record = incident({ startedAt: at(0), metrics: { status: "done", at: at(12), detail: "", checks: 1, worker: SIMULATED_WORKER, onset: at(0), reportedStart: at(4) } });
    const read = await readSignals(client, target, record, { now: new Date(now) });

    // With the onset known, the window starts 35 minutes before it.
    expect(read.series).toMatchObject({ from: at(-35), to: at(28) });
    expect(read.rollback).toEqual({ at: at(15), versionId: GOOD, versionNumber: 41 });
    // Version numbers come from the versions list.
    expect(read.breakdown.versions).toEqual(expect.arrayContaining([expect.objectContaining({ id: BAD, number: 42 })]));
    expect(read.partial).toBe(false);
    // Five reads plus the deployments since the onset, the one before it and the versions.
    expect(client.attempts).toBe(8);
    expect(client.attempts).toBeLessThanOrEqual(MAX_CALLS_PER_CHECK);

    const { incident: next, added } = applySignalsRead(record, read, context(now));
    expect(next.metrics).toMatchObject({ phase: "recovered", recoveredAt: at(16), peakRate: 0.2 });
    const recovery = added.find((signal) => signal.kind === "recovery");
    expect(recovery?.summary).toContain("A rollback deployment at");
    expect(recovery?.summary).toContain("put version 41 back");
    expect(recovery?.summary).toContain("(18.3%) over 16 min");
  });

  it("looks for a rollback once the status is monitoring, before the series shows recovery", async () => {
    const now = epoch + 17 * 60_000;
    const client = budgeted(simulatedCloudflare({ faultAt: at(0), rollbackAt: at(14), now }));
    const record = incident({
      status: "monitoring", startedAt: at(0), mitigatedAt: at(14),
      metrics: { status: "done", at: at(12), detail: "", checks: 1, worker: SIMULATED_WORKER, onset: at(0) },
    });
    const read = await readSignals(client, target, record, { now: new Date(now) });
    expect(read.rollback).toMatchObject({ at: at(14), versionNumber: 41 });
  });

  it("stays partial, never failing, when the budget runs out before the deployments", async () => {
    const now = epoch + 30 * 60_000;
    const client = budgeted(simulatedCloudflare({ faultAt: at(0), rollbackAt: at(15), now }), 5);
    const record = incident({ startedAt: at(0), metrics: { status: "done", at: at(12), detail: "", checks: 1, worker: SIMULATED_WORKER, onset: at(0) } });
    const read = await readSignals(client, target, record, { now: new Date(now) });
    expect(read.rollback).toBeUndefined();
    expect(read.partial).toBe(true);
    expect(read.notes).toEqual(["Deployments couldn't be read: The Cloudflare read reached its request limit."]);
    expect(read.series.buckets.length).toBeGreaterThan(0);
  });

  it("reads the series from Workers Logs when GraphQL can't be read", async () => {
    const now = epoch + 12 * 60_000;
    const inner = simulatedCloudflare({ faultAt: at(0), now });
    const client: CloudflareClient = {
      accountId: inner.accountId, simulated: inner.simulated, calls: 0,
      get: inner.get, telemetry: inner.telemetry,
      graphql: async () => {
        throw new CloudflareError("forbidden", "The read token lacks permission for this Cloudflare endpoint.", { status: 403 });
      },
    };
    const read = await readSignals(client, target, incident(), { now: new Date(now) });
    expect(read.series.source).toBe("logs");
    expect(read.series.buckets.find((bucket) => bucket.minute === at(0))).toMatchObject({ requests: 30, failed: 5 });
    expect(read.partial).toBe(true);
    expect(read.notes[0]).toBe(
      "Workers metrics couldn't be read: The read token lacks permission for this Cloudflare endpoint. The series is from Workers Logs.",
    );
    expect(read.breakdown.missing).toEqual(expect.arrayContaining(["versions", "locations", "latency"]));
    expect(read.breakdown.paths.length).toBeGreaterThan(0);
  });

  it("fails only when neither GraphQL nor Workers Logs give a series", async () => {
    const now = epoch + 12 * 60_000;
    const refused = new CloudflareError("unauthorized", "Cloudflare rejected the read token.", { status: 401 });
    const client: CloudflareClient = {
      accountId: "", simulated: true, calls: 0,
      get: async () => { throw refused; },
      graphql: async () => { throw refused; },
      telemetry: async () => { throw new CloudflareError("forbidden", "No Workers Logs."); },
    };
    await expect(readSignals(client, target, incident(), { now: new Date(now) })).rejects.toBe(refused);
  });

  it("reads the series from Workers Logs when GraphQL counts no errors but the Logs show HTTP 5xx", async () => {
    const now = epoch + 12 * 60_000;
    const inner = simulatedCloudflare({ faultAt: at(0), now });
    // A Worker that returns a 500 without throwing: its invocations all count as successes.
    const client: CloudflareClient = {
      accountId: inner.accountId, simulated: inner.simulated, calls: 0,
      get: inner.get, telemetry: inner.telemetry,
      graphql: async <T>(...args: Parameters<CloudflareClient["graphql"]>) => {
        const data = await inner.graphql<unknown>(...args);
        return JSON.parse(JSON.stringify(data).replace(/"errors":\d+/g, '"errors":0')) as T;
      },
    };
    const read = await readSignals(client, target, incident(), { now: new Date(now) });
    expect(read.series.source).toBe("logs");
    expect(read.series.buckets.find((bucket) => bucket.minute === at(0))).toMatchObject({ failed: 5 });
    expect(read.notes).toContain(
      "Workers metrics counted no invocation errors, but Workers Logs show HTTP 5xx responses, so the series is from Workers Logs.",
    );
    // Without an onset hint, the scope covered the whole window.
    expect(read.breakdown.from).toBe(at(-116));
  });

  /** The simulated client, with GraphQL counting `errors` invocation errors in its first series minute only. */
  function fewInvocationErrors(now: number, errors: number, telemetry?: CloudflareClient["telemetry"]): CloudflareClient {
    const inner = simulatedCloudflare({ faultAt: at(0), now });
    return {
      accountId: inner.accountId, simulated: inner.simulated, calls: 0,
      get: inner.get, telemetry: telemetry ?? inner.telemetry,
      graphql: async <T>(...args: Parameters<CloudflareClient["graphql"]>) => {
        const data = JSON.parse(JSON.stringify(await inner.graphql<unknown>(...args)).replace(/"errors":\d+/g, '"errors":0'));
        const rows = data.viewer.accounts[0].workersInvocationsAdaptive;
        if (rows?.length) rows[0].sum.errors = errors;
        return data as T;
      },
    };
  }

  it("reads the series from Workers Logs when one stray invocation error is far below the Logs HTTP 5xx", async () => {
    const now = epoch + 12 * 60_000;
    const read = await readSignals(fewInvocationErrors(now, 1), target, incident(), { now: new Date(now) });
    expect(read.series.source).toBe("logs");
    expect(read.series.buckets.find((bucket) => bucket.minute === at(0))).toMatchObject({ failed: 5 });
    expect(read.notes).toContain(
      "Workers metrics counted far fewer invocation errors than Workers Logs show HTTP 5xx responses, so the series is from Workers Logs.",
    );
    // GraphQL shows no onset, so the scope (and the 5xx count) covered the whole window.
    expect(read.breakdown.from).toBe(at(-116));
  });

  it("says so when the Logs show HTTP 5xx but their series counted none", async () => {
    const now = epoch + 12 * 60_000;
    const inner = simulatedCloudflare({ faultAt: at(0), now });
    const read = await readSignals(fewInvocationErrors(now, 0, async (endpoint, body) =>
      "queryId" in body && body.queryId === "incident-guide-series"
        ? { success: true, errors: [], messages: [], result: { calculations: [{ calculation: "count", alias: "requests", aggregates: [], series: [] }] } } as never
        : inner.telemetry(endpoint, body),
    ), target, incident(), { now: new Date(now) });
    expect(read.series.source).toBe("metrics");
    expect(read.partial).toBe(true);
    expect(read.notes).toContain(
      "Workers Logs show HTTP 5xx responses but their per-minute series counted none, so the series is from Workers metrics, which count only invocation errors.",
    );
  });

  describe("an onset found on Workers Logs", () => {
    /**
     * A Worker that returns a 500 without throwing, so GraphQL counts no invocation errors while
     * the fault goes on; `refuse` names the Workers Logs queries that fail.
     */
    function returns500(now: number, refuse: string[] = []): CloudflareClient {
      const inner = simulatedCloudflare({ faultAt: at(0), now });
      return {
        accountId: inner.accountId, simulated: inner.simulated, calls: 0,
        get: inner.get,
        telemetry: async (endpoint, body) => {
          if ("queryId" in body && refuse.includes(body.queryId)) throw new CloudflareError("timeout", "Workers Logs didn't answer in time.");
          return inner.telemetry(endpoint, body);
        },
        graphql: async <T>(...args: Parameters<CloudflareClient["graphql"]>) =>
          JSON.parse(JSON.stringify(await inner.graphql<unknown>(...args)).replace(/"errors":\d+/g, '"errors":0')) as T,
      };
    }

    async function foundOnLogs(): Promise<Incident> {
      const now = epoch + 12 * 60_000;
      const record = incident();
      const read = await readSignals(returns500(now), target, record, { now: new Date(now) });
      const found = applySignalsRead(record, read, context(now)).incident;
      expect(found.metrics).toMatchObject({ onset: at(0), source: "logs", phase: "elevated" });
      return found;
    }

    it("stays on Workers Logs when their statuses can't be read, so the ongoing 500s aren't a recovery", async () => {
      const found = await foundOnLogs();
      const now = epoch + 30 * 60_000;
      const read = await readSignals(returns500(now, ["incident-guide-paths", "incident-guide-statuses"]), target, found, { now: new Date(now) });
      expect(read.series.source).toBe("logs");
      expect(read.partial).toBe(true);
      const { incident: next, added } = applySignalsRead(found, read, context(now));
      expect(added.map(({ kind }) => kind)).not.toContain("recovery");
      expect(next.metrics).toMatchObject({ onset: at(0), source: "logs", phase: "elevated", recoveredAt: undefined });
      expect(next.impactMetrics?.failedRequests).toBeGreaterThan(0);
    });

    it("fails the check, keeping its state, when the Workers Logs series can't be read", async () => {
      const found = await foundOnLogs();
      const now = epoch + 30 * 60_000;
      await expect(readSignals(returns500(now, ["incident-guide-series"]), target, found, { now: new Date(now) }))
        .rejects.toMatchObject({ kind: "timeout" });
    });

    it("fails the check when an onset found on Workers metrics can't be read there", async () => {
      const now = epoch + 30 * 60_000;
      const inner = simulatedCloudflare({ faultAt: at(0), now });
      const refused = new CloudflareError("forbidden", "The read token lacks permission for this Cloudflare endpoint.", { status: 403 });
      const client: CloudflareClient = {
        accountId: inner.accountId, simulated: inner.simulated, calls: 0,
        get: inner.get, telemetry: inner.telemetry,
        graphql: async () => { throw refused; },
      };
      const record = incident({ startedAt: at(0), metrics: { status: "done", at: at(12), detail: "", checks: 1, worker: SIMULATED_WORKER, onset: at(0), source: "metrics" } });
      await expect(readSignals(client, target, record, { now: new Date(now) })).rejects.toBe(refused);
    });
  });

  it("marks the read partial when the Workers Logs statuses are missing", async () => {
    const now = epoch + 12 * 60_000;
    const inner = simulatedCloudflare({ faultAt: at(0), now });
    const refusing = (refuse: string[]): CloudflareClient => ({
      accountId: inner.accountId, simulated: inner.simulated, calls: 0,
      get: inner.get, graphql: inner.graphql,
      telemetry: async (endpoint, body) => {
        if ("queryId" in body && refuse.includes(body.queryId)) throw new CloudflareError("timeout", "Workers Logs didn't answer in time.");
        return inner.telemetry(endpoint, body);
      },
    });
    const read = await readSignals(refusing(["incident-guide-paths", "incident-guide-statuses"]), target, incident(), { now: new Date(now) });
    expect(read.breakdown.missing).toContain("statuses");
    expect(read.partial).toBe(true);
    expect(read.notes.join(" ")).toContain("HTTP statuses");

    // Without the status query, the paths' totals stand in while they are complete.
    const fromPaths = await readSignals(refusing(["incident-guide-statuses"]), target, incident(), { now: new Date(now) });
    expect(fromPaths.breakdown.missing).not.toContain("statuses");
    expect(fromPaths.breakdown.statuses).toEqual(expect.arrayContaining([expect.objectContaining({ status: "500", source: "logs" })]));
    expect(fromPaths.partial).toBe(false);
  });

  it("counts the HTTP 5xx apart from a path breakdown cut short at the group limit", async () => {
    // Codex's review of #58: 2,000 busy successful paths crowded the 500s out of the path query,
    // so a Worker returning 500 without throwing stayed on GraphQL's error-free series.
    const now = epoch + 12 * 60_000;
    const inner = simulatedCloudflare({ faultAt: at(0), now });
    const letters = (n: number) => [...n.toString(26)].map((digit) => String.fromCharCode(97 + parseInt(digit, 26))).join("");
    const crowded = Array.from({ length: 2000 }, (_, i) => ({
      count: 1000,
      groups: [
        { key: TELEMETRY_KEYS.url, value: `https://acme-checkout.internal/item-${letters(i)}` },
        { key: TELEMETRY_KEYS.status, value: 200 },
        { key: TELEMETRY_KEYS.outcome, value: "ok" },
      ],
    }));
    const client: CloudflareClient = {
      accountId: inner.accountId, simulated: inner.simulated, calls: 0,
      get: inner.get,
      telemetry: async (endpoint, body) =>
        "queryId" in body && body.queryId === "incident-guide-paths"
          ? { success: true, errors: [], messages: [], result: { calculations: [{ calculation: "count", alias: "requests", aggregates: crowded }] } } as never
          : inner.telemetry(endpoint, body),
      graphql: async <T>(...args: Parameters<CloudflareClient["graphql"]>) =>
        JSON.parse(JSON.stringify(await inner.graphql<unknown>(...args)).replace(/"errors":\d+/g, '"errors":0')) as T,
    };
    const read = await readSignals(client, target, incident(), { now: new Date(now) });
    expect(read.series.source).toBe("logs");
    expect(read.breakdown.statuses).toEqual(expect.arrayContaining([expect.objectContaining({ status: "500", source: "logs" })]));
    expect(read.partial).toBe(true);
    expect(read.notes.join(" ")).toContain("the path breakdown covers the busiest URLs only");
  });

  it("says the request paths are unavailable when the series counted requests but Workers Logs grouped none", async () => {
    // Workers Logs leave out every event that lacks a group-by key, so a query can come back
    // empty while the Worker was busy: that is a breakdown not read, not a quiet Worker.
    const now = epoch + 12 * 60_000;
    const inner = simulatedCloudflare({ faultAt: at(0), now });
    const client: CloudflareClient = {
      accountId: inner.accountId, simulated: inner.simulated, calls: 0,
      get: inner.get, graphql: inner.graphql,
      telemetry: async (endpoint, body) =>
        "view" in body && body.view === "calculations"
          ? { success: true, errors: [], messages: [], result: { calculations: [{ calculation: "count", alias: "requests", aggregates: [], series: [] }] } } as never
          : inner.telemetry(endpoint, body),
    };
    const read = await readSignals(client, target, incident(), { now: new Date(now) });
    expect(read.series.source).toBe("metrics");
    expect(read.breakdown.paths).toEqual([]);
    expect(read.breakdown.missing).toContain("paths");
  });

  it("ignores another Worker's onset and holds the window back by the extra lag", async () => {
    const now = epoch + 12 * 60_000;
    const client = simulatedCloudflare({ faultAt: at(0), now });
    const record = incident({ metrics: { status: "done", at: at(6), detail: "", checks: 1, worker: "acme-payments", onset: at(-50) } });
    const read = await readSignals(client, target, record, { now: new Date(now), lagMinutes: 4 });
    expect(read.series).toMatchObject({ from: at(-116), to: at(8) });
  });
});
