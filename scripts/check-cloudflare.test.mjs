import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkCloudflareAccess, cloudflareReads, parseWorkers } from "./check-cloudflare.mjs";
import { recordFixture } from "./record-cloudflare.mjs";
import { ACCOUNT_SCOPES, NOT_A_CHANGE, SCRIPT_SETTINGS, TAIL_SESSION, accountNotAChange, auditPath, auditWorker, notAChange, shortIds } from "../src/worker/changes/audit-rules.mjs";

const env = {
  CLOUDFLARE_READ_TOKEN: "fake-token-for-tests-only".padEnd(40, "_"),
  CLOUDFLARE_READ_ACCOUNT_ID: "a".repeat(32),
  CLOUDFLARE_WORKERS: "Checkout=acme-checkout",
};
const v4 = (result) => Response.json({ success: true, result });
const graphql = (account) => Response.json({ data: { viewer: { accounts: [account] } }, errors: null });

test("rejects the deploy credential and duplicate service mappings before fetching", async () => {
  function fetcher() { assert.fail("Unexpected fetch"); }
  const check = await checkCloudflareAccess({ ...env, CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_READ_TOKEN }, { fetcher });
  assert.equal(check.lines[0].ok, false);
  assert.match(check.lines[0].text, /matches CLOUDFLARE_API_TOKEN/);
  assert.ok(!JSON.stringify(check).includes(env.CLOUDFLARE_READ_TOKEN));
  const map = parseWorkers("Checkout API=valid_worker; checkout_api=second; payments=invalid/name");
  assert.deepEqual([...map.workers], [["checkout-api", "valid_worker"]]);
  assert.equal(map.invalid, 2);
});

test("falls back to user token verification and reduced analytics, and reports missing log keys", async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    assert.equal(url.origin, "https://api.cloudflare.com");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.authorization, `Bearer ${env.CLOUDFLARE_READ_TOKEN}`);
    calls.push(url.pathname);
    if (url.pathname.endsWith("/graphql")) {
      assert.equal(init.method, "POST");
      const { query } = JSON.parse(init.body);
      if (query.includes("IncidentGuideSettings")) return graphql({ settings: { workersInvocationsAdaptive: { maxDuration: 60, maxPageSize: 5000, notOlderThan: 100 } } });
      if (query.includes("datetimeMinute")) return Response.json({ errors: [{ message: 'Cannot query field "datetimeMinute"' }] });
      return graphql({ workersInvocationsAdaptive: [], byStatus: [] });
    }
    if (url.pathname.endsWith("/telemetry/keys")) {
      assert.equal(init.method, "POST");
      const { keyNeedle } = JSON.parse(init.body);
      return v4(keyNeedle.value.endsWith(".url") ? [{ key: keyNeedle.value }] : []);
    }
    if (url.pathname.endsWith("/telemetry/values")) {
      const { key } = JSON.parse(init.body);
      return v4(key === "$metadata.type" ? [{ value: "cf-worker-event" }, { value: "cf-worker" }] : [{ value: "ok" }, { value: "canceled" }]);
    }
    if (url.pathname.endsWith("/telemetry/query")) {
      const body = JSON.parse(init.body);
      assert.equal(body.dry, true);
      return v4({ run: { id: "run", dry: true }, events: { events: [] } });
    }
    assert.equal(init.method, "GET");
    if (url.pathname.includes("/accounts/") && url.pathname.endsWith("/tokens/verify")) return new Response(null, { status: 403 });
    if (url.pathname.endsWith("/user/tokens/verify")) return v4({ status: "active" });
    if (url.pathname.endsWith("/logs/audit")) {
      assert.equal(url.searchParams.get("limit"), "25");
      assert.equal(url.searchParams.get("action_type.not"), "view");
      assert.ok(url.searchParams.has("before"));
      return v4([]);
    }
    assert.equal(url.searchParams.get("per_page"), "1");
    if (url.pathname.endsWith("/deployments")) return v4({ deployments: [] });
    if (url.pathname.endsWith("/versions")) return v4({ items: [] });
    assert.fail("Unexpected Cloudflare route");
  };
  const result = await checkCloudflareAccess(env, { fetcher });
  assert.equal(calls.filter((url) => url.endsWith("/tokens/verify")).length, 2);
  assert.equal(calls.filter((url) => url.endsWith("/graphql")).length, 4);
  assert.ok(result.lines.every(({ ok, optional }) => ok || optional));
  assert.ok(result.lines.some(({ ok, text }) => !ok && text.includes("refused datetimeMinute")));
  assert.ok(result.lines.some(({ ok, text }) => !ok && text.includes("scriptVersion.id")));
  // The Guide groups paths by the request URL, so that is the key looked up.
  assert.ok(result.lines.some(({ ok, text }) => ok && text.includes("$workers.event.request.url: found.")));
  assert.ok(!result.lines.some(({ text }) => text.includes("$workers.event.request.path")));
  // The query the Guide sends ran dry, and the account's event types and outcomes are shown.
  assert.ok(result.lines.some(({ ok, text }) => ok && text.includes("ran dry (run.dry is true)")));
  assert.ok(result.lines.some(({ ok, text }) => ok && text.includes("$metadata.type: cf-worker-event found.")));
  assert.ok(result.lines.some(({ ok, text }) => ok && text.includes("$workers.outcome values: ok, canceled.")));
  // The full series query, with avg { sampleInterval }, was refused for datetimeMinute.
  assert.ok(result.lines.some(({ ok, text }) => !ok && text.includes("avg { sampleInterval }: not confirmed.")));
  assert.ok(result.links.every(({ url }) => url.startsWith("https://dash.cloudflare.com/")));
});

