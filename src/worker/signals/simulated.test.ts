import { describe, expect, it } from "vitest";
import rawFixture from "./fixtures/checkout-5xx.json";
import { readInvocationScope } from "./graphql";
import { SIMULATED_WORKER, simulatedCloudflare, simulatedFaultAt } from "./simulated";
import { GRAPHQL_OPERATIONS, TELEMETRY_KEYS, TELEMETRY_QUERY_IDS } from "./types";
import type {
  AuditLogResponse,
  CloudflareFixture,
  DeploymentsResponse,
  ScopeData,
  SeriesData,
  TelemetryQueryBody,
  TelemetryQueryResponse,
  VersionDetail,
  VersionsResponse,
} from "./types";

const fixture = rawFixture as CloudflareFixture;
const fault = Date.parse("2026-12-06T14:01:00.000Z");
const at = (offset: number) => fault + offset * 60_000;
const iso = (offset: number) => new Date(at(offset)).toISOString();
const script = `/workers/scripts/${SIMULATED_WORKER}`;
const good = fixture.versions.good.id;
const bad = fixture.versions.bad.id;

function client(rollback?: number, now = 60) {
  return simulatedCloudflare({ faultAt: iso(0), now: at(now), ...(rollback === undefined ? {} : { rollbackAt: iso(rollback) }) });
}

function variables(from: number, to: number) {
  return { accountTag: "", script: SIMULATED_WORKER, start: iso(from), end: iso(to) };
}

function logs(queryId: TelemetryQueryBody["queryId"], from: number, to: number): TelemetryQueryBody {
  return {
    queryId,
    timeframe: { from: at(from), to: at(to) },
    view: "calculations",
    parameters: {
      filters: [{ key: TELEMETRY_KEYS.service, type: "string", operation: "eq", value: SIMULATED_WORKER }],
      calculations: [{ operator: "count", alias: "requests" }],
    },
  };
}

