/**
 * Cloudflare signals (#19): the contracts between the metrics watch's modules. The Worker reads
 * Cloudflare's APIs directly with a read-only token (no MCP client): per-minute requests and
 * errors from GraphQL Workers analytics, paths, HTTP statuses and exceptions from Workers Logs,
 * and the Worker's deployments and the account's audit log for recent changes. Code finds the
 * onset, the recovery and the impact; the model only quotes the numbers. See "Root-cause help"
 * in docs/DESIGN.md.
 *
 * The raw response types below follow Cloudflare's API reference as read on 2026-12-06. Fields
 * marked unverified weren't confirmed on a real account; the parsers treat every field as possibly
 * missing, and `npm run check:cloudflare` reports what the schema refused.
 */

// ---------------------------------------------------------------------------------------------
// What the parsers produce

/** One minute of a Worker's traffic. */
export type MinuteBucket = {
  /** The minute's start, ISO in UTC with zero seconds, e.g. "2026-12-06T14:01:00.000Z". */
  minute: string;
  requests: number;
  /**
   * Failed requests: invocation errors (exceptions, exceeded resources) from GraphQL, or from
   * Workers Logs an outcome other than "ok", "canceled" or "responseStreamDisconnected" (a client
   * disconnecting, which GraphQL counts as success) or a response status of 500 or more.
   */
  failed: number;
};

/** A Worker's per-minute series over [from, to), dense once it has been through fillMinutes. */
export type MetricSeries = {
  worker: string;
  /** "metrics" is GraphQL Workers analytics; "logs" is the Workers Logs fallback (1.2). */
  source: "metrics" | "logs";
  from: string;
  to: string;
  buckets: MinuteBucket[];
  /** The source said its numbers were sampled, so they are estimates. */
  sampled: boolean;
};

/** Requests and failures on one path, from Workers Logs. */
export type PathStat = { path: string; requests: number; failed: number };

/** Requests and failures on one Worker version: GraphQL `scriptVersion` or Logs `$workers.scriptVersion.id`. */
export type VersionStat = { id: string; number?: number; requests: number; failed: number };

/** Requests and failures at one Cloudflare location (GraphQL `coloCode`, unverified). */
export type LocationStat = { colo: string; requests: number; failed: number };

/**
 * Requests by outcome. From GraphQL ("metrics") it is the invocation status ("success",
 * "scriptThrewException", "exceededResources", "clientDisconnected", "internalError"), not an
 * HTTP code; from Workers Logs ("logs") it is the HTTP response status, e.g. "500".
 */
export type StatusStat = { status: string; requests: number; source: "metrics" | "logs" };

/**
 * A distinct exception message from Workers Logs. Untrusted: already redacted by redactLogText
 * (emails, IP addresses, UUIDs, tokens and keys, card numbers and runs of 6 or more digits) and
 * capped at 120 characters, and
 * labelled "from Workers Logs" wherever it is shown. At most 3 are kept.
 */
export type ExceptionSample = { message: string; count: number; versionId?: string };

/**
 * Latency over the window, in milliseconds. The wall-time quantiles are unverified field names,
 * and the GraphQL quantiles' unit is unverified (likely microseconds): graphql.ts converts.
 */
export type LatencyStat = { cpuP50Ms?: number; cpuP99Ms?: number; wallP50Ms?: number; wallP99Ms?: number };

/** Where the failures are, over the incident window [from, to). */
export type Breakdown = {
  from: string;
  to: string;
  paths: PathStat[];
  versions: VersionStat[];
  locations: LocationStat[];
  statuses: StatusStat[];
  exceptions: ExceptionSample[];
  latency?: LatencyStat;
  /** What couldn't be read (see MissingPart); findings.ts names each one in the finding. */
  missing: string[];
};

/**
 * What graphql.ts and telemetry.ts can put in Breakdown.missing. findings.ts has a readable label
 * for each, so add one there with any new value.
 */