// Runs `npm run check:cloudflare` as a separate process, with fetch replaced before the script
// loads: Cloudflare accepts the token, refuses the optional datetimeMinute field and has none of
// the Workers Logs keys (a token without Workers Observability).
function runCheck(settings) {
  const folder = mkdtempSync(join(tmpdir(), "check-cloudflare-"));
  try {
    const stub = join(folder, "fetch-stub.mjs");
    writeFileSync(stub, `
      const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      const graphql = (account) => json({ data: { viewer: { accounts: [account] } }, errors: null });
      globalThis.fetch = async (url, init) => {
        const { pathname } = new URL(url);
        if (pathname.endsWith("/tokens/verify")) return json({ success: true, result: { status: "active" } });
        if (pathname.endsWith("/graphql")) {
          const { query } = JSON.parse(init.body);
          if (query.includes("IncidentGuideSettings")) return graphql({ settings: { workersInvocationsAdaptive: { maxDuration: 60, maxPageSize: 5000, notOlderThan: 100 } } });
          if (query.includes("datetimeMinute")) return json({ data: null, errors: [{ message: 'Cannot query field "datetimeMinute"' }] });
          return graphql({ workersInvocationsAdaptive: [], byStatus: [] });
        }
        if (pathname.endsWith("/telemetry/keys")) return json({ success: true, result: [] });
        if (pathname.endsWith("/logs/audit")) return json({ success: true, result: [] });
        if (pathname.endsWith("/deployments")) return json({ success: true, result: { deployments: [] } });
        if (pathname.endsWith("/versions")) return json({ success: true, result: { items: [] } });
        return json({ success: false }, 404);
      };
    `);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(cloudflare_|channels_workspace$)/i.test(name)));
    const script = fileURLToPath(new URL("./check-cloudflare.mjs", import.meta.url));
    const run = spawnSync(process.execPath, ["--import", pathToFileURL(stub).href, script], {
      cwd: folder, // no .dev.vars here, so only the settings below are read
      env: { ...env, CHANNELS_WORKSPACE: "12345678-1234-4234-8234-123456789012", ...settings },
      encoding: "utf8",
    });
    return { status: run.status, output: run.stdout + run.stderr };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test("check:cloudflare passes when only optional fields and Logs keys are missing, and never prints the token", () => {
  const run = runCheck(env);
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /ok +Analytics limits: maxDuration 60, maxPageSize 5000, notOlderThan 100\./);
  assert.match(run.output, /skip .*refused datetimeMinute/);
  assert.match(run.output, /skip .*\$workers\.event\.request\.url/);
  assert.doesNotMatch(run.output, /^FIX/m);
  assert.ok(!run.output.includes(env.CLOUDFLARE_READ_TOKEN));
});

test("check:cloudflare exits 1 when the read token is the deploy token, without printing it", () => {
  const run = runCheck({ ...env, CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_READ_TOKEN });
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /FIX .*matches CLOUDFLARE_API_TOKEN/);
  assert.ok(!run.output.includes(env.CLOUDFLARE_READ_TOKEN));
});