describe("simulated Cloudflare", () => {
  it("anchors the fault four whole minutes before the initial start", () => {
    expect(simulatedFaultAt({ startedAt: "2026-12-06T14:05:42.000Z" })).toBe(iso(0));
    expect(simulatedFaultAt({
      startedAt: iso(12),
      metrics: { status: "done", at: iso(50), detail: "", checks: 1, simulatedFaultAt: iso(0) },
    })).toBe(iso(0));
  });

  it("anchors a start in the current minute early enough for the first read to call the onset", () => {
    // Reported at 14:05:40 with no time: the read ends at 14:03, so the fault starts by 14:00.
    expect(simulatedFaultAt({ startedAt: "2026-12-06T14:05:40.000Z" }, new Date("2026-12-06T14:05:40.000Z"))).toBe(iso(-1));
    // A start 5 minutes back leaves the usual four minutes before it.
    expect(simulatedFaultAt({ startedAt: "2026-12-06T14:05:40.000Z" }, new Date("2026-12-06T14:10:40.000Z"))).toBe(iso(0));
  });

  it("stitches baseline, fault and recovery in a half-open GraphQL window", async () => {
    const data = await client(3).graphql<SeriesData>(GRAPHQL_OPERATIONS.series, "", variables(-30, 6));
    const rows = data.viewer.accounts[0]!.workersInvocationsAdaptive!;
    expect(rows).toHaveLength(36);
    expect(rows.slice(0, 30).reduce((sum, row) => sum + row.sum.errors, 0)).toBe(1);
    expect(rows.slice(30).map(({ sum }) => sum)).toEqual([5, 6, 5, 6, 0, 0].map((errors) => ({ requests: 30, errors })));
    expect(rows.map(({ dimensions }) => dimensions.datetimeMinute)).toEqual(
      Array.from({ length: 36 }, (_, index) => iso(index - 30)),
    );
    expect(rows[30]!.dimensions.datetime).toBe(iso(0));
  });

  it("finishes the fault in the first whole minute after rollback plus one minute", async () => {
    const shifted = client(2.5, 6);
    const data = await shifted.graphql<SeriesData>(GRAPHQL_OPERATIONS.series, "", variables(2, 8));
    const rows = data.viewer.accounts[0]!.workersInvocationsAdaptive!;
    expect(rows.map(({ sum }) => sum.errors)).toEqual([5, 6, 0, 0]);
    const deployments = await shifted.get<DeploymentsResponse>(`${script}/deployments`, { since: iso(0), until: iso(8) });
    expect(deployments.result.deployments[0]).toMatchObject({ created_on: iso(2.5), versions: [{ version_id: good, percentage: 100 }] });
    const future = await client(7, 6).get<DeploymentsResponse>(`${script}/deployments`, { since: iso(0), until: iso(8) });
    expect(future.result.deployments).toEqual([]);
  });

  it("aggregates the GraphQL scope by version, location and invocation status", async () => {
    const data = await client().graphql<ScopeData>(GRAPHQL_OPERATIONS.scope, "", variables(-1, 2));
    const scope = data.viewer.accounts[0]!;
    expect(scope.byVersion).toMatchObject([
      { dimensions: { scriptVersion: good }, sum: { requests: 30, errors: 1 } },
      { dimensions: { scriptVersion: bad }, sum: { requests: 60, errors: 11 } },
    ]);
    expect(scope.byColo).toEqual([
      { dimensions: { coloCode: "SJC" }, sum: { requests: 54, errors: 0 } },
      { dimensions: { coloCode: "IAD" }, sum: { requests: 36, errors: 12 } },
    ]);
    expect(scope.byStatus).toEqual([
      { dimensions: { status: "success" }, sum: { requests: 78, errors: 0 } },
      { dimensions: { status: "scriptThrewException" }, sum: { requests: 12, errors: 12 } },
    ]);
    expect(scope.overall).toEqual([{ quantiles: { cpuTimeP50: 1800, cpuTimeP99: 4200, wallTimeP50: 96_000, wallTimeP99: 2_000_000 } }]);
    const quiet = await client().graphql<ScopeData>(GRAPHQL_OPERATIONS.scope, "", { ...variables(-1, 2), script: "acme-other" });
    expect(quiet.viewer.accounts[0]!.overall).toEqual([]);
  });

  it("answers every node the scope parser reads, so nothing is reported missing", async () => {
    const window = { worker: SIMULATED_WORKER, from: iso(-1), to: iso(2) };
    expect(await readInvocationScope(client(), window)).toMatchObject({
      latency: { cpuP50Ms: 1.8, cpuP99Ms: 4.2, wallP50Ms: 96, wallP99Ms: 2000 },
      missing: [],
    });
  });

  it("returns minute calculations and path aggregates for the requested group keys", async () => {
    const fake = client();
    const series = logs(TELEMETRY_QUERY_IDS.series, 0, 2);
    series.parameters.groupBys = [
      { type: "string", value: TELEMETRY_KEYS.outcome },
      { type: "number", value: TELEMETRY_KEYS.status },
    ];
    const response = await fake.telemetry<TelemetryQueryResponse>("query", series);
    expect(response).toMatchObject({ success: true, errors: [], messages: [] });
    const calculation = response.result.calculations![0]!;
    expect(calculation.alias).toBe("requests");
    expect(calculation.series.map(({ time }) => time)).toEqual([at(0), at(1)]);
    expect(calculation.series[0]!.data).toContainEqual({
      count: 5,
      value: 5,
      sampleInterval: 1,
      groups: [{ key: TELEMETRY_KEYS.outcome, value: "exception" }, { key: TELEMETRY_KEYS.status, value: 500 }],
    });
    expect(calculation.series[0]!.data.reduce((sum, row) => sum + row.value, 0)).toBe(30);

    const paths = logs(TELEMETRY_QUERY_IDS.paths, 0, 2);
    paths.chartType = "aggregate";
    paths.parameters.groupBys = [
      { type: "string", value: TELEMETRY_KEYS.url },
      { type: "number", value: TELEMETRY_KEYS.status },
      { type: "string", value: TELEMETRY_KEYS.version },
    ];
    const totals = (await fake.telemetry<TelemetryQueryResponse>("query", paths)).result.calculations![0]!;
    expect(totals.series).toEqual([]);
    expect(totals.aggregates).toContainEqual({
      count: 11,
      value: 11,
      sampleInterval: 1,
      groups: [
        { key: TELEMETRY_KEYS.url, value: `https://${SIMULATED_WORKER}.internal/checkout` },
        { key: TELEMETRY_KEYS.status, value: 500 },
        { key: TELEMETRY_KEYS.version, value: bad },
      ],
    });
    expect(fake.calls).toBe(2);
  });

  it("leaves out events that lack a group-by key, as Workers Logs do", async () => {
    // The recorded Worker gets its requests through a service binding: the URL is set, the
    // request path isn't, so grouping by the path returns nothing.
    const fake = client(3, 6);
    const byPath = logs(TELEMETRY_QUERY_IDS.paths, 0, 2);
    byPath.chartType = "aggregate";
    byPath.parameters.groupBys = [
      { type: "string", value: "$workers.event.request.path" },
      { type: "number", value: TELEMETRY_KEYS.status },
    ];
    const response = await fake.telemetry<TelemetryQueryResponse>("query", byPath);
    expect(response.result.calculations![0]!.aggregates).toEqual([]);
  });

  it("time-shifts raw exception samples into the fault window", async () => {
    const body = { ...logs(TELEMETRY_QUERY_IDS.exceptions, -2, 4), view: "events" as const, limit: 2 };
    const { result } = await client(1).telemetry<TelemetryQueryResponse>("query", body);
    expect(result.events).toMatchObject({
      count: 2,
      events: [1, 0].map((offset) => ({
        timestamp: at(offset),
        $metadata: { service: SIMULATED_WORKER, error: "payment provider timed out after 2000 ms" },
        $workers: { scriptVersion: { id: bad }, outcome: "exception" },
      })),
    });
  });

  it("returns a v4 deployment and version history with the PR #48 tag", async () => {
    const fake = client(5);
    const { result } = await fake.get<DeploymentsResponse>(`${script}/deployments`, { since: iso(-1440), until: iso(6) });
    expect(result.deployments).toHaveLength(2);
    expect(result.deployments[1]).toMatchObject({
      created_on: iso(-2),
      annotations: {
        "workers/tag": "9c4e7b2",
        "workers/message": "checkout: lower payment provider timeout to 2s (#48)",
      },
      versions: [{ version_id: bad, percentage: 100 }],
    });
    expect(result.deployments[1]).not.toHaveProperty("offsetMin");
    expect(bad.startsWith("7f3a9c1")).toBe(true);
    const versions = await fake.get<VersionsResponse>(`${script}/versions`);
    expect(versions.result.items.map(({ number, metadata }) => [number, metadata.created_on])).toEqual([
      [42, iso(-2)], [41, iso(-1560)],
    ]);
    const detail = await fake.get<VersionDetail>(`${script}/versions/${bad}`);
    expect(detail.result).toEqual(versions.result.items[0]);
  });

  it("time-shifts and pages audit entries, with an exclusive before bound", async () => {
    const fake = client();
    const query = { since: iso(-300), before: iso(-12), direction: "desc", limit: 2 };
    const first = await fake.get<AuditLogResponse>("/logs/audit", query);
    expect(first.result.map(({ action }) => action.time)).toEqual([iso(-30), iso(-240)]);
    const next = await fake.get<AuditLogResponse>("/logs/audit", { ...query, cursor: first.result_info?.cursor });
    expect(next.result.map(({ action }) => action.time)).toEqual([iso(-300)]);
    expect(next.result_info?.cursor).toBeUndefined();
  });
});