export type MissingPart = "versions" | "locations" | "statuses" | "latency" | "wall time" | "paths" | "exceptions";

/** A pooled baseline: Σfailed ÷ Σrequests over the active minutes in [i − 35, i − 5). */
export type Baseline = {
  rate: number;
  /** The median requests a minute over those minutes. */
  requestsPerMin: number;
};

/**
 * What findOnset found (1.3):
 * - `onset`: the first minute of the first run of RUN_MIN elevated active minutes at or after
 *   searchFrom, with the baseline held at that minute.
 * - `already_elevated`: no run, and the earliest MIN_BASELINE_ACTIVE active minutes pool at 2% or
 *   more. `at` is the earliest minute read; the start is not moved.
 * - `rising`: a run of fewer than RUN_MIN elevated active minutes still open at the end of the
 *   read: too few minutes to call it, so nothing is posted and the watch reads again soon.
 * - `no_spike`: no run. The finding states the baseline (null when unknown) and the highest minute.
 * - `no_data`: no active minutes at all.
 */
export type OnsetResult =
  | {
      kind: "onset";
      at: string;
      /** The onset minute's rate. */
      rate: number;
      baselineRate: number;
      baselineRequestsPerMin: number;
      /** The highest minute from the onset on. */
      peakRate: number;
      peakAt: string;
    }
  | { kind: "already_elevated"; at: string; rate: number }
  | { kind: "rising"; at: string; rate: number; baselineRate: number; count: number }
  | { kind: "no_spike"; baselineRate: number | null; peakRate: number; peakAt: string }
  | { kind: "no_data" };

export type OnsetFound = Extract<OnsetResult, { kind: "onset" }>;

/**
 * What findRecovery found: the first minute that starts RECOVERY_MIN consecutive active minutes
 * back at baseline with traffic at TRAFFIC_FLOOR or more of the baseline's, all older than the lag.
 * Traffic dropping to zero is never a recovery.
 */
export type RecoveryResult =
  | { kind: "recovered"; at: string; /** Pooled over the recovered run. */ rate: number }
  | { kind: "not_recovered"; reason: "elevated" | "low_traffic" | "pending" };

/** The impact over [from, to), as computeImpact counts it. */
export type ImpactResult = {
  failedRequests: number;
  requests: number;
  /** failed ÷ requests × 100, rounded to 1 decimal. */
  percentAffected: number;
  /** Whole minutes in the window. */
  minutes: number;
  from: string;
  to: string;
};

// ---------------------------------------------------------------------------------------------
// Where to read, and what a read returns

/** A real account, read with a read-only token. Only for CHANNELS_WORKSPACE's incidents. */
export type LiveCloudflareTarget = {
  source: "cloudflare";
  /** 32 hex characters. */
  accountId: string;
  /** CLOUDFLARE_READ_TOKEN; never CLOUDFLARE_API_TOKEN, Wrangler's deploy token. */
  token: string;
  service: string;
  worker: string;
};

/** The recorded stand-in (simulated.ts); covers checkout only. */
export type SimulatedCloudflareTarget = { source: "simulated"; service: string; worker: string };

export type CloudflareTarget = LiveCloudflareTarget | SimulatedCloudflareTarget;

/**
 * Dashboard links for a Worker. `workers`, `logs` (the account's Observability page) and
 * `auditLog` are docs-confirmed; `metrics` and `deployments` are best-effort per-Worker links.
 * Simulated targets get the fixture file's url. No time-range parameter is confirmed, so texts
 * always name the Worker and the window.
 */
export type DashboardLinks = { metrics: string; logs: string; deployments: string; auditLog: string; workers: string };

/** A window to read for one Worker; ISO times. */
export type ReadWindow = { worker: string; from: string; to: string };