test("reports a FIX when the audit log refuses the view filter or still returns views", async () => {
  const fixes = async (audit) => {
    const result = await checkCloudflareAccess(env, {
      fetcher: async (url, init) => {
        const { pathname } = url;
        if (pathname.endsWith("/tokens/verify")) return v4({ status: "active" });
        if (pathname.endsWith("/graphql")) return graphql({ workersInvocationsAdaptive: [], byStatus: [] });
        if (pathname.endsWith("/logs/audit")) return audit(url.searchParams.has("action_type.not"));
        if (pathname.endsWith("/deployments")) return v4({ deployments: [] });
        if (pathname.endsWith("/versions")) return v4({ items: [] });
        if (pathname.endsWith("/telemetry/query")) return v4({ run: { id: "run", dry: JSON.parse(init.body).dry } });
        return v4([]);
      },
    });
    return result.lines.filter(({ ok, optional }) => !ok && !optional).map(({ text }) => text);
  };
  assert.deepEqual(await fixes((filtered) => filtered ? new Response(null, { status: 400 }) : v4([])), [
    "Audit log refused the action_type.not=view filter. The Guide retries without it, using one more call.",
  ]);
  assert.deepEqual(await fixes(() => v4([{ id: "a", action: { type: "view" } }])), [
    "Audit log returned view entries despite action_type.not=view. The Guide drops them in code, but they use up its pages.",
  ]);
  assert.deepEqual(await fixes(() => v4([{ id: "a", action: { type: "update" } }])), []);
});

// An account whose Workers Logs answer the Guide's path and status queries with these rows.
async function pathLines(paths, statuses) {
  const result = await checkCloudflareAccess(env, {
    fetcher: async (url, init) => {
      const { pathname } = url;
      if (pathname.endsWith("/tokens/verify")) return v4({ status: "active" });
      if (pathname.endsWith("/graphql")) return graphql({ workersInvocationsAdaptive: [], byStatus: [] });
      if (pathname.endsWith("/deployments")) return v4({ deployments: [] });
      if (pathname.endsWith("/versions")) return v4({ items: [] });
      if (pathname.endsWith("/telemetry/query")) {
        const body = JSON.parse(init.body);
        assert.equal(body.dry, true);
        const rows = { "incident-guide-paths": paths, "incident-guide-statuses": statuses }[body.queryId];
        if (rows) return v4({ run: { id: "run", dry: true }, calculations: [{ calculation: "count", alias: "requests", aggregates: rows }] });
        return v4({ run: { id: "run", dry: true }, events: { events: [] } });
      }
      return v4([]);
    },
  });
  return result.lines.filter(({ text }) => text.startsWith("acme-checkout Logs paths:"));
}

test("runs the Guide's path query and says when it groups none of the requests Workers Logs counted", async () => {
  const status = (count, value) => ({ count, groups: [
    { key: "$workers.event.response.status", value }, { key: "$workers.outcome", value: value ? "ok" : "exception" },
  ] });
  // Live on acme-checkout: the Logs counted 550 requests, and grouping by the path returned none.
  assert.deepEqual(await pathLines([], [status(540, 200), status(10, 0)]), [{
    ok: false,
    optional: true,
    text: "acme-checkout Logs paths: the Guide's query returned no URL groups, though Workers Logs counted 550 requests in the last hour. Findings will say request paths are unavailable.",
  }]);
  const byUrl = (count, path) => ({ count, groups: [
    { key: "$workers.event.request.url", value: `https://acme-checkout.internal${path}` },
    { key: "$workers.event.response.status", value: 200 },
    { key: "$workers.outcome", value: "ok" },
  ] });
  assert.deepEqual(await pathLines([byUrl(352, "/checkout"), byUrl(198, "/cart?id=1")], [status(550, 200)]), [{
    ok: true,
    optional: true,
    text: "acme-checkout Logs paths: the Guide's query found 550 requests in 2 URL groups in the last hour.",
  }]);
  assert.deepEqual(await pathLines([], []), [{
    ok: false,
    optional: true,
    text: "acme-checkout Logs paths: no invocation logs in the last hour, so the path query is unconfirmed.",
  }]);
});

test("does not send a mutation or an unlisted request", async () => {
  const reads = cloudflareReads(env, () => assert.fail("Unexpected fetch"));
  assert.ok(reads.graphql("mutation ChangeSettings { viewer }").problem);
  assert.ok(reads.script("acme-checkout", "settings").problem);
  assert.ok(reads.telemetry("saved", {}).problem);
  // A query that isn't a dry run would be saved on the account.
  assert.ok(reads.telemetry("query", { queryId: "incident-guide-series" }).problem);
});

const good = "12345678-1234-1234-1234-123456789012";
const bad = "23456789-1234-1234-1234-123456789012";
const fault = "2026-01-05T10:00:00.000Z";
const rollback = "2026-01-05T10:02:00.000Z";
const recordAt = Date.parse(rollback) + 20 * 60_000;

