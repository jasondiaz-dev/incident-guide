import { describe, expect, it, vi } from "vitest";
import { cloudflareClient } from "./cloudflare-api";
import { redactLogText } from "./findings";
import { exceptionsBody, pathsBody, readLogScope, readLogSeries, seriesBody, statusesBody } from "./telemetry";
import { TELEMETRY_KEYS } from "./types";

vi.mock("./findings", () => ({
  redactLogText: vi.fn((text: string) => text.replace(/[\w.]+@example\.test/g, "[redacted]").slice(0, 120)),
}));

const window = { worker: "acme-checkout", from: "2026-12-06T14:00:00.000Z", to: "2026-12-06T14:03:00.000Z" };
const from = Date.parse(window.from);
const to = Date.parse(window.to);
const keys = TELEMETRY_KEYS;

function clientFor(...responses: Response[]) {
  const fetcher = vi.fn<typeof fetch>();
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
  return clientWith(fetcher);
}

function clientWith(fetcher: typeof fetch) {
  return cloudflareClient({
    source: "cloudflare", accountId: "a".repeat(32), token: "fake-read-token", worker: window.worker, service: "checkout",
  }, { maxCalls: 8, deadline: 30_000, now: () => 0, fetcher });
}

/** A client that answers each Workers Logs query by its id; a missing one gets a 403. */
function routed(answers: Partial<Record<"paths" | "statuses" | "exceptions", () => Response>>) {
  return clientWith(vi.fn<typeof fetch>(async (_url, init) => {
    const { queryId } = JSON.parse(String(init?.body)) as { queryId: string };
    const answer = answers[queryId.replace("incident-guide-", "") as keyof typeof answers];
    return answer ? answer() : new Response(null, { status: 403 });
  }));
}

/**
 * A client that answers calculations as Workers Logs do: grouped by exactly the keys a query asks
 * for, leaving out every event that lacks one of them.
 */
function workersLogs(logs: Array<{ count: number } & Record<string, string | number>>) {
  return clientWith(vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.view === "events") return envelope({ events: { events: [] } });
    const asked = (body.parameters.groupBys as Array<{ value: string }>).map(({ value }) => value);
    const grouped = new Map<string, ReturnType<typeof aggregate>>();
    for (const { count, ...values } of logs) {
      if (!asked.every((key) => key in values)) continue;
      const dimensions = Object.fromEntries(asked.map((key) => [key, values[key]!]));
      const key = JSON.stringify(dimensions);
      const row = grouped.get(key) ?? aggregate(0, dimensions);
      row.count += count;
      grouped.set(key, row);
    }
    const rows = [...grouped.values()];
    return calculation({ aggregates: rows, series: [{ time: from, data: rows }] });
  }));
}

function envelope(result: object): Response {
  return Response.json({ success: true, errors: [], messages: [], result });
}

function calculation(result: object): Response {
  return envelope({ calculations: [{ calculation: "COUNT", ...result }] });
}

function aggregate(count: number, dimensions: Record<string, string | number>, sampleInterval = 1) {
  return { count, sampleInterval, groups: Object.entries(dimensions).map(([key, value]) => ({ key, value })) };
}

function event(error?: string, versionId?: string, message?: string) {
  return {
    timestamp: from,
    $metadata: { id: "fake-event", error, message },
    $workers: { scriptVersion: { id: versionId } },
  };
}