/** Everything one check read, before the reducer (applySignalsRead) decides what it changes. */
export type RawSignalsRead = {
  series: MetricSeries;
  breakdown: Breakdown;
  /** A deployment since the onset that put an older version back. */
  rollback?: { at: string; versionId: string; versionNumber?: number };
  readAt: string;
  /** Something wasn't read (a budget, a refused field, an unavailable endpoint); see notes. */
  partial: boolean;
  /** Short texts for the finding or the status line, e.g. "Workers Logs unavailable". */
  notes: string[];
};

// ---------------------------------------------------------------------------------------------
// The client (cloudflare-api.ts is the only HTTP client; simulated.ts is a fake one)

/** GraphQL operation names. Each query is `query <name>(...)`; the fake client answers by name. */
export const GRAPHQL_OPERATIONS = { series: "IncidentGuideSeries", scope: "IncidentGuideScope" } as const;
export type GraphQLOperation = (typeof GRAPHQL_OPERATIONS)[keyof typeof GRAPHQL_OPERATIONS];

/**
 * Both operations' variables: `query IncidentGuideSeries($accountTag: string!, $script: string!,
 * $start: Time!, $end: Time!)`, with `start` inclusive and `end` exclusive (ISO).
 */
export type GraphQLVariables = { accountTag: string; script: string; start: string; end: string };

/**
 * The optional GraphQL fields the schema accepted (1.2). The client first sends them all. When
 * the errors name unknown optional fields it retries once without just those, which then stay off
 * for the isolate's life. When they name no field (the cause may not be the schema) it retries
 * once with the documented set (`datetime`, `sum`, `cpuTimeP50/P99`) for that read only, except
 * that the series keeps `datetimeMinute`. Without `datetimeMinute` it buckets by minute itself.
 * `sampleInterval` is the series' `avg { sampleInterval }`, which says a row was sampled.
 */
export type GraphQLFeatures = {
  datetimeMinute: boolean;
  scriptVersion: boolean;
  coloCode: boolean;
  wallTime: boolean;
  sampleInterval: boolean;
};

/** Workers Logs query ids. Each ad-hoc query sends its parameters inline; the fake client answers by id. */
export const TELEMETRY_QUERY_IDS = {
  series: "incident-guide-series",
  paths: "incident-guide-paths",
  statuses: "incident-guide-statuses",
  exceptions: "incident-guide-exceptions",
} as const;
export type TelemetryQueryId = (typeof TELEMETRY_QUERY_IDS)[keyof typeof TELEMETRY_QUERY_IDS];

/**
 * The Workers Logs keys the queries filter and group on. Only `$metadata.service`, the request
 * path, the response status and `$metadata.message` appear in Cloudflare's examples; the version
 * key and the outcome values are unverified (check:cloudflare looks them up through /keys).
 * Calculations queries have one calculation, `count` aliased "requests". A calculations query
 * leaves out every event that lacks one of its group-by keys. The fake client (simulated.ts) does
 * the same, and answers with groups for exactly the `groupBys` its body names, from any of these
 * keys, so it doesn't fix which keys telemetry.ts groups on.
 */
export const TELEMETRY_KEYS = {
  service: "$metadata.service",
  /** The event type: "cf-worker-event" for an invocation log; console.log lines have another value. */
  type: "$metadata.type",
  error: "$metadata.error",
  message: "$metadata.message",
  /**
   * The request's full URL. Paths come from it, not from `$workers.event.request.path`, which a
   * request through a service binding doesn't have (seen on acme-checkout, #19).
   */
  url: "$workers.event.request.url",
  /** 0 for a request that threw, as seen on acme-checkout. */
  status: "$workers.event.response.status",
  outcome: "$workers.outcome",
  version: "$workers.scriptVersion.id",
} as const;

export type TelemetryEndpoint = "query" | "keys" | "values";

/** Query values for a GET; undefined ones are left out. */
export type CloudflareQuery = Record<string, string | number | undefined>;

/**
 * Read-only access to one account, within a budget of calls and a deadline. Every request is on
 * an allow-list (GET deployments, versions, a version, the audit log; POST /graphql with a body
 * starting `query`; POST the three telemetry reads, a query only as a dry run), never follows a redirect, and times out
 * after 8 s. Failures are CloudflareErrors.
 */