// A Cloudflare account during a recorded #20 run, with these audit entries (and these deployments
// before the good one at 09:00, such as a rehearsal earlier that day). logs: false returns no
// Workers Logs rows.
function recordingFetcher(audit, { earlier = [], logs = true, zoneless = false } = {}) {
  const deploy = (version_id, created_on) => ({ created_on, versions: [{ version_id, percentage: 100 }] });
  return async (url, { body }) => {
    if (url.pathname.endsWith("/deployments")) return v4({ deployments: [
      ...earlier.map(([version_id, created_on]) => deploy(version_id, created_on)),
      deploy(good, "2026-01-05T09:00:00.000Z"), deploy(bad, fault), deploy(good, rollback),
    ] });
    if (url.pathname.endsWith("/versions")) return v4({ items: [
      { id: good, number: 41, annotations: { "workers/tag": "123abc1" } },
      { id: bad, number: 42, annotations: { "workers/tag": "123abc2" } },
    ] });
    if (url.pathname.endsWith("/graphql")) {
      const { variables, query } = JSON.parse(body);
      const dimensions = { datetimeMinute: variables.start, ...(query.includes("coloCode") ? { coloCode: "ORD" } : {}) };
      return graphql({ workersInvocationsAdaptive: [{ dimensions, sum: { requests: 100, errors: 18 } }] });
    }
    if (url.pathname.endsWith("/audit")) return v4(audit);
    assert.ok(url.pathname.endsWith("/telemetry/query"));
    const query = JSON.parse(body);
    // Requests through a service binding: the URL is set, the request path isn't.
    if (query.view === "events") return v4({ events: { events: [{
      $metadata: { error: "TypeError: owner@example.test at 198.51.100.1" },
      $workers: { scriptVersion: { id: bad }, event: { request: { url: "https://acme-checkout.internal/checkout/12345?secret=1" } } },
    }] } });
    const values = {
      "$workers.event.request.url": "https://acme-checkout.internal/checkout?cart=1",
      "$workers.event.response.status": 500,
      "$workers.outcome": "exception",
    };
    // As Workers Logs do, an event without a group-by key is left out.
    const asked = query.parameters.groupBys.map(({ value }) => value);
    const data = logs && asked.every((key) => key in values) ? [{ value: 7, groups: asked.map((key) => ({ key, value: values[key] })) }] : [];
    // Workers Logs give the time without a zone (UTC), as the zoneless option mimics.
    const time = zoneless ? new Date(query.timeframe.from).toISOString().slice(0, 19).replace("T", " ") : query.timeframe.from;
    return v4({ calculations: [{ series: [{ time, data }] }] });
  };
}

test("records minute segments with scrubbed exception and audit metadata", async () => {
  const fetcher = recordingFetcher([{
    action: { time: fault, type: "update", result: "success", description: "owner@example.test" },
    actor: { token_name: "private-name", ip_address: "198.51.100.1" },
    raw: { cf_ray_id: "private-ray", uri: `/accounts/${env.CLOUDFLARE_READ_ACCOUNT_ID}/workers/scripts/acme-checkout/settings` },
  }]);
  const fixture = await recordFixture(env, { worker: "acme-checkout", fault, rollback, now: recordAt, fetcher });
  assert.deepEqual(Object.values(fixture.segments).map((segment) => segment.length), [30, 3, 10]);
  assert.deepEqual(fixture.segments.fault[0].colos, [{ colo: "ORD", requests: 100, errors: 18 }]);
  assert.deepEqual(fixture.segments.fault[0].logs, [{ path: "/checkout", status: 500, outcome: "exception", count: 7 }]);
  assert.equal(fixture.deployments[0].versions[0].version_id, fixture.versions.good.id);
  assert.equal(fixture.exceptions[0].$workers.scriptVersion.id, fixture.versions.bad.id);
  assert.equal(fixture.exceptions[0].$metadata.error, "TypeError");
  assert.equal(fixture.exceptions[0].$workers.event.request.path, "/checkout/[redacted]");
  const json = JSON.stringify(fixture);
  for (const value of [good, bad, env.CLOUDFLARE_READ_TOKEN, env.CLOUDFLARE_READ_ACCOUNT_ID,
    "owner@example.test", "198.51.100.1", "private-name", "private-ray", "secret=1", "cart=1", "acme-checkout.internal"]) {
    assert.ok(!json.includes(value), value);
  }
});

test("reads zoneless Workers Logs times as UTC, so each segment keeps its logs", async () => {
  const fixture = await recordFixture(env, { worker: "acme-checkout", fault, rollback, now: recordAt, fetcher: recordingFetcher([], { zoneless: true }) });
  assert.deepEqual(Object.values(fixture.segments).map((segment) => segment.length), [30, 3, 10]);
  for (const segment of Object.values(fixture.segments)) assert.equal(segment[0].logs.length, 1);
});

test("refuses to record when Workers Logs return no request groups while Analytics count requests", async () => {
  // A fixture without Logs rows would replay with no paths and no HTTP statuses.
  await assert.rejects(
    recordFixture(env, { worker: "acme-checkout", fault, rollback, now: recordAt, fetcher: recordingFetcher([], { logs: false }) }),
    /Workers Logs returned no request groups/,
  );
});

