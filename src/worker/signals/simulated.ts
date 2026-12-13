import type { Incident } from "../../shared/incident";
import fixtureJson from "./fixtures/checkout-5xx.json";
import { ONSET } from "./onset";
import { CloudflareError, GRAPHQL_OPERATIONS, TELEMETRY_KEYS, TELEMETRY_QUERY_IDS } from "./types";
import type {
  ApiEnvelope,
  AuditEntry,
  AuditLogResponse,
  CloudflareClient,
  CloudflareFixture,
  CloudflareQuery,
  Deployment,
  DeploymentsResponse,
  FixtureMinute,
  GraphQLOperation,
  GraphQLVariables,
  InvocationRow,
  ScopeData,
  SeriesData,
  TelemetryAggregate,
  TelemetryBody,
  TelemetryCalculation,
  TelemetryEndpoint,
  TelemetryEvent,
  TelemetryGroup,
  TelemetryQueryBody,
  TelemetryQueryResponse,
  VersionDetail,
  VersionsResponse,
  WorkerVersion,
} from "./types";

const handMade = fixtureJson as CloudflareFixture;
const MINUTE = 60_000;
const ROLLBACK_ID = "41bac000-0000-4000-8000-000000000041";

/** The Worker the stand-in covers. */
export const SIMULATED_WORKER = "acme-checkout";

const SCRIPT = `/workers/scripts/${SIMULATED_WORKER}`;

type TimedMinute = { at: number; row: FixtureMinute };
type LogRow = FixtureMinute["logs"][number];

/**
 * Keep the initial anchor when metrics or a person later move the start. The fault starts four
 * whole minutes before the start; with the check's `now`, no later than the first read can call an
 * onset (LAG_MIN + RUN_MIN minutes back), so a report with no time, or the current minute, finds it.
 */
export function simulatedFaultAt(incident: Pick<Incident, "startedAt" | "metrics">, now?: Date): string {
  if (incident.metrics?.simulatedFaultAt) return incident.metrics.simulatedFaultAt;
  const anchor = Math.floor(Date.parse(incident.startedAt) / MINUTE) * MINUTE - 4 * MINUTE;
  const readable = now ? Math.floor(now.getTime() / MINUTE) * MINUTE - (ONSET.LAG_MIN + ONSET.RUN_MIN) * MINUTE : anchor;
  return iso(Math.min(anchor, readable));
}