export interface CloudflareClient {
  readonly accountId: string;
  /** The recorded stand-in, not a real account. */
  readonly simulated: boolean;
  /** Requests made so far. */
  readonly calls: number;
  /**
   * The longest pause, in seconds, that a rate-limited request asked for (HTTP 429 Retry-After),
   * kept even when the caller caught the error and read on without that part.
   */
  readonly retryAfter?: number;
  /**
   * GET `path` under /accounts/{accountId}, e.g. "/workers/scripts/acme-checkout/deployments".
   * Resolves to the parsed body (a v4 envelope such as DeploymentsResponse).
   */
  get<T>(path: string, query?: CloudflareQuery): Promise<T>;
  /** POST /graphql. Resolves to `data`; a response with `errors` rejects with kind "query", naming the fields. */
  graphql<T>(operation: GraphQLOperation, query: string, variables: GraphQLVariables): Promise<T>;
  /** POST /accounts/{accountId}/workers/observability/telemetry/{endpoint}. Resolves to the parsed body. */
  telemetry<T>(endpoint: TelemetryEndpoint, body: TelemetryBody): Promise<T>;
}

export type CloudflareErrorKind =
  | "rate_limited"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "timeout"
  | "budget"
  | "http"
  | "bad_response"
  | "query";

/**
 * Why a Cloudflare read failed. Its message is written for people and never holds the token, the
 * request headers or the response body. Status mapping: 429 rate_limited (with retryAfter), 401
 * unauthorized, 403 forbidden, 404 not_found, a spent budget `budget`, an abort `timeout`, a
 * GraphQL `errors` array `query`.
 */
export class CloudflareError extends Error {
  readonly kind: CloudflareErrorKind;
  readonly status?: number;
  /** Seconds to wait, from the retry-after header, for rate_limited. */
  readonly retryAfter?: number;
  /**
   * For kind "query": the field names the GraphQL errors named (the message names them too), so
   * graphql.ts can tell an unknown optional field (degrade and retry once) from any other error.
   */
  readonly fields?: readonly string[];

  constructor(
    kind: CloudflareErrorKind,
    message: string,
    options: { status?: number; retryAfter?: number; fields?: readonly string[] } = {},
  ) {
    super(message);
    this.name = "CloudflareError";
    this.kind = kind;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfter !== undefined) this.retryAfter = options.retryAfter;
    if (options.fields !== undefined) this.fields = options.fields;
  }
}

// ---------------------------------------------------------------------------------------------
// Raw response shapes: GraphQL Workers analytics

export type GraphQLErrorItem = {
  message: string;
  path?: (string | number)[];
  extensions?: { code?: string; timestamp?: string };
};

/** The /graphql body. A success has `errors: null`; one bad field fails the whole query. */
export type GraphQLResponse<T> = { data: T | null; errors: GraphQLErrorItem[] | null };

/**
 * One row of `workersInvocationsAdaptive` (account scope, filtered on `scriptName`). `errors`
 * counts invocations that failed (exceptions, exceeded resources), not HTTP 5xx. Which fields
 * appear depends on the query and on GraphQLFeatures.
 */
export type InvocationRow = {
  sum: { requests: number; errors: number; subrequests?: number };
  /** cpuTimeP50/P99 are documented; the wall-time names are unverified. */
  quantiles?: { cpuTimeP50?: number; cpuTimeP99?: number; wallTimeP50?: number; wallTimeP99?: number };
  /** Asked for by the series (GraphQLFeatures.sampleInterval); above 1 means the row was sampled. */
  avg?: { sampleInterval?: number };
  dimensions: {
    /** Documented. Used, and bucketed by minute in code, when datetimeMinute is refused. */
    datetime?: string;
    /** Unverified. */
    datetimeMinute?: string;
    scriptName?: string;
    /** Unverified: the Worker version's id. */
    scriptVersion?: string;
    /** Unverified. */
    coloCode?: string;
    /** The invocation status, e.g. "success" or "scriptThrewException"; not an HTTP code. */
    status?: string;
  };
};