test("keeps a recorded audit entry's script upload, deployment, version or tail kind", async () => {
  const account = `/accounts/${env.CLOUDFLARE_READ_ACCOUNT_ID}`;
  const uris = [
    `${account}/workers/scripts/acme-checkout`,
    `${account}/workers/scripts/acme-checkout?include_subdomain_availability=true`,
    `${account}/workers/scripts/acme-checkout/content`,
    `${account}/workers/scripts/acme-checkout/versions/${bad}`,
    `${account}/workers/scripts/acme-checkout/secrets`,
    `${account}/workers/scripts/acme-checkout/content/v2`,
    `${account}/workers/scripts/acme-checkout/tails`,
    `${account}/workers/scripts/acme-checkout/tails/${bad}`,
    `${account}/workers/scripts/acme-checkout/settings`,
  ];
  const fetcher = recordingFetcher(uris.map((uri) => ({
    action: { time: fault, type: "update", result: "success" },
    resource: {},
    raw: { uri },
  })));
  const fixture = await recordFixture(env, { worker: "acme-checkout", fault, rollback, now: recordAt, fetcher });
  // The change ranking drops entries that aren't changes by this rule, so the replayed entries
  // must fall on the same side of it as the recorded ones.
  const dropped = (uri) => NOT_A_CHANGE.test(auditPath(uri));
  assert.deepEqual(fixture.audit.map((entry) => dropped(entry.raw.uri)), uris.map(dropped));
  assert.deepEqual(fixture.audit.map((entry) => entry.raw.uri), [
    "/workers/scripts/acme-checkout",
    "/workers/scripts/acme-checkout",
    "/workers/scripts/acme-checkout/content",
    "/workers/scripts/acme-checkout/versions",
    "/workers/scripts/acme-checkout/settings",
    "/workers/scripts/acme-checkout/settings",
    "/workers/scripts/acme-checkout/tails",
    "/workers/scripts/acme-checkout/tails",
    "/workers/scripts/acme-checkout/settings",
  ]);
  assert.ok(!JSON.stringify(fixture.audit).includes(bad));
});

test("leaves out the script-settings patch of any deploy, recorded or not, and keeps one on its own", async () => {
  const settings = `/accounts/${env.CLOUDFLARE_READ_ACCOUNT_ID}/workers/scripts/acme-checkout/script-settings`;
  const patch = (time, uri = settings) => ({
    action: { time, type: "update", result: "success", description: "Patch Worker Script Settings" },
    resource: { product: "workers", type: "script", id: "acme-checkout" },
    ...(uri ? { raw: { uri } } : {}),
  });
  const live = [
    patch("2026-01-05T10:12:00.000Z"), // on its own
    patch("2026-01-05T10:02:05.000Z"), // the rollback's deploy, which the fixture replaces with its own
    patch("2026-01-05T10:00:04.000Z"), // the bad deploy's
    patch("2026-01-05T10:00:09.000Z", null), // the bad deploy's, without a uri
    patch("2026-01-05T09:30:00.000Z", null), // on its own, without a uri
    patch("2026-01-05T08:01:30.000Z"), // a rehearsal's deploy, which the fixture leaves out
    patch("2026-01-05T08:02:01.000Z"), // on its own, just after the rehearsal's window
  ];
  // A rehearsal of the fault earlier the same day: broken at 08:00, fixed at 08:30.
  const earlier = [[bad, "2026-01-05T08:00:00.000Z"], [good, "2026-01-05T08:30:00.000Z"]];
  const fixture = await recordFixture(env, { worker: "acme-checkout", fault, rollback, now: recordAt, fetcher: recordingFetcher(live, { earlier }) });
  // Only the bad deploy and the good one before it are recorded, so the recorder, which sees every
  // deployment, decides which patches belong to a deploy.
  assert.equal(fixture.deployments.length, 2);
  assert.deepEqual(fixture.audit.map(({ offsetMin, raw }) => [offsetMin, raw?.uri]), [
    [12, "/workers/scripts/acme-checkout/settings"],
    [-30, undefined],
    [-118, "/workers/scripts/acme-checkout/settings"],
  ]);
  // A patch kept is an ordinary settings change, which the replay can't fold into a deployment its
  // whole-minute times put within 2 minutes before it.
  assert.ok(fixture.audit.every(({ action, raw }) => !action.description && !SCRIPT_SETTINGS.test(auditPath(raw?.uri))));
});