describe("Workers Logs query bodies", () => {
  it("uses millisecond bounds and filters on the Worker first", () => {
    const series = seriesBody(window);
    const paths = pathsBody(window);
    const exceptions = exceptionsBody(window);
    for (const body of [series, paths, exceptions]) {
      expect(body.timeframe).toEqual({ from, to });
      expect(body.parameters.filters[0]).toEqual({ key: keys.service, operation: "eq", type: "string", value: window.worker });
      // A dry run: Cloudflare doesn't save the query's run or results on the account.
      expect(body.dry).toBe(true);
    }
    // Requests are invocation logs only, not every console.log line.
    for (const body of [series, paths]) {
      expect(body.parameters.filters[1]).toEqual({ key: keys.type, operation: "eq", type: "string", value: "cf-worker-event" });
    }
    expect(series).toMatchObject({ queryId: "incident-guide-series", dry: true, view: "calculations", granularity: 3 });
    expect(series.parameters.calculations).toEqual([{ operator: "count", alias: "requests" }]);
    expect(series.parameters.groupBys).toEqual([
      { type: "string", value: keys.outcome },
      { type: "number", value: keys.status },
    ]);
    expect(paths).toMatchObject({ queryId: "incident-guide-paths", dry: true, view: "calculations", chartType: "aggregate" });
    // By URL: a request through a service binding has no request path, and Workers Logs leave out
    // every event without a group-by key. The outcome too, so a path's failures follow the series'
    // rule (a thrown request has no HTTP status).
    expect(paths.parameters.groupBys).toEqual([
      { type: "string", value: keys.url },
      { type: "number", value: keys.status },
      { type: "string", value: keys.outcome },
    ]);
    expect(exceptions).toMatchObject({ queryId: "incident-guide-exceptions", dry: true, view: "events", limit: 20 });
    expect(exceptions.parameters.filters[1]).toEqual({ key: keys.error, operation: "exists", type: "string" });
  });
});