/** Replay raw API responses at the incident's fault time, capped at the supplied clock. */
export function simulatedCloudflare(
  options: { faultAt: string; rollbackAt?: string; now: number; fixture?: CloudflareFixture },
): CloudflareClient {
  const fixture = options.fixture ?? handMade;
  const anchor = Date.parse(options.faultAt);
  const fault = anchor + fixture.faultOffsetMin * MINUTE;
  const rollback = Date.parse(options.rollbackAt ?? "");
  const rolledBack = rollback > fault && rollback <= options.now;
  const recovery = rolledBack ? Math.ceil(rollback / MINUTE) * MINUTE + MINUTE : Infinity;
  let calls = 0;

  function minutes(from: number, to: number): TimedMinute[] {
    const rows: TimedMinute[] = [];
    if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(fault)) return rows;
    const end = Math.min(to, options.now);
    for (let at = Math.ceil(from / MINUTE) * MINUTE; at < end; at += MINUTE) {
      const { baseline, fault: elevated, recovered } = fixture.segments;
      const segment = at < fault ? baseline : at < recovery ? elevated : recovered;
      const start = at >= recovery ? recovery : fault;
      const index = Math.floor((at - start) / MINUTE) % segment.length;
      const row = segment[(index + segment.length) % segment.length];
      if (row) rows.push({ at, row });
    }
    return rows;
  }

  function queryLogs(body: TelemetryQueryBody): TelemetryQueryResponse {
    const { from, to } = body.timeframe;
    const workerMatches = matchesWorker(body.parameters.filters);
    const rows = workerMatches ? minutes(from, to) : [];
    const run = { id: body.queryId, ...(body.granularity !== undefined ? { granularity: body.granularity } : {}) };
    switch (body.queryId) {
      case TELEMETRY_QUERY_IDS.series:
      case TELEMETRY_QUERY_IDS.paths:
      case TELEMETRY_QUERY_IDS.statuses:
        return envelope({ run, calculations: [calculateLogs(body, rows, fixture)] });
      case TELEMETRY_QUERY_IDS.exceptions: {
        const events: TelemetryEvent[] = [];
        const samples = fixture.exceptions;
        const limit = body.limit ?? 20;
        for (let index = rows.length - 1; samples.length && index >= 0 && events.length < limit; index--) {
          const at = rows[index]!.at;
          if (at >= fault && at < recovery) {
            const sample = samples[Math.floor((at - fault) / MINUTE) % samples.length]!;
            events.push({ ...sample, timestamp: at });
          }
        }
        return envelope({ run, events: { count: events.length, events } });
      }
    }
  }

  function readDeployments(query: CloudflareQuery): DeploymentsResponse {
    const deployments: Deployment[] = fixture.deployments.map(({ offsetMin, ...deployment }) => ({
      ...deployment,
      created_on: iso(anchor + offsetMin * MINUTE),
    }));
    if (rolledBack) deployments.push({
      id: ROLLBACK_ID,
      created_on: iso(rollback),
      source: "wrangler",
      strategy: "percentage",
      versions: [{ version_id: fixture.versions.good.id, percentage: 100 }],
    });
    const matching = deployments.filter(({ created_on }) => inRange(created_on, query, "until", options.now))
      .sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on));
    const { items, info } = numberedPage(matching, query);
    return { ...envelope({ deployments: items }), result_info: info };
  }

  function readVersions(query: CloudflareQuery): VersionsResponse {
    const versions = availableVersions(fixture, anchor, options.now);
    const { items, info } = numberedPage(versions, query);
    return { ...envelope({ items }), result_info: info };
  }

  function readAudit(query: CloudflareQuery): AuditLogResponse {
    const entries: AuditEntry[] = fixture.audit.map(({ offsetMin, ...entry }) => ({
      ...entry,
      action: { ...entry.action, time: iso(anchor + offsetMin * MINUTE) },
    }));
    const direction = query.direction === "asc" ? 1 : -1;
    const matching = entries.filter(({ action }) => inRange(action.time, query, "before", options.now) && action.type !== query["action_type.not"])
      .sort((a, b) => direction * (Date.parse(a.action.time) - Date.parse(b.action.time)));
    const start = positiveInteger(query.cursor, 0);
    const items = matching.slice(start, start + positiveInteger(query.limit, 500));
    const end = start + items.length;
    return {
      ...envelope(items),
      result_info: { count: items.length, ...(end < matching.length ? { cursor: String(end) } : {}) },
    };
  }

  return {
    accountId: "",
    simulated: true,
    get calls() { return calls; },

    async graphql<T>(operation: GraphQLOperation, _query: string, variables: GraphQLVariables): Promise<T> {
      calls++;
      const rows = variables.script === SIMULATED_WORKER ? minutes(Date.parse(variables.start), Date.parse(variables.end)) : [];
      return operations[operation](rows, fixture) as T;
    },

    async get<T>(path: string, query: CloudflareQuery = {}): Promise<T> {
      calls++;
      if (path === `${SCRIPT}/deployments`) return readDeployments(query) as T;
      if (path === `${SCRIPT}/versions`) return readVersions(query) as T;
      if (path === "/logs/audit") return readAudit(query) as T;
      if (path.startsWith(`${SCRIPT}/versions/`)) {
        const id = path.slice(`${SCRIPT}/versions/`.length);
        const version = availableVersions(fixture, anchor, options.now).find((item) => item.id === id);
        if (version) {
          const detail: VersionDetail = envelope(version);
          return detail as T;
        }
      }
      throw new CloudflareError("not_found", "No simulated Cloudflare data for that request.", { status: 404 });
    },

    async telemetry<T>(endpoint: TelemetryEndpoint, body: TelemetryBody): Promise<T> {
      calls++;
      if (endpoint === "query" && "queryId" in body) return queryLogs(body) as T;
      throw new CloudflareError("bad_response", "Unsupported simulated Workers Logs request.");
    },
  };
}