test("records the audit entries nearest the fault that the ranking can read, not views or unnamed reads", async () => {
  const account = `/accounts/${env.CLOUDFLARE_READ_ACCOUNT_ID}`;
  const end = "2026-01-05T10:20:00.000Z";
  const read = (index) => ({
    action: { time: new Date(Date.parse(end) - index * 1000).toISOString(), type: "create", result: "success", description: "Run a query" },
    resource: { scope: "accounts" },
    raw: { uri: `${account}/workers/observability/telemetry/query` },
  });
  const live = [
    ...Array.from({ length: 25 }, (_, index) => read(index)),
    ...Array.from({ length: 5 }, (_, index) => ({ ...read(30 + index), action: { ...read(30 + index).action, type: "view" }, resource: { scope: "account" } })),
    { // the deploy's subdomain entry
      action: { time: "2026-01-05T10:00:01.000Z", type: "create", result: "success", description: "Update Worker Script Subdomain" },
      resource: { scope: "accounts", product: "workers", type: "script", id: "acme-checkout" },
      raw: { uri: `${account}/workers/scripts/acme-checkout/subdomain` },
    },
    { // a settings change 5 minutes before the fault
      action: { time: "2026-01-05T09:55:00.000Z", type: "update", result: "success" },
      resource: { scope: "accounts", product: "workers", type: "script", id: "acme-checkout" },
      raw: { uri: `${account}/workers/scripts/acme-checkout/settings` },
    },
  ];
  const fixture = await recordFixture(env, { worker: "acme-checkout", fault, rollback, now: recordAt, fetcher: recordingFetcher(live) });
  assert.deepEqual(fixture.audit.map(({ offsetMin, raw }) => [offsetMin, raw?.uri]), [[-5, "/workers/scripts/acme-checkout/settings"]]);
});

test("keeps the 20 audit entries nearest the fault, the earlier one on a tie, newest first", async () => {
  // Unnamed entries in an account scope survive every filter but the 20-entry cut. One per minute
  // either side of the fault, except +10: the nearest 20 end on the tie at 11 minutes.
  const minutes = [
    ...Array.from({ length: 13 }, (_, index) => -(index + 1)),
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12],
  ];
  const live = minutes.map((minute) => ({
    action: { time: new Date(Date.parse(fault) + minute * 60_000).toISOString(), type: "update", result: "success" },
    resource: { scope: "account", product: "dns", type: "dns_record" },
  }));
  assert.ok(live.length > 20);
  const fixture = await recordFixture(env, { worker: "acme-checkout", fault, rollback, now: recordAt, fetcher: recordingFetcher(live) });
  assert.deepEqual(fixture.audit.map(({ offsetMin }) => offsetMin),
    [9, 8, 7, 6, 5, 4, 3, 2, 1, -1, -2, -3, -4, -5, -6, -7, -8, -9, -10, -11]);
});

test("keeps a tail session's description, and no other, so the replay drops it too", async () => {
  const live = [
    "Start Worker Tail",
    "Stop Worker Tail",
    "Finished tailing logs for script acme-checkout",
    "Finished tailing logs for script billing-internal",
    "Updated by owner@example.test",
  ].map((description) => ({
    action: { time: fault, type: "create", result: "success", description },
    resource: {},
  }));
  const fixture = await recordFixture(env, { worker: "acme-checkout", fault, rollback, now: recordAt, fetcher: recordingFetcher(live) });
  assert.deepEqual(fixture.audit.map(notAChange), [true, true, true, true, false]);
  // A tail's end names its Worker; the recorder never writes another Worker's name.
  assert.deepEqual(fixture.audit.map(({ action }) => action.description), [
    "Start Worker Tail",
    "Stop Worker Tail",
    "Finished tailing logs for script acme-checkout",
    "Finished tailing logs for script acme-checkout",
    undefined,
  ]);
  assert.ok(!JSON.stringify(fixture.audit).includes("owner@example.test"));
  assert.ok(!JSON.stringify(fixture.audit).includes("billing-internal"));
});

test("gives each recorded audit entry an id with its own ending, so each gets its own short ref", async () => {
  const uri = `/accounts/${env.CLOUDFLARE_READ_ACCOUNT_ID}/workers/scripts/acme-checkout/settings`;
  const fetcher = recordingFetcher(Array.from({ length: 12 }, () => ({
    action: { time: fault, type: "update", result: "success" },
    resource: {},
    raw: { uri },
  })));
  const fixture = await recordFixture(env, { worker: "acme-checkout", fault, rollback, now: recordAt, fetcher });
  const refs = shortIds(fixture.audit.map(({ id }) => id));
  assert.equal(new Set(refs).size, 12);
  // The ranking names an audit entry by the end of its id; lengthening is only for collisions.
  assert.ok(refs.every((ref) => ref.length === 7), refs.join(", "));
});

