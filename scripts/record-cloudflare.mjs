#!/usr/bin/env node
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildEnv, fixesSoFar, parseArgs } from "./check-channels.mjs";
import {
  MINUTE, WORKER_NAME, FULL_FEATURES, REDUCED_FEATURES, TELEMETRY_KEYS,
  cloudflareReads, credentialProblem, exceptionsBody, requestPath, seriesBody, seriesQuery, unknownFields,
} from "./check-cloudflare.mjs";
import { ACCOUNT_SCOPES, NOT_A_CHANGE, TAIL_SESSION, accountNotAChange, auditPath, auditWorker, deploySettings, notAChange } from "../src/worker/changes/audit-rules.mjs";
import { logTime } from "../src/worker/signals/log-time.mjs";

const FIXTURE = new URL("../src/worker/signals/fixtures/checkout-5xx-recorded.json", import.meta.url);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SOURCES = ["unknown", "api", "wrangler", "terraform", "dash", "cf_cli", "dash_template",
  "integration", "quick_editor", "playground", "workersci", "dashboard", "workers-builds"];
const iso = (ms) => new Date(ms).toISOString();
const minute = (ms) => Math.floor(ms / MINUTE) * MINUTE;
const minuteKey = (time) => minute(typeof time === "number" ? time : Date.parse(time));
const list = (value) => Array.isArray(value) ? value : [];
const count = (value) => Number.isFinite(value) && value >= 0 ? value : 0;
const PLACEHOLDER_TIME = iso(0);

function requireResult(reply, label, select) {
  const result = select(reply.data);
  if (reply.problem || result == null) throw new Error(`${label}: ${reply.problem ?? "unexpected Cloudflare response"}.`);
  return result;
}

function readWindow(worker, from, to) {
  return { worker, from: iso(from), to: iso(to) };
}

async function invocations(reads, window, features, byColo = false) {
  // Recording needs both the time and the colo so replay can answer scope queries for any window.
  const time = features.datetimeMinute ? "datetimeMinute" : "datetime";
  const variables = { script: window.worker, start: window.from, end: window.to };
  let query = seriesQuery(features);
  if (byColo) query = query.replace(`dimensions { ${time} }`, `dimensions { ${time} coloCode }`);
  else {
    const wallTime = features.wallTime ? " wallTimeP50 wallTimeP99" : "";
    query = query.replace("sum { requests errors }", `sum { requests errors } quantiles { cpuTimeP50 cpuTimeP99${wallTime} }`);
  }
  const reply = await reads.graphql(query, variables);
  return { reply, rows: reply.data?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive };
}

function checkedRows({ reply, rows }, label) {
  if (reply.problem || reply.data?.errors?.length || !Array.isArray(rows)) {
    throw new Error(`${label}: ${reply.problem ?? "GraphQL query refused or missing data"}.`);
  }
  if (rows.length >= 5000) throw new Error(`${label} hit the 5,000-row limit. Record a shorter run.`);
  return rows;
}

function groupsOf(row) {
  return new Map(list(row?.groups).filter((group) => group?.key).map(({ key, value }) => [key, value]));
}