const operations = {
  [GRAPHQL_OPERATIONS.series]: seriesData,
  [GRAPHQL_OPERATIONS.scope]: scopeData,
};

function seriesData(rows: TimedMinute[]): SeriesData {
  const workersInvocationsAdaptive = rows.map(({ at, row }): InvocationRow => ({
    ...structuredClone(row.graphql),
    dimensions: { datetimeMinute: iso(at), datetime: iso(at) },
  }));
  return { viewer: { accounts: [{ workersInvocationsAdaptive }] } };
}

function scopeData(rows: TimedMinute[], fixture: CloudflareFixture): ScopeData {
  const versions = new Map<string, InvocationRow>();
  const colos = new Map<string, InvocationRow>();
  const statuses = new Map<string, InvocationRow>();
  const overall = new Map<string, InvocationRow>();
  for (const { row } of rows) {
    const { sum, quantiles } = row.graphql;
    const scriptVersion = fixture.versions[row.versionKey].id;
    addInvocation(versions, scriptVersion, { sum, quantiles, dimensions: { scriptVersion } });
    addInvocation(overall, "", { sum, quantiles, dimensions: {} });
    for (const { colo, requests, errors } of row.colos) {
      addInvocation(colos, colo, { sum: { requests, errors }, dimensions: { coloCode: colo } });
    }
    if (sum.requests > sum.errors) {
      addInvocation(statuses, "success", {
        sum: { requests: sum.requests - sum.errors, errors: 0 },
        dimensions: { status: "success" },
      });
    }
    if (sum.errors > 0) {
      addInvocation(statuses, "scriptThrewException", {
        sum: { requests: sum.errors, errors: sum.errors },
        dimensions: { status: "scriptThrewException" },
      });
    }
  }
  // The ungrouped node answers only its quantiles, and no row when the window had no traffic.
  const latency = [...overall.values()].map(({ quantiles }) => (quantiles ? { quantiles } : {}));
  return {
    viewer: {
      accounts: [{
        byVersion: [...versions.values()],
        byColo: [...colos.values()],
        byStatus: [...statuses.values()],
        overall: latency,
      }],
    },
  };
}

/** Sum matching groups and retain the highest recorded minute quantiles in each group. */
function addInvocation(groups: Map<string, InvocationRow>, key: string, next: InvocationRow): void {
  const row = groups.get(key);
  if (!row) {
    groups.set(key, structuredClone(next));
    return;
  }
  row.sum.requests += next.sum.requests;
  row.sum.errors += next.sum.errors;
  if (next.sum.subrequests !== undefined) row.sum.subrequests = (row.sum.subrequests ?? 0) + next.sum.subrequests;
  if (next.quantiles) {
    const quantiles = row.quantiles ??= {};
    for (const key of ["cpuTimeP50", "cpuTimeP99", "wallTimeP50", "wallTimeP99"] as const) {
      const value = next.quantiles[key];
      if (value !== undefined) quantiles[key] = Math.max(quantiles[key] ?? value, value);
    }
  }
}

/**
 * Workers Logs groups and totals use exactly the keys in the query, and leave out every event
 * that lacks one of them.
 */