test("names a Worker the same way for the ranking and the recorder, and knows account calls that change nothing (#68)", () => {
  assert.equal(auditWorker({ raw: { uri: "/accounts/a/workers/scripts/acme-checkout/settings?x=1" } }), "acme-checkout");
  assert.equal(auditWorker({ raw: { uri: "/accounts/a/workers/services/acme-checkout/environments/production" } }), "acme-checkout");
  assert.equal(auditWorker({ resource: { product: "workers", type: "script", id: "acme-checkout" } }), "acme-checkout");
  assert.equal(auditWorker({ resource: { type: "worker_script", id: "acme-checkout" } }), "acme-checkout");
  assert.equal(auditWorker({ resource: { product: "dns", type: "record", id: "acme-checkout" } }), undefined);
  assert.equal(auditWorker({ resource: { product: "workflows", id: "incident-guide-open" }, raw: { uri: "/accounts/a/workflows/incident-guide-open" } }), undefined);

  assert.ok(accountNotAChange({ action: { type: "create" }, raw: { uri: "/accounts/a/analytics_engine/sql" } }));
  assert.ok(accountNotAChange({ action: { type: "create" }, raw: { uri: "/accounts/a/workers/observability/telemetry/query" } }));
  assert.ok(accountNotAChange({ action: { type: "create" }, raw: { uri: "/accounts/a/workers/observability/telemetry/keys" } }));
  assert.ok(accountNotAChange({ action: { type: "create" }, raw: { uri: "/accounts/a/workers/observability/telemetry/values" } }));
  assert.ok(accountNotAChange({ action: { type: "create" }, raw: { uri: "/accounts/a/workers/observability/queries" } }));
  assert.ok(accountNotAChange({ action: { type: "create" }, raw: { uri: "/accounts/a/workers/observability/queries/abc123" } }));
  assert.ok(accountNotAChange({ action: { type: "create" }, raw: { uri: "/accounts/a/workers/assets/upload" } }));
  assert.ok(accountNotAChange({ action: { type: "update" }, raw: { uri: "/accounts/a/workflows/incident-guide-open" } }));

  assert.ok(!accountNotAChange({ action: { type: "delete" }, raw: { uri: "/accounts/a/workflows/incident-guide-open" } }));
  assert.ok(!accountNotAChange({ action: { type: "create" }, raw: { uri: "/accounts/a/gateway/rules" } }));
  assert.ok(!accountNotAChange({ action: { type: "create" }, raw: { uri: "/accounts/a/workers/observability/destinations" } }));

  assert.ok(ACCOUNT_SCOPES.includes("accounts"));
  assert.ok(ACCOUNT_SCOPES.includes("zones"));
  assert.ok(!ACCOUNT_SCOPES.includes("user"));

  assert.ok(TAIL_SESSION.test("Finished tailing logs for script acme-checkout"));
  assert.ok(!TAIL_SESSION.test("Finished tailing logs for script"));

  assert.ok(NOT_A_CHANGE.test("/workers/scripts/acme-checkout/assets-upload-session"));
});

