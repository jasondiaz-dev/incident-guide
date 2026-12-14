import { describe, expect, it } from "vitest";
import { blankIncident, type Incident } from "../../shared/incident";
import { cloudflareChanges } from "../changes/cloudflare";
import type { ScanPlan } from "../changes/config";
import { findChanges } from "../changes/scan";
import { readImpact, readSignals } from "./check";
import { impactText } from "./findings";
import recordedJson from "./fixtures/checkout-5xx-recorded.json";
import { simulatedCloudflare, SIMULATED_WORKER } from "./simulated";
import { applySignalsRead } from "./state";
import type { CloudflareFixture, DashboardLinks, SimulatedCloudflareTarget } from "./types";

/**
 * #19's checks on the real 2026-12-13 run (checkout-5xx-recorded.json): the bad deploy at the fault
 * minute, 15 minutes of failures, and the rollback 14 min 58 s later. The replay ends the fault at
 * ceil(rollback) + 1 minute, but the recorder ended it at floor(rollback) + 1, so the two agree only on a
 * whole-minute rollback: the rollback is at exactly the fault + 14 min here, and the replay serves
 * the 15 recorded fault minutes.
 */
const recorded = recordedJson as CloudflareFixture;
const MINUTE = 60_000;
const faultMs = Date.parse("2026-12-13T12:00:00.000Z");
const at = (minutes: number) => new Date(faultMs + minutes * MINUTE).toISOString();
const target: SimulatedCloudflareTarget = { source: "simulated", service: "checkout", worker: SIMULATED_WORKER };
const links: DashboardLinks = {
  metrics: "https://dash.example.test/metrics", logs: "https://dash.example.test/logs",
  deployments: "https://dash.example.test/deployments", auditLog: "https://dash.example.test/audit", workers: "",
};
const BAD = recorded.versions.bad.id;
const GOOD = recorded.versions.good.id;
const BAD_TAG = "ff79b37";
// The recorder scrubs the ids, so the findings name a version by its id's first seven characters.
const BAD_REF = BAD.slice(0, 7);
const GOOD_TAG = "5322486";
const rollbackAt = at(14);
const IMPACT = "93 of 372 requests failed (25.0%) over 15 min.";

const sum = (rows: typeof recorded.segments.fault, key: "requests" | "errors") =>
  rows.reduce((total, row) => total + row.graphql.sum[key], 0);
const requests = sum(recorded.segments.fault, "requests");
const failed = sum(recorded.segments.fault, "errors");

const client = (now: number, rollback?: string) =>
  simulatedCloudflare({ faultAt: at(0), now, fixture: recorded, ...(rollback ? { rollbackAt: rollback } : {}) });
const context = (now: number) => ({ now: new Date(now), demo: true, inputs: "inputs", target, links });
/** Reported 4 minutes after the fault, as the simulated anchor assumes. */
const reported: Incident = { ...blankIncident("recorded", new Date(at(6))), startedAt: at(4), detectedAt: at(6), timeZone: "UTC", service: "checkout" };

describe("the recorded run, replayed", () => {
  it("holds the recorded totals", () => {
    expect([requests, failed]).toEqual([372, 93]);
    expect(recorded.segments.fault).toHaveLength(15);
    expect(recorded.versions.bad.annotations?.["workers/tag"]).toBe(BAD_TAG);
    expect(recorded.versions.good.annotations?.["workers/tag"]).toBe(GOOD_TAG);
  });

  it("finds the onset, /checkout, the recorded error rate and a dashboard link", async () => {
    const now = faultMs + 12 * MINUTE;
    const read = await readSignals(client(now), target, reported, { now: new Date(now) });
    expect(read.rollback).toBeUndefined();
    const { incident, added } = applySignalsRead(reported, read, context(now));
    expect(Math.abs(Date.parse(incident.metrics!.onset!) - faultMs)).toBeLessThanOrEqual(MINUTE);
    expect(incident.metrics).toMatchObject({ phase: "elevated" });
    const summary = added[0]!.summary;
    expect(summary).toContain("/checkout");
    expect(summary).toContain(`Version ${BAD_REF} carries 100% of failures.`);
    expect(read.breakdown.versions).toEqual([expect.objectContaining({ id: BAD })]);
    expect(read.breakdown.paths.find((path) => path.path === "/checkout")).toBeDefined();
    expect(added[0]!.links).toEqual(expect.arrayContaining([expect.objectContaining({ url: links.logs })]));
  });

  it("notices the recovery from the metrics after the rollback, and counts 93 of 372 as the impact", async () => {
    const now = faultMs + 30 * MINUTE;
    const record: Incident = { ...reported, startedAt: at(0), metrics: { status: "done", at: at(12), detail: "", checks: 1, worker: SIMULATED_WORKER, onset: at(0), reportedStart: at(4) } };
    const read = await readSignals(client(now, rollbackAt), target, record, { now: new Date(now) });
    expect(read.rollback).toEqual({ at: rollbackAt, versionId: GOOD, versionNumber: recorded.versions.good.number });
    const { incident, added } = applySignalsRead(record, read, context(now));
    expect(incident.metrics).toMatchObject({ phase: "recovered", recoveredAt: at(15) });
    const recovery = added.find((signal) => signal.kind === "recovery")?.summary;
    expect(recovery).toContain("A rollback deployment at 12:14 UTC put version 1 back.");
    expect(recovery).toContain(IMPACT);

    const impact = await readImpact(client(now, rollbackAt), { worker: SIMULATED_WORKER, from: at(0), to: at(15) }, "metrics");
    expect(impact.impact).toMatchObject({ failedRequests: failed, requests, minutes: 15, from: at(0), to: at(15) });
    expect(impactText(impact.impact)).toBe(IMPACT);
    expect(impact.partial).toBe(false);
  });

  it("ranks the bad deployment first, leaves the audit entries out, and suggests the rollback", async () => {
    const now = faultMs + 30 * MINUTE;
    const metrics = {
      status: "done" as const, at: at(12), detail: "", worker: SIMULATED_WORKER, simulated: true as const, phase: "elevated" as const, onset: at(0),
      versions: [{ id: BAD, number: recorded.versions.bad.number, requests, failed }], checks: 1,
    };
    const incident: Incident = { ...reported, startedAt: at(4), metrics };
    const plan: ScanPlan = {
      source: "none", service: "checkout", scopes: [], windowHours: 24 * 7, simulated: true, cloudflare: target,
      githubSkip: "GitHub isn't connected", linkRepos: [],
    };
    const result = await findChanges({} as Env, incident, plan, {
      now,
      cloudflareFor: () => cloudflareChanges(client(now), { worker: SIMULATED_WORKER, service: "checkout" }, links),
      writeReasons: async (_env, _incident, changes) => changes.map((change) => `reason for ${change.ref}`),
    });
    expect(result.found.map(({ kind, ref }) => [kind, ref])).toEqual([["deploy", `deploy ${BAD_REF}`]]);
    const [top] = result.found;
    expect(top).toMatchObject({ source: "cloudflare", where: SIMULATED_WORKER, status: "suspected", confidence: "high" });
    expect(top).not.toHaveProperty("commitUrl");
    expect(top!.evidence).toBe(`deployed in the onset minute; its version ${BAD_REF} carries 100% of failures`);
    expect(top!.suggestedFix).toContain(`version ${GOOD.slice(0, 7)} (${GOOD_TAG})`);
    expect(top!.suggestedFix).toContain(SIMULATED_WORKER);
  });
});