function calculateLogs(body: TelemetryQueryBody, rows: TimedMinute[], fixture: CloudflareFixture): TelemetryCalculation {
  const total = new Map<string, TelemetryAggregate>();
  const groupBys = body.parameters.groupBys ?? [];
  const series = rows.map(({ at, row }) => {
    const minute = new Map<string, TelemetryAggregate>();
    for (const log of row.logs) {
      const values = logValues(row, log, fixture);
      if (groupBys.some(({ value }) => values[value] === undefined)) continue;
      const groups = groupBys.map(({ value }): TelemetryGroup => ({ key: value, value: values[value]! }));
      const key = JSON.stringify(groups);
      addLogs(total, key, groups, log.count);
      addLogs(minute, key, groups, log.count);
    }
    return { time: at, data: [...minute.values()] };
  });
  return {
    calculation: "count",
    alias: body.parameters.calculations?.[0]?.alias ?? "requests",
    aggregates: body.chartType === "timeseries" ? [] : [...total.values()].slice(0, body.limit),
    series: body.chartType === "aggregate" ? [] : series,
  };
}

function addLogs(map: Map<string, TelemetryAggregate>, key: string, groups: TelemetryGroup[], count: number): void {
  const item = map.get(key);
  if (item) {
    item.count += count;
    item.value += count;
  } else {
    map.set(key, { count, value: count, sampleInterval: 1, groups });
  }
}

/**
 * A recorded row's keys. The recorded Worker gets its requests through a service binding, so, as
 * in its Workers Logs, the request URL is set and the request path isn't.
 */
function logValues(row: FixtureMinute, log: LogRow, fixture: CloudflareFixture): Record<string, string | number | undefined> {
  const sample = log.outcome !== "ok" && row.versionKey === "bad" ? fixture.exceptions[0]?.$metadata : undefined;
  return {
    [TELEMETRY_KEYS.service]: SIMULATED_WORKER,
    [TELEMETRY_KEYS.outcome]: log.outcome,
    [TELEMETRY_KEYS.status]: log.status,
    [TELEMETRY_KEYS.url]: log.path.startsWith("/") ? `https://${SIMULATED_WORKER}.internal${log.path}` : undefined,
    [TELEMETRY_KEYS.version]: fixture.versions[row.versionKey].id,
    [TELEMETRY_KEYS.message]: sample?.message ?? "",
    [TELEMETRY_KEYS.error]: sample?.error ?? "",
  };
}

function matchesWorker(filters: TelemetryQueryBody["parameters"]["filters"]): boolean {
  return filters.every((filter) =>
    !("key" in filter) || filter.key !== TELEMETRY_KEYS.service || filter.operation !== "eq" || filter.value === SIMULATED_WORKER,
  );
}

function availableVersions(fixture: CloudflareFixture, anchor: number, now: number): WorkerVersion[] {
  return Object.values(fixture.versions)
    .filter(({ offsetMin }) => anchor + offsetMin * MINUTE <= now)
    .map(({ offsetMin, ...version }) => {
      const created_on = iso(anchor + offsetMin * MINUTE);
      return { ...version, metadata: { ...version.metadata, created_on, ...(version.metadata.modified_on ? { modified_on: created_on } : {}) } };
    }).sort((a, b) => b.number - a.number);
}

function numberedPage<T>(all: T[], query: CloudflareQuery) {
  const per_page = positiveInteger(query.per_page, 100);
  const page = positiveInteger(query.page, 1);
  const start = (page - 1) * per_page;
  const items = all.slice(start, start + per_page);
  return { items, info: { page, per_page, count: items.length, total_count: all.length, total_pages: Math.ceil(all.length / per_page) } };
}

function inRange(isoTime: string, query: CloudflareQuery, endKey: "until" | "before", now: number): boolean {
  const at = Date.parse(isoTime);
  const since = typeof query.since === "string" ? Date.parse(query.since) : -Infinity;
  const end = typeof query[endKey] === "string" ? Date.parse(query[endKey]) : Infinity;
  return at <= now && at >= since && (endKey === "before" ? at < end : at <= end);
}

function envelope<T>(result: T): ApiEnvelope<T> {
  return { success: true, errors: [], messages: [], result: structuredClone(result) };
}

function positiveInteger(value: string | number | undefined, fallback: number): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function iso(time: number): string {
  return new Date(time).toISOString();
}