/** `data` of IncidentGuideSeries: one account, one node, rows ordered by `datetimeMinute_ASC`. */
export type SeriesData = { viewer: { accounts: { workersInvocationsAdaptive?: InvocationRow[] }[] } };

/**
 * `data` of IncidentGuideScope: one account, with aliased nodes over the whole window, grouped by
 * `scriptVersion`, `coloCode` and `status`, and `overall`, one ungrouped row whose quantiles are
 * the window's latency. A node is left out when its field was refused.
 */
export type ScopeData = {
  viewer: {
    accounts: {
      byVersion?: InvocationRow[];
      byColo?: InvocationRow[];
      byStatus?: InvocationRow[];
      overall?: Pick<InvocationRow, "quantiles">[];
    }[];
  };
};

// ---------------------------------------------------------------------------------------------
// Raw response shapes: the v4 REST envelope

export type ApiMessage = { code: number; message: string };

/** Paging: page and per_page for deployments and versions, a cursor for the audit log. */
export type ResultInfo = {
  count?: number;
  page?: number;
  per_page?: number;
  total_count?: number;
  total_pages?: number;
  cursor?: string;
};

export type ApiEnvelope<R> = {
  success: boolean;
  errors: ApiMessage[];
  messages: ApiMessage[];
  result: R;
  result_info?: ResultInfo;
};

// ---------------------------------------------------------------------------------------------
// Raw response shapes: Workers Logs (telemetry)

export type TelemetryValueType = "string" | "number" | "boolean";

export type TelemetryFilter = {
  key: string;
  operation:
    | "eq"
    | "neq"
    | "gt"
    | "gte"
    | "lt"
    | "lte"
    | "includes"
    | "not_includes"
    | "starts_with"
    | "ends_with"
    | "regex"
    | "exists"
    | "is_null"
    | "in"
    | "not_in";
  /** Must match the field's real type, or the query errors or finds nothing. */
  type: TelemetryValueType;
  value?: string | number | boolean;
};

export type TelemetryFilterGroup = {
  kind: "group";
  filterCombination: "and" | "or";
  filters: (TelemetryFilter | TelemetryFilterGroup)[];
};

/** The body of POST …/telemetry/query. `$metadata.service eq <worker>` is always the first filter. */
export type TelemetryQueryBody = {
  queryId: TelemetryQueryId;
  /**
   * Always true: Cloudflare then runs the query without persisting the run or its results on the
   * account, so the Guide's reads change nothing there. cloudflare-api.ts refuses a query without it.
   */
  dry?: boolean;
  /** Unix milliseconds, from < to; at most 7 days. */
  timeframe: { from: number; to: number };
  view: "calculations" | "events";
  /** Group-by rows (calculations) or events (events); at most 2000. */
  limit?: number;
  /** The number of time buckets (calculations only): the minutes in the window, for per-minute buckets. */
  granularity?: number;
  chartType?: "timeseries_and_aggregate" | "timeseries" | "aggregate" | "distribution";
  parameters: {
    datasets?: string[];
    filters: (TelemetryFilter | TelemetryFilterGroup)[];
    filterCombination?: "and" | "or";
    calculations?: { operator: string; key?: string; keyType?: TelemetryValueType; alias?: string }[];
    groupBys?: { type: TelemetryValueType; value: string }[];
    orderBy?: { value: string; order: "asc" | "desc" };
  };
};

/** The body of POST …/telemetry/keys; every field is optional. */
export type TelemetryKeysBody = {
  datasets?: string[];
  filters?: (TelemetryFilter | TelemetryFilterGroup)[];
  from?: number;
  to?: number;
  keyNeedle?: { value: string; isRegex?: boolean; matchCase?: boolean };
  limit?: number;
};