test("records an account change scoped \"accounts\", not the reads, asset uploads or Workflow registrations next to it, and names a Worker by its resource (#68)", async () => {
  const account = `/accounts/${env.CLOUDFLARE_READ_ACCOUNT_ID}`;
  const at = (minute) => new Date(Date.parse(fault) + minute * 60_000).toISOString();
  const live = [
    { action: { time: at(-1), type: "create", result: "success", description: "Create a Zero Trust Gateway rule" }, resource: { scope: "accounts", product: "gateway", type: "rules" }, raw: { uri: `${account}/gateway/rules` } },
    { action: { time: at(-2), type: "create", result: "success", description: "Run a query" }, resource: { scope: "accounts" }, raw: { uri: `${account}/workers/observability/telemetry/query` } },
    { action: { time: at(-3), type: "create", result: "success", description: "Execute an Analytics Engine SQL query via request body" }, resource: { scope: "accounts" }, raw: { uri: `${account}/analytics_engine/sql` } },
    { action: { time: at(-4), type: "create", result: "success", description: "List values" }, resource: { scope: "accounts" }, raw: { uri: `${account}/workers/observability/telemetry/values` } },
    { action: { time: at(-5), type: "create", result: "success", description: "Upload Worker Assets" }, resource: { scope: "accounts" }, raw: { uri: `${account}/workers/assets/upload` } },
    { action: { time: at(-6), type: "update", result: "success", description: "Create/modify Workflow" }, resource: { scope: "accounts", product: "workflows", id: "incident-guide-open" }, raw: { uri: `${account}/workflows/incident-guide-open` } },
    { action: { time: at(-7), type: "delete", result: "success", description: "Delete Workflow" }, resource: { scope: "accounts", product: "workflows", id: "incident-guide-open" }, raw: { uri: `${account}/workflows/incident-guide-open` } },
    { action: { time: at(-8), type: "create", result: "success", description: "Create Token" }, resource: { scope: "user", type: "tokens" }, raw: { uri: "/user/tokens" } },
    { action: { time: at(-9), type: "update", result: "success" }, resource: { scope: "accounts", product: "workers", type: "worker_script", id: "acme-checkout" }, raw: { uri: `${account}/workers/services/acme-checkout/environments/production` } },
    { action: { time: at(-10), type: "update", result: "success" }, resource: { product: "workers", type: "script", id: "acme-cart" } },
    { action: { time: at(-11), type: "create", result: "success", description: "List keys" }, resource: { scope: "accounts" }, raw: { uri: `${account}/workers/observability/telemetry/keys` } },
    { action: { time: at(-12), type: "create", result: "success", description: "Save query" }, resource: { scope: "accounts" }, raw: { uri: `${account}/workers/observability/queries` } },
    // A read that names this Worker by its resource: the ranking drops it by its uri, which the recorder doesn't keep.
    { action: { time: at(-13), type: "create", result: "success", description: "Run a query" }, resource: { scope: "accounts", product: "workers", type: "script", id: "acme-checkout" }, raw: { uri: `${account}/workers/observability/telemetry/query` } },
    // A tail's end, as Cloudflare logs it: no uri, the Worker as the resource.
    { action: { time: at(-14), type: "update", result: "success", description: "Finished tailing logs for script acme-checkout" }, resource: { product: "workers", type: "script", id: "acme-checkout" } },
  ];
  const fixture = await recordFixture(env, { worker: "acme-checkout", fault, rollback, now: recordAt, fetcher: recordingFetcher(live) });
  const script = { product: "workers", type: "script", id: "acme-checkout" };
  assert.deepEqual(fixture.audit.map(({ offsetMin, action, resource, raw }) => [offsetMin, action.type, resource, raw?.uri]), [
    [-1, "create", {}, undefined],
    [-7, "delete", {}, undefined],
    [-9, "update", script, undefined],
    [-14, "update", script, undefined],
  ]);
  // The replay drops the tail's end by its description.
  assert.deepEqual(fixture.audit.map(notAChange), [false, false, false, true]);
});

test("doesn't count entries the ranking drops itself toward the 20 it records, so they can't crowd out a change (#68)", async () => {
  const at = (minute) => new Date(Date.parse(fault) + minute * 60_000).toISOString();
  const live = [
    // At the fault: tails starting, the bad deploy's version and a failed write. The replay drops each.
    ...Array.from({ length: 4 }, () => ({ action: { time: fault, type: "create", result: "success", description: "Start Worker Tail" }, resource: {} })),
    { action: { time: fault, type: "create", result: "success" }, resource: { product: "workers", type: "script", id: "acme-checkout" }, raw: { uri: `/accounts/${env.CLOUDFLARE_READ_ACCOUNT_ID}/workers/scripts/acme-checkout/versions` } },
    { action: { time: fault, type: "update", result: "failure" }, resource: { scope: "zones", product: "dns", type: "dns_record" } },
    // 25 zone changes, one a minute before the fault: a live scan lists 20 of them.
    ...Array.from({ length: 25 }, (_, index) => ({ action: { time: at(-(index + 1)), type: "update", result: "success" }, resource: { scope: "zones", product: "dns", type: "dns_record" } })),
  ];
  const fixture = await recordFixture(env, { worker: "acme-checkout", fault, rollback, now: recordAt, fetcher: recordingFetcher(live) });
  assert.deepEqual(fixture.audit.map(({ offsetMin }) => offsetMin), [
    ...Array.from({ length: 6 }, () => 0),
    ...Array.from({ length: 20 }, (_, index) => -(index + 1)),
  ]);
  assert.equal(fixture.audit.filter((entry) => entry.action.result === "success" && !notAChange(entry)).length, 20);
});

test("keeps at most the 20 nearest entries the replay drops, even with few changes to list (#68)", async () => {
  const at = (minute) => new Date(Date.parse(fault) + minute * 60_000).toISOString();
  const live = [
    // 30 tails, one a minute before the fault, and 2 changes further out.
    ...Array.from({ length: 30 }, (_, index) => ({ action: { time: at(-(index + 1)), type: "create", result: "success", description: "Start Worker Tail" }, resource: {} })),
    ...[-40, -50].map((minute) => ({ action: { time: at(minute), type: "update", result: "success" }, resource: { scope: "zones", product: "dns", type: "dns_record" } })),
  ];
  const fixture = await recordFixture(env, { worker: "acme-checkout", fault, rollback, now: recordAt, fetcher: recordingFetcher(live) });
  assert.deepEqual(fixture.audit.map(({ offsetMin }) => offsetMin), [
    ...Array.from({ length: 20 }, (_, index) => -(index + 1)),
    -40,
    -50,
  ]);
});