describe("Workers Logs response parsing", () => {
  it("counts a failed outcome or HTTP 5xx once and uses the estimated count without extrapolation", async () => {
    const client = clientFor(calculation({ series: [
      { time: "2026-12-06T14:01:25Z", data: [{ value: 8, groups: [{ key: keys.status, value: "503" }] }] },
      { time: from, data: [
        aggregate(12, { [keys.outcome]: "ok", [keys.status]: 200 }),
        aggregate(3, { [keys.outcome]: "ok", [keys.status]: 500 }),
        { ...aggregate(4, { [keys.outcome]: "exception", [keys.status]: 502 }, 2), value: 2 },
        aggregate(1, { [keys.outcome]: "exception" }),
        aggregate(100, {}),
        { groups: [{ key: keys.outcome, value: "ok" }] },
      ] },
      { time: to, data: [aggregate(15, { [keys.status]: 500 })] },
      { time: "bad timestamp", data: [] },
      { time: from + 120_000 },
      null,
    ] }));
    expect(await readLogSeries(client, window)).toEqual({
      ...window, source: "logs", sampled: true, buckets: [
        { minute: window.from, requests: 20, failed: 8 },
        { minute: "2026-12-06T14:01:00.000Z", requests: 8, failed: 8 },
      ],
    });
  });

  it("counts a client disconnect as success unless it ended with a 5xx, as GraphQL does", async () => {
    const client = clientFor(calculation({ series: [{ time: from, data: [
      aggregate(5, { [keys.outcome]: "canceled", [keys.status]: 200 }),
      aggregate(2, { [keys.outcome]: "responseStreamDisconnected" }),
      aggregate(3, { [keys.outcome]: "canceled", [keys.status]: 503 }),
      aggregate(1, { [keys.outcome]: "exceededCpu" }),
      aggregate(1, { [keys.outcome]: "somethingNew" }),
    ] }] }));
    expect((await readLogSeries(client, window)).buckets).toEqual([{ minute: window.from, requests: 12, failed: 5 }]);
  });

  it("reads a zoneless series time as UTC, so the slice lands in its minute", async () => {
    const client = clientFor(calculation({ series: [{ time: "2026-12-06 14:01:25", data: [aggregate(4, { [keys.outcome]: "ok", [keys.status]: 200 })] }] }));
    expect((await readLogSeries(client, window)).buckets).toEqual([{ minute: "2026-12-06T14:01:00.000Z", requests: 4, failed: 0 }]);
  });

  it("counts invocation logs only, so console.log lines add no requests to the series or a path", async () => {
    // A stand-in that applies the type filter the way Workers Logs does: a log line carries the
    // URL and the outcome but no response status.
    const rows = [
      { type: "cf-worker-event", ...aggregate(4, { [keys.outcome]: "ok", [keys.url]: "https://acme-checkout.internal/checkout", [keys.status]: 200 }) },
      { type: "cf-worker-event", ...aggregate(1, { [keys.outcome]: "exception", [keys.url]: "https://acme-checkout.internal/checkout", [keys.status]: 500 }) },
      { type: "cf-worker", ...aggregate(15, { [keys.outcome]: "ok", [keys.url]: "https://acme-checkout.internal/checkout" }) },
    ];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const type = body.parameters.filters.find((filter: { key: string }) => filter.key === keys.type)?.value;
      const kept = rows.filter((row) => !type || row.type === type).map(({ type: _type, ...row }) => row);
      return body.view === "events" ? envelope({ events: { events: [] } }) : calculation({ aggregates: kept, series: [{ time: from, data: kept }] });
    });
    const client = clientWith(fetcher);
    expect((await readLogSeries(client, window)).buckets).toEqual([{ minute: window.from, requests: 5, failed: 1 }]);
    expect((await readLogScope(client, window)).paths).toEqual([{ path: "/checkout", requests: 5, failed: 1 }]);
  });

  it("reads paths from the request URL, as a service binding's requests carry no path, and counts thrown ones as failed", async () => {
    // As acme-checkout's Workers Logs show: requests arrive through a service binding, so only the
    // URL is set, and a thrown request has status 0.
    const client = workersLogs([
      { count: 10, [keys.outcome]: "exception", [keys.status]: 0, [keys.url]: "https://acme-checkout.internal/checkout" },
      { count: 5, [keys.outcome]: "ok", [keys.status]: 200, [keys.url]: "https://acme-checkout.internal/checkout?cart=1" },
      { count: 1, [keys.outcome]: "ok", [keys.status]: 200, [keys.url]: "https://acme-checkout.internal/checkout?cart=2#paid" },
      { count: 2, [keys.outcome]: "exceededCpu", [keys.status]: 0, [keys.url]: "https://acme-checkout.internal/cart?id=7" },
      { count: 3, [keys.outcome]: "canceled", [keys.status]: 200, [keys.url]: "https://acme-checkout.internal/cart" },
    ]);
    expect((await readLogSeries(client, window)).buckets).toEqual([{ minute: window.from, requests: 21, failed: 12 }]);
    // URLs that differ only in the query string or fragment count as one path.
    expect(await readLogScope(client, window)).toEqual({
      paths: [{ path: "/checkout", requests: 16, failed: 10 }, { path: "/cart", requests: 5, failed: 2 }],
      statuses: [{ status: "200", requests: 9, source: "logs" }],
      exceptions: [], versions: [], missing: [], truncated: [],
    });
  });

  it("reports the paths as unavailable when Workers Logs counted requests but grouped none by URL", async () => {
    // Live on acme-checkout before the fix: grouping by the request path returned no rows, while
    // the status totals counted 550 requests.
    const exceptions = () => envelope({ events: { events: [] } });
    const none = () => calculation({ aggregates: [] });
    const statuses = () => calculation({ aggregates: [
      aggregate(540, { [keys.status]: 200, [keys.outcome]: "ok" }),
      aggregate(10, { [keys.status]: 0, [keys.outcome]: "exception" }),
    ] });
    expect(await readLogScope(routed({ paths: none, statuses, exceptions }), window)).toMatchObject({
      paths: [], missing: ["paths"],
    });
    // A quiet window has no paths to miss.
    expect(await readLogScope(routed({ paths: none, statuses: none, exceptions }), window)).toEqual({
      paths: [], statuses: [], exceptions: [], versions: [], missing: [], truncated: [],
    });
  });

  it("sums paths and HTTP statuses and redacts the three most common distinct exceptions", async () => {
    const client = routed({
      paths: () => calculation({ aggregates: [
        aggregate(15, { [keys.url]: "https://acme-checkout.internal/checkout", [keys.status]: 200 }),
        aggregate(5, { [keys.url]: "https://acme-checkout.internal/checkout", [keys.status]: 500 }),
        aggregate(4, { [keys.url]: "https://acme-checkout.internal/cart", [keys.status]: 500 }),
        aggregate(2, { [keys.status]: 200 }),
      ] }),
      // The totals come from their own query, grouped by status and outcome. They differ from the
      // paths' sums (200: 17, 500: 9), so the test fails if the paths' totals are used instead.
      statuses: () => calculation({ aggregates: [
        aggregate(18, { [keys.status]: 200, [keys.outcome]: "ok" }),
        aggregate(1, { [keys.status]: 200, [keys.outcome]: "canceled" }),
        aggregate(12, { [keys.status]: 500, [keys.outcome]: "ok" }),
        aggregate(3, { [keys.outcome]: "exception" }),
      ] }),
      exceptions: () => envelope({ events: { events: [
        event("one-time failure"),
        event("timeout for first@example.test", "bad-version"),
        event(undefined, "old-version", "database closed"),
        { timestamp: from },
        event("timeout for second@example.test", "bad-version"),
        event("database closed", "new-version"),
        event("timeout for third@example.test", "bad-version"),
        event("queue full"),
        event("queue full"),
      ] } }),
    });
    expect(await readLogScope(client, window)).toEqual({
      paths: [
        { path: "/checkout", requests: 20, failed: 5 },
        { path: "/cart", requests: 4, failed: 4 },
      ],
      statuses: [{ status: "200", requests: 19, source: "logs" }, { status: "500", requests: 12, source: "logs" }],
      exceptions: [
        { message: "timeout for [redacted]", count: 3, versionId: "bad-version" },
        { message: "database closed", count: 2 },
        { message: "queue full", count: 2 },
      ],
      versions: [],
      missing: [],
      truncated: [],
    });
    expect(redactLogText).toHaveBeenCalledWith("timeout for first@example.test");
  });

  it("keeps only plain words of a request path, counting paths that differ only in the rest as one", async () => {
    // Anyone can send a path, and a segment can carry a reset token, an id or an encoded email. The
    // host, any credentials and the query string are dropped with the rest of the URL.
    vi.mocked(redactLogText).mockClear();
    const client = routed({ paths: () =>
      calculation({ aggregates: [
        aggregate(3, { [keys.url]: "https://acme-checkout.internal/users/ann@example.test/orders/12345678", [keys.status]: 500 }),
        aggregate(2, { [keys.url]: "https://checkout.example/users/bob%40example.test/orders/87654321?coupon=SAVE10", [keys.status]: 500 }),
        aggregate(1, { [keys.url]: "https://acme-checkout.internal/from/192.0.2.1/ed9e99b2-5ecd-4a2e-ae82-b844c2ae0f93", [keys.status]: 200 }),
        aggregate(4, { [keys.url]: "https://acme-checkout.internal/reset/3fa9c1e2b7d84a6f9e0c5b1a2d3e4f5a", [keys.status]: 500 }),
        aggregate(2, { [keys.url]: "https://acme-checkout.internal/reset/0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e#done", [keys.status]: 500 }),
        aggregate(1, { [keys.url]: "https://user:secret@acme-checkout.internal/magic-link/Zx81kQpLm2RtY7vW9nB4", [keys.status]: 200 }),
        aggregate(1, { [keys.url]: `https://acme-checkout.internal/search/${"q".repeat(200)}`, [keys.status]: 200 }),
        aggregate(1, { [keys.url]: "https://acme-checkout.internal/api/v2/Cart_items", [keys.status]: 200 }),
        // Not an http(s) URL with a path: left out.
        aggregate(1, { [keys.url]: "https://acme-checkout.internal//evil.example/login", [keys.status]: 200 }),
        aggregate(1, { [keys.url]: "ftp://files.example/login", [keys.status]: 200 }),
        aggregate(1, { [keys.url]: "not a url", [keys.status]: 200 }),
        aggregate(1, { [keys.url]: 42, [keys.status]: 200 }),
      ] }),
    exceptions: () => envelope({ events: { events: [] } }) });
    const { paths } = await readLogScope(client, window);
    expect(paths).toEqual([
      { path: "/users/[redacted]/orders/[redacted]", requests: 5, failed: 5 },
      { path: "/from/[redacted]/[redacted]", requests: 1, failed: 0 },
      { path: "/reset/[redacted]", requests: 6, failed: 6 },
      { path: "/magic-link/[redacted]", requests: 1, failed: 0 },
      { path: "/search/[redacted]", requests: 1, failed: 0 },
      { path: "/api/v2/Cart_items", requests: 1, failed: 0 },
    ]);
    expect(redactLogText).not.toHaveBeenCalled();
  });

  it("keeps exceptions when the path and status reads fail and reports the missing breakdowns", async () => {
    const exceptions = () => envelope({ events: { events: [event("timeout")] } });
    expect(await readLogScope(routed({ exceptions }), window)).toEqual({
      paths: [], statuses: [], exceptions: [{ message: "timeout", count: 1 }], versions: [], missing: ["paths", "statuses"], truncated: [],
    });
    // The status totals stand alone.
    const statuses = () => calculation({ aggregates: [aggregate(4, { [keys.status]: 500, [keys.outcome]: "ok" })] });
    expect(await readLogScope(routed({ statuses, exceptions }), window)).toMatchObject({
      paths: [], statuses: [{ status: "500", requests: 4, source: "logs" }], missing: ["paths"], truncated: [],
    });
  });

  it("counts the HTTP statuses apart from a path breakdown cut short at the group limit", async () => {
    // Codex's review of #58: with 2,000 busier path groups, the 500s dropped out of the path query.
    const letters = (n: number) => [...n.toString(26)].map((digit) => String.fromCharCode(97 + parseInt(digit, 26))).join("");
    const crowded = Array.from({ length: 2000 }, (_, i) =>
      aggregate(100, { [keys.url]: `https://acme-checkout.internal/item-${letters(i)}`, [keys.status]: 200, [keys.outcome]: "ok" }));
    const paths = () => calculation({ aggregates: crowded });
    const statuses = () => calculation({ aggregates: [
      aggregate(200_000, { [keys.status]: 200, [keys.outcome]: "ok" }),
      aggregate(40, { [keys.status]: 500, [keys.outcome]: "ok" }),
    ] });
    const exceptions = () => envelope({ events: { events: [] } });
    const scope = await readLogScope(routed({ paths, statuses, exceptions }), window);
    expect(scope.statuses).toEqual([{ status: "200", requests: 200_000, source: "logs" }, { status: "500", requests: 40, source: "logs" }]);
    expect(scope.paths).toHaveLength(2000);
    expect(scope).toMatchObject({ missing: [], truncated: ["paths"] });
    // Without the status query, a cut-short path breakdown doesn't stand in for the totals.
    expect(await readLogScope(routed({ paths, exceptions }), window)).toMatchObject({ statuses: [], missing: ["statuses"], truncated: ["paths"] });
    // A complete one does.
    const few = () => calculation({ aggregates: [aggregate(3, { [keys.url]: "https://acme-checkout.internal/checkout", [keys.status]: 500, [keys.outcome]: "ok" })] });
    expect(await readLogScope(routed({ paths: few, exceptions }), window)).toMatchObject({
      statuses: [{ status: "500", requests: 3, source: "logs" }], missing: [], truncated: [],
    });
    // The limit counts URL groups, not paths: 2,000 query strings on one path are cut short too.
    const queries = () => calculation({ aggregates: Array.from({ length: 2000 }, (_, i) =>
      aggregate(1, { [keys.url]: `https://acme-checkout.internal/checkout?cart=${i}`, [keys.status]: 200, [keys.outcome]: "ok" })) });
    expect(await readLogScope(routed({ paths: queries, statuses, exceptions }), window)).toMatchObject({
      paths: [{ path: "/checkout", requests: 2000, failed: 0 }], missing: [], truncated: ["paths"],
    });
  });

  it("asks for the status totals apart from the paths", () => {
    const body = statusesBody(window);
    expect(body).toMatchObject({ queryId: "incident-guide-statuses", dry: true, view: "calculations", chartType: "aggregate", limit: 2000 });
    expect(body.parameters.filters).toEqual(pathsBody(window).parameters.filters);
    expect(body.parameters.groupBys).toEqual([
      { type: "number", value: keys.status },
      { type: "string", value: keys.outcome },
    ]);
  });

  it("reports unavailable shape sections without throwing for missing fields", async () => {
    const client = clientFor(envelope({}));
    expect(await readLogSeries(client, window)).toEqual({ ...window, source: "logs", sampled: false, buckets: [] });
    const scope = routed({ paths: () => calculation({}), statuses: () => calculation({}), exceptions: () => envelope({ events: {} }) });
    expect(await readLogScope(scope, window)).toEqual({
      paths: [], statuses: [], exceptions: [], versions: [], missing: ["paths", "statuses", "exceptions"], truncated: [],
    });
  });
});