/** The body of POST …/telemetry/values. */
export type TelemetryValuesBody = {
  key: string;
  type: TelemetryValueType;
  datasets?: string[];
  timeframe: { from: number; to: number };
  filters?: (TelemetryFilter | TelemetryFilterGroup)[];
  limit?: number;
};

export type TelemetryBody = TelemetryQueryBody | TelemetryKeysBody | TelemetryValuesBody;

export type TelemetryGroup = { key: string; value: string | number | boolean };

/**
 * One aggregate. `count` is the estimated number of matching events; `sampleInterval` above 1
 * means sampled. Whether `value` is already scaled by sampling is unverified.
 */
export type TelemetryAggregate = { count: number; sampleInterval: number; value: number; groups?: TelemetryGroup[] };

export type TelemetryCalculation = {
  calculation: string;
  alias?: string;
  aggregates: TelemetryAggregate[];
  /** One entry per time bucket. `time`'s format is unverified (ISO or epoch ms): parse both. */
  series: { time: string | number; data: (TelemetryAggregate & { firstSeen?: string; lastSeen?: string })[] }[];
};

/** One Workers Logs event (view "events"). Only the fields the Guide reads are typed. */
export type TelemetryEvent = {
  /** Epoch milliseconds. */
  timestamp: number;
  dataset?: string;
  $metadata: {
    id: string;
    service?: string;
    error?: string;
    message?: string;
    statusCode?: number;
    level?: string;
  };
  $workers?: {
    scriptName?: string;
    scriptVersion?: { id?: string; message?: string; tag?: string };
    /** e.g. "ok" or "exception" (values unverified). */
    outcome?: string;
    event?: { request?: { url?: string; path?: string; method?: string }; response?: { status?: number } };
  };
};

export type TelemetryQueryResponse = ApiEnvelope<{
  run?: { id: string; granularity?: number; dry?: boolean };
  statistics?: { bytes_read: number; elapsed: number; rows_read: number; abr_level?: number };
  /** view "calculations". */
  calculations?: TelemetryCalculation[];
  /** view "events". */
  events?: { count: number; events: TelemetryEvent[]; fields?: { key: string; type: string }[] };
}>;

export type TelemetryKeysResponse = ApiEnvelope<{ key: string; lastSeenAt: number; type: TelemetryValueType }[]>;

export type TelemetryValuesResponse = ApiEnvelope<{ dataset: string; key: string; type: TelemetryValueType; value: string | number | boolean }[]>;

// ---------------------------------------------------------------------------------------------
// Raw response shapes: deployments, versions and the audit log

/**
 * Annotations a deployment or version may carry. `workers/message` is documented on deployments;
 * `workers/tag`, and any of them on versions, are unverified. A rollback's `workers/triggered_by`
 * value is unverified, so a rollback is found by version numbers, not annotations.
 */
export type WorkerAnnotations = {
  "workers/message"?: string;
  "workers/tag"?: string;
  "workers/triggered_by"?: string;
};

/**
 * One deployment: what share of traffic each version gets. A rollback is a new deployment at 100%
 * to an older version. `author_email` is left out on purpose: it is never read (privacy).
 */
export type Deployment = {
  id: string;
  created_on: string;
  /** e.g. "wrangler", "dash" or "api". */
  source: string;
  strategy: string;
  /** Percentages sum to 100. */
  versions: { version_id: string; percentage: number }[];
  annotations?: WorkerAnnotations;
};

/** GET …/workers/scripts/{w}/deployments?since&until&per_page (the order is unverified: sort by created_on). */
export type DeploymentsResponse = ApiEnvelope<{ deployments: Deployment[] }>;

/** One version. `metadata.author_email` and `author_id` are left out on purpose (privacy). */
export type WorkerVersion = {
  id: string;
  /** Sequential version number. */
  number: number;
  metadata: {
    created_on: string;
    modified_on?: string;
    /** e.g. "wrangler", "dash", "api", "workersci" (Workers Builds). */
    source?: string;
    hasPreview?: boolean;
  };
  /** Unverified on versions. */
  annotations?: WorkerAnnotations;
};