function safeStatus(value) {
  const status = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

function safeOutcome(value) {
  return ["ok", "exception", "exceededCpu", "exceededMemory", "canceled", "unknown",
    "exceededResources", "clientDisconnected", "internalError", "responseStreamDisconnected", "scriptThrewException"
  ].includes(value) ? value : "unknown";
}

function bucketRows(rows, getTime) {
  const byMinute = new Map();
  for (const row of rows) {
    const key = minuteKey(getTime(row));
    if (!Number.isFinite(key)) continue;
    if (!byMinute.has(key)) byMinute.set(key, []);
    byMinute.get(key).push(row);
  }
  return byMinute;
}

async function recordMinutes(reads, worker, from, to, versionKey) {
  const window = readWindow(worker, from, to);
  let features = FULL_FEATURES;
  let series = await invocations(reads, window, features);
  if (unknownFields(series.reply.data).length) {
    features = REDUCED_FEATURES;
    series = await invocations(reads, window, features);
  }
  const rowTime = (row) => row?.dimensions?.datetimeMinute ?? row?.dimensions?.datetime;
  const metrics = bucketRows(checkedRows(series, "Analytics series"), rowTime);
  const colo = await invocations(reads, window, features, true);
  const colos = bucketRows(
    unknownFields(colo.reply.data).includes("coloCode") ? [] : checkedRows(colo, "Analytics by colo"),
    rowTime,
  );
  const body = seriesBody(window);
  body.limit = 2000;
  // By URL, as the Guide's path query: Workers Logs leave out every event without a group-by key,
  // and a request through a service binding has no request path. The fixture keeps the safe path.
  body.parameters.groupBys.push({ type: "string", value: TELEMETRY_KEYS.url });
  const telemetry = requireResult(await reads.telemetry("query", body), "Workers Logs series",
    (data) => data?.result?.calculations?.[0]);
  if (list(telemetry.aggregates).length >= body.limit || list(telemetry.series).some((row) => list(row?.data).length >= body.limit)) {
    throw new Error("Workers Logs hit the 2,000-group limit. Record a shorter run.");
  }
  const logs = bucketRows(list(telemetry.series), (row) => logTime(row?.time));

  const minutes = [];
  for (let at = from; at < to; at += MINUTE) {
    const sum = { requests: 0, errors: 0 };
    const metricRows = metrics.get(at) ?? [];
    for (const row of metricRows) {
      sum.requests += count(row?.sum?.requests);
      sum.errors += count(row?.sum?.errors);
    }
    const locationCounts = new Map();
    for (const row of colos.get(at) ?? []) {
      const code = row?.dimensions?.coloCode;
      if (typeof code !== "string" || !/^[A-Z]{3}$/.test(code)) continue;
      const totals = locationCounts.get(code) ?? { colo: code, requests: 0, errors: 0 };
      totals.requests += count(row?.sum?.requests);
      totals.errors += count(row?.sum?.errors);
      locationCounts.set(code, totals);
    }
    const logCounts = new Map();
    for (const row of (logs.get(at) ?? []).flatMap((bucket) => list(bucket.data))) {
      const groups = groupsOf(row);
      const path = requestPath(groups.get(TELEMETRY_KEYS.url)) ?? "[unavailable]";
      const status = safeStatus(groups.get(TELEMETRY_KEYS.status));
      const rawOutcome = groups.get(TELEMETRY_KEYS.outcome);
      const outcome = rawOutcome == null && status !== undefined && status < 500 ? "ok" : safeOutcome(rawOutcome);
      // A thrown invocation has no HTTP status (Workers Logs give 0). The fixture requires an integer.
      const responseStatus = status ?? 0;
      const key = JSON.stringify([path, responseStatus, outcome]);
      const totals = logCounts.get(key) ?? { path, status: responseStatus, outcome, count: 0 };
      totals.count += count(row?.value ?? row?.count);
      logCounts.set(key, totals);
    }
    const quantiles = {};
    if (metricRows.length === 1) {
      for (const key of ["cpuTimeP50", "cpuTimeP99", "wallTimeP50", "wallTimeP99"]) {
        const value = metricRows[0]?.quantiles?.[key];
        if (Number.isFinite(value) && value >= 0) quantiles[key] = value;
      }
    }
    const graphql = { sum, ...(Object.keys(quantiles).length ? { quantiles } : {}) };
    minutes.push({ graphql, versionKey, logs: [...logCounts.values()], colos: [...locationCounts.values()] });
  }
  return minutes;
}

function liveVersion(deployment) {
  return [...list(deployment?.versions)].sort((a, b) => count(b?.percentage) - count(a?.percentage))[0]?.version_id;
}

/**
 * A made-up id, numbered at both ends: deploy refs show an id's start, and audit refs its end
 * (an audit id's start is a timestamp), so each recorded id needs its own of both.
 */
function fixtureId(group, index) {
  const number = index.toString(16);
  return `${group}${number.padStart(6, "0")}0-0000-4000-8000-${group}${number.padStart(11, "0")}`;
}

async function history(reads, worker, fault, rollback, end) {
  const since = iso(fault - 7 * 24 * 60 * MINUTE);
  const until = iso(end);
  const deployments = requireResult(await reads.script(worker, "deployments", { since, until, per_page: 100 }),
    "Deployments", (data) => data?.result?.deployments);
  const versionRows = requireResult(await reads.script(worker, "versions", { per_page: 100 }),
    "Versions", (data) => data?.result?.items);
  const timeline = list(deployments).filter((entry) => Number.isFinite(Date.parse(entry?.created_on)))
    .sort((a, b) => Date.parse(a.created_on) - Date.parse(b.created_on));
  const badDeploy = timeline.findLast((entry) => Date.parse(entry.created_on) < fault + MINUTE);
  const goodDeploy = timeline.findLast((entry) => Date.parse(entry.created_on) < rollback + MINUTE);
  const goodId = liveVersion(goodDeploy);
  const badId = liveVersion(badDeploy);
  if (minuteKey(goodDeploy?.created_on) !== rollback || !UUID.test(goodId ?? "") || !UUID.test(badId ?? "") || goodId === badId) {
    throw new Error("Could not find distinct fault and rollback versions. Check the fault and rollback times.");
  }
  const before = timeline.findLast((entry) => Date.parse(entry.created_on) < Date.parse(badDeploy.created_on)
    && liveVersion(entry) === goodId);
  if (!before) throw new Error("Could not find the good deployment before the fault.");
  const ids = new Map([[goodId, fixtureId(1, 1)], [badId, fixtureId(1, 2)]]);
  const relative = (value, fallback) => Number.isFinite(Date.parse(value)) ? minuteKey(value) / MINUTE - fault / MINUTE : fallback;

  async function version(id, deploy) {
    const listed = list(versionRows).find((row) => row?.id === id);
    const detail = listed?.annotations?.["workers/tag"] ? undefined
      : (await reads.script(worker, `versions/${id}`)).data?.result;
    const row = { ...listed, ...detail };
    if (!Number.isSafeInteger(row.number)) throw new Error("Missing version number in Workers version history.");
    const tag = row.annotations?.["workers/tag"] ?? deploy.annotations?.["workers/tag"];
    const source = row.metadata?.source;
    return {
      id: ids.get(id),
      offsetMin: relative(row.metadata?.created_on, relative(deploy.created_on, 0)),
      number: row.number,
      metadata: { created_on: PLACEHOLDER_TIME, ...(SOURCES.includes(source) ? { source } : {}) },
      ...(/^[0-9a-f]{7,40}$/i.test(tag ?? "") ? { annotations: { "workers/tag": tag } } : {}),
    };
  }
  const good = await version(goodId, before);
  const bad = await version(badId, badDeploy);
  const fixtureDeployments = [before, badDeploy].map((entry, index) => ({
    id: fixtureId(2, index + 1),
    created_on: PLACEHOLDER_TIME,
    offsetMin: relative(entry.created_on, 0),
    source: SOURCES.includes(entry.source) ? entry.source : "unknown",
    strategy: "percentage",
    versions: list(entry.versions).filter((item) => ids.has(item?.version_id)).map((item) => ({
      version_id: ids.get(item.version_id),
      percentage: count(item.percentage),
    })),
  }));
  // Every deployment's time, recorded or not: the audit entries are judged against all of them.
  const deployed = timeline.map((entry) => Date.parse(entry.created_on));
  return { versions: { good, bad }, deployments: fixtureDeployments, ids, deployed };
}

/**
 * An audit entry's uri for this Worker without the account or any id. Paths the change ranking
 * drops (NOT_A_CHANGE in audit-rules.mjs: uploads, deployments, versions and tails) keep their
 * shape; anything else under the script becomes /settings. That includes a script-settings patch
 * on its own (recordAudit leaves out a deploy's), so the replay, whose times are whole minutes,
 * can't fold it into a deployment it then seems to follow within 2 minutes.
 */
function scriptUri(uri, worker) {
  const match = auditPath(uri).match(/\/workers\/scripts\/([^/]+)(.*)$/);
  if (!match || match[1] !== worker) return undefined;
  const script = `/workers/scripts/${worker}`;
  const rest = match[2];
  if (!NOT_A_CHANGE.test(script + rest)) return `${script}/settings`;
  return script + rest.replace(/^\/(versions|tails)\/[^/]+$/, "/$1");
}

/**
 * The entries nearest `fault` (ties go to the earlier one) up to the `limit`th that `counts`,
 * newest first. Entries `counts` rejects are kept on the way without using up the limit. Each time
 * is parsed once.
 */
function nearestToFault(entries, fault, limit, counts = () => true) {
  const near = entries.map((entry) => ({ entry, time: Date.parse(entry.action.time) }))
    .sort((a, b) => Math.abs(a.time - fault) - Math.abs(b.time - fault) || a.time - b.time);
  const picked = [];
  let counted = 0;
  for (const item of near) {
    if (counted === limit) break;
    picked.push(item);
    if (counts(item.entry)) counted++;
  }
  return picked.sort((a, b) => b.time - a.time).map(({ entry }) => entry);
}

/**
 * The audit log from 6 hours before the fault, newest first: the entries nearest the fault the
 * ranking can consider, up to the 20th it would list. So not views, not another Worker's entries
 * (named as the ranking names them, by auditWorker), not an account call that changes nothing
 * (accountNotAChange: reads Cloudflare logs as creates, a deploy's asset upload or Workflows, which
 * the replay, given no uri for them, couldn't leave out by itself), and not an entry that names no
 * Worker in a scope other than ACCOUNT_SCOPES. Entries the ranking drops itself (uploads,
 * deployments, versions, tails, failures) are recorded in shape but don't count toward the 20, so
 * they can't crowd out a change a live scan would list. `deployed` is every
 * deployment's time, recorded or not: the settings, subdomain and schedules writes of a deploy (a
 * rehearsal's, the rollback's) are left out here, by the times to the second, since the fixture
 * keeps only two deployments for the replay to judge by.
 */
async function recordAudit(reads, worker, fault, end, deployed) {
  const since = iso(fault - 6 * 60 * MINUTE);
  const before = iso(end);
  const reply = await reads.audit({ since, before, limit: 500, direction: "desc" });
  const audit = requireResult(reply, "Audit log", (data) => data?.result);
  const kept = list(audit).filter((entry) => {
    const time = Date.parse(entry?.action?.time);
    if (!Number.isFinite(time) || !["create", "update", "delete"].includes(entry.action.type)) return false;
    // Before naming, in the ranking's order: a call that changes nothing is dropped whoever it names.
    if (accountNotAChange(entry)) return false;
    const named = auditWorker(entry);
    if (named && named !== worker) return false;
    const scope = typeof entry.resource?.scope === "string" ? entry.resource.scope.trim().toLowerCase() : "";
    if (!named && scope && !ACCOUNT_SCOPES.includes(scope)) return false;
    return !deploySettings(entry, deployed);
  });
  const listed = (entry) => entry.action.result === "success" && !notAChange(entry);
  return nearestToFault(kept, fault, 20, listed).map((entry, index) => {
    const type = entry.resource?.type;
    const product = entry.resource?.product;
    const uri = scriptUri(entry.raw?.uri, worker);
    // An entry named by its resource, or by a services path, gets a resource the replay names it by.
    const byResource = !uri && auditWorker(entry) === worker;
    // A description is account text and is left out, except a tail session's, which the ranking
    // drops an entry without a uri by. A tail's end names its Worker: always this one's here.
    const described = typeof entry.action.description === "string" ? entry.action.description.replace(/\s+/g, " ").trim() : "";
    const description = TAIL_SESSION.test(described) ? described.replace(/^(finished tailing logs for script ).+$/i, `$1${worker}`) : "";
    return {
      id: fixtureId(3, index + 1),
      offsetMin: minuteKey(entry.action.time) / MINUTE - fault / MINUTE,
      action: {
        type: entry.action.type,
        time: PLACEHOLDER_TIME,
        result: entry.action.result === "success" ? "success" : "failure",
        ...(description ? { description } : {}),
      },
      resource: byResource ? { product: "workers", type: "script", id: worker } : {
        ...(["workers", "dns", "waf", "rulesets"].includes(product) ? { product } : {}),
        ...(["secret", "script", "worker", "route", "dns_record", "ruleset", "settings"].includes(type) ? { type } : {}),
        ...(entry.resource?.id === worker ? { id: worker } : {}),
      },
      ...(uri ? { raw: { uri } } : {}),
    };
  });
}

function recordExceptions(events, worker, ids) {
  return list(events).filter((event) => event?.$metadata?.error).map((event, index) => {
    const details = event.$workers;
    const id = ids.get(details?.scriptVersion?.id);
    const path = requestPath(details?.event?.request?.path) ?? requestPath(details?.event?.request?.url);
    const status = safeStatus(details?.event?.response?.status);
    const error = typeof event.$metadata.error === "string"
      && event.$metadata.error.match(/^(Error|TypeError|RangeError|ReferenceError|SyntaxError|AbortError)(?=[:\s]|$)/)?.[1];
    return {
      timestamp: 0,
      $metadata: { id: fixtureId(4, index + 1), service: worker, error: error || "Worker exception" },
      $workers: {
        scriptName: worker,
        outcome: safeOutcome(details?.outcome),
        ...(id ? { scriptVersion: { id } } : {}),
        event: {
          ...(path ? { request: { path } } : {}),
          ...(status ? { response: { status } } : {}),
        },
      },
    };
  });
}

export async function recordFixture(env, { worker, fault, rollback, now = Date.now(), fetcher = fetch }) {
  const problem = credentialProblem(env);
  if (problem) throw new Error(problem);
  if (!WORKER_NAME.test(worker ?? "") || !ISO_TIME.test(fault ?? "") || !ISO_TIME.test(rollback ?? "")) {
    throw new Error("Give --worker, --fault <ISO> and --rollback <ISO>.");
  }
  const start = minuteKey(fault);
  const rollbackMinute = minuteKey(rollback);
  const recovered = rollbackMinute + MINUTE;
  const end = recovered + 10 * MINUTE;
  if (!Number.isFinite(start) || !Number.isFinite(rollbackMinute) || rollbackMinute < start + MINUTE || recovered - start > 360 * MINUTE) {
    throw new Error("Use valid times in order, with the fault and rollback in different minutes and at most 6 hours apart.");
  }
  if (end > now - 2 * MINUTE) throw new Error("Wait until 10 full recovery minutes and 2 minutes of analytics lag have passed.");
  const reads = cloudflareReads(env, fetcher);
  const { versions, deployments, ids, deployed } = await history(reads, worker, start, rollbackMinute, end);
  const baseline = await recordMinutes(reads, worker, start - 30 * MINUTE, start, "good");
  const faultMinutes = await recordMinutes(reads, worker, start, recovered, "bad");
  const recovery = await recordMinutes(reads, worker, recovered, end, "good");
  if (![baseline, faultMinutes, recovery].every((segment) => segment.some((row) => row.graphql.sum.requests > 0))) {
    throw new Error("Analytics returned no requests in at least one segment. Check the Worker and the recorded times.");
  }
  // Without Logs rows the replay has no paths or HTTP statuses, so don't write the fixture silently.
  if (![baseline, faultMinutes, recovery].every((segment) => segment.some((row) => row.logs.length > 0))) {
    throw new Error("Workers Logs returned no request groups in at least one segment while Analytics counted requests. Check that Workers Logs is on, then run check:cloudflare.");
  }
  const events = requireResult(await reads.telemetry("query", exceptionsBody(readWindow(worker, start, recovered))),
    "Workers Logs exceptions", (data) => data?.result?.events?.events);
  const fixture = {
    recorded: "Recorded from Cloudflare during a demo run. Times and identifiers replaced.",
    worker,
    faultOffsetMin: 0,
    versions,
    deployments,
    audit: await recordAudit(reads, worker, start, end, deployed),
    segments: { baseline, fault: faultMinutes, recovered: recovery },
    exceptions: recordExceptions(events, worker, ids),
  };
  const serialized = JSON.stringify(fixture, null, 2);
  const secrets = [env.CLOUDFLARE_READ_TOKEN, env.CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_READ_ACCOUNT_ID, env.CLOUDFLARE_ACCOUNT_ID];
  if (secrets.some((secret) => secret?.trim() && serialized.includes(secret.trim()))) {
    throw new Error("The fixture still contains a credential or account identifier.");
  }
  return fixture;
}

async function main() {
  const argv = process.argv.slice(2);
  const { varsPath, varsNamed } = parseArgs(argv);
  const env = buildEnv(varsPath, varsNamed);
  if (fixesSoFar()) {
    process.exitCode = 1;
    return;
  }
  const arg = (name) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
  try {
    const fixture = await recordFixture(env, { worker: arg("--worker"), fault: arg("--fault"), rollback: arg("--rollback") });
    const directory = new URL(".", FIXTURE);
    await mkdir(directory, { recursive: true });
    const temporary = new URL(`checkout-5xx-recorded.${randomUUID()}.tmp`, directory);
    try {
      await writeFile(temporary, JSON.stringify(fixture, null, 2) + "\n", { flag: "wx" });
      await rename(temporary, FIXTURE);
    } finally {
      await rm(temporary, { force: true });
    }
    console.log("Wrote src/worker/signals/fixtures/checkout-5xx-recorded.json.");
  } catch (error) {
    // The recorder's own errors contain only labels. System errors can include paths.
    console.error(`FIX  ${error instanceof Error && !error.code ? error.message : "Could not write the Cloudflare fixture."}`);
    process.exitCode = 1;
  }
}

const startedAs = process.argv[1] ? resolve(process.argv[1]) : "";
if (startedAs.toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) await main();