/** GET …/workers/scripts/{w}/versions?per_page. */
export type VersionsResponse = ApiEnvelope<{ items: WorkerVersion[] }>;

/** GET …/workers/scripts/{w}/versions/{id}: one version, with its resources. */
export type VersionDetail = ApiEnvelope<
  WorkerVersion & {
    resources?: {
      bindings?: unknown[];
      script?: { etag?: string; handlers?: string[]; last_deployed_from?: string };
      script_runtime?: { compatibility_date?: string; compatibility_flags?: string[]; usage_model?: string };
    };
  }
>;

/**
 * One audit-log entry (v2). The actor's email, IP address and token name, and the ray id, are
 * left out on purpose: they are never read (privacy). `resource.request` and `.response` are
 * untyped payloads and are never copied.
 */
export type AuditEntry = {
  id: string;
  action: {
    /** "create", "update", "delete" or "view" ("view" entries are dropped). */
    type: string;
    /** "success" for the entries kept. */
    result: string;
    time: string;
    description?: string;
  };
  actor?: { type?: string; context?: string };
  resource: { id?: string; product?: string; type?: string; scope?: string; request?: unknown; response?: unknown };
  raw?: { method?: string; status_code?: number; uri?: string };
  account?: { id?: string };
  zone?: { id?: string; name?: string };
};

/** GET /accounts/{a}/logs/audit?since&before&limit&direction; `result_info.cursor` pages on. */
export type AuditLogResponse = ApiEnvelope<AuditEntry[]>;

// ---------------------------------------------------------------------------------------------
// The recorded stand-in: fixtures/checkout-5xx.json (plan 1.9)

/**
 * A raw object placed in time by its offset in minutes from the fault's start (negative is
 * before it). Its own time fields (`created_on`, `metadata.created_on`, `action.time`) are
 * placeholders that the fake client overwrites from `offsetMin`.
 */
export type FixtureTimed<T> = T & { offsetMin: number };

/** One recorded minute, without its time: the fake client stamps it. */
export type FixtureMinute = {
  /** The minute's GraphQL numbers (`sum`, and `quantiles` when recorded), without dimensions. */
  graphql: Pick<InvocationRow, "sum" | "quantiles">;
  /** Which of `versions` served the minute. */
  versionKey: "good" | "bad";
  /** Workers Logs counts for the same requests, by path, HTTP status and outcome. */
  logs: { path: string; status: number; outcome: string; count: number }[];
  /** Requests and invocation errors by location (GraphQL `coloCode`). */
  colos: { colo: string; requests: number; errors: number }[];
};

/**
 * fixtures/checkout-5xx.json. Hand-written until #20, then written by `npm run record:cloudflare`
 * (scripts/record-cloudflare.mjs), and read by simulated.ts: both follow this shape. Segments are
 * stitched with the minute index modulo the segment's length.
 */
export type CloudflareFixture = {
  /** e.g. "hand-written in the APIs' response shapes until #20 records a run". */
  recorded: string;
  /** "acme-checkout". */
  worker: string;
  /** Minutes from faultAt to the first fault minute: 0, so the onset lands exactly at faultAt. */
  faultOffsetMin: number;
  /** The good version (41) and the bad one (42), raw as the versions list returns them. */
  versions: { good: FixtureTimed<WorkerVersion>; bad: FixtureTimed<WorkerVersion> };
  /** Raw deployments (version 41 at −26 h, version 42 at −2 min). The rollback is generated at rollbackAt. */
  deployments: FixtureTimed<Deployment>[];
  /** Raw audit entries: the decoys of plan 1.9. */
  audit: FixtureTimed<AuditEntry>[];
  segments: { baseline: FixtureMinute[]; fault: FixtureMinute[]; recovered: FixtureMinute[] };
  /** Raw Workers Logs events from the fault (view "events"); the fake client rewrites their timestamps. */
  exceptions: TelemetryEvent[];
};
