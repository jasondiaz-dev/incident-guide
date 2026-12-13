import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IncidentSnapshot } from "../src/shared/incident";
import type { IncidentAgent } from "../src/worker/agents/incident-agent";
import { scanAnchor } from "../src/worker/changes/score";
import { incidentPromptContext } from "../src/worker/llm/prompt";
import { clock } from "../src/worker/signals/findings";
import { SIMULATED_FIXTURE_URL } from "../src/worker/signals/links";
import { WATCH } from "../src/worker/signals/state";
import { CloudflareError, TELEMETRY_QUERY_IDS, type CloudflareClient } from "../src/worker/signals/types";
import { agent, chat, feed, metricsChecked, newId, postChat, record, settled, simulatedPosts, storedRecord, WORKSPACE } from "./app";
import { fakeWorkersAI, systemPrompt, type ChatRequest, type ModelReply } from "./fake-ai";

/**
 * The Cloudflare metrics watch (#19), end to end in the Workers runtime, with simulated Cloudflare
 * on (this file's Vitest project, workers-cloudflare, binds SIMULATED_CHANNELS with "cloudflare",
 * as wrangler.jsonc has it). The stand-in replays recorded checkout-5xx metrics for acme-checkout:
 * the fault starts 4 minutes before the reported start's minute, with 5 and 6 of 30 requests
 * failing in turn (16.7% at the onset minute, 20.0% at the peak, 18.3% pooled over whole pairs of
 * minutes) against a baseline of 1 failure in 30 minutes (0.1%). A stated mitigation places the
 * rollback deployment (back to version 41), and errors stop from the minute after it.
 */

afterEach(() => vi.restoreAllMocks());

const MINUTE = 60_000;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * MINUTE).toISOString();
const minutesFrom = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * MINUTE).toISOString();
const floorMinute = (iso: string) => new Date(Math.floor(Date.parse(iso) / MINUTE) * MINUTE).toISOString();
/** "HH:MM" in UTC, the time zone the test chats in. */
const hhmm = (iso: string) => iso.slice(11, 16);

function inside<T>(id: string, fn: (instance: IncidentAgent) => T | Promise<T>): Promise<T> {
  return agent(id).then((stub) => runInDurableObject(stub, fn));
}

type FakeAI = ReturnType<typeof fakeWorkersAI>;

/**
 * Opens a checkout incident reported as failing since 20 minutes ago (or `ago`; 0 gives no time),
 * waits for the opening Workflow (its metrics check and look for changes included), and leaves
 * `later` for the next turns.
 */
async function openCheckout(later: ModelReply[] = [], service = "checkout", ago = 20) {
  const reported = minutesAgo(ago);
  const ai = fakeWorkersAI([
    {
      calls: [
        { name: "add_timeline_event", args: { kind: "detection", text: "Checkout returns 5xx.", at: reported } },
        { name: "set_service", args: { service } },
      ],
    },
    { text: "Recorded. I'm checking the metrics and recent changes." },
    ...later,
  ]);
  const id = newId();
  await chat(id, `${service === "checkout" ? "Checkout" : "Payments"} 5xx ${ago ? `since ${hhmm(reported)}` : "right now"}`, { author: "Sam" });
  const state = await settled(id);
  return { id, state, ai, reported };
}

/**
 * A turn that sets the status to monitoring, and the reply after it. Its `at` is filled in once
 * the onset is known (the fake reads a call's args when the model is asked).
 */
function monitoringTurns(): { turns: ModelReply[]; args: { status: string; at: string } } {
  const args = { status: "monitoring", at: "" };
  return { turns: [{ calls: [{ name: "set_status", args }] }, { text: "Set to monitoring." }], args };
}

/** The rollback took effect 14.5 minutes after the onset, about 10 minutes before now. */
const rollbackAfter = (onset: string) => new Date(Date.parse(onset) + 14.5 * MINUTE).toISOString();

/** The feed's notices for metric findings. */
async function metricNotices(id: string): Promise<string[]> {
  return (await feed(id)).filter((line) => line.startsWith("notice: Errors on acme-checkout"));
}

/** What simulated Slack and Jira posted for metric findings. */
async function metricPosts(id: string): Promise<{ slack: string[]; jira: string[] }> {
  const posts = await simulatedPosts(id);
  return {
    slack: posts.filter((post) => post.startsWith("slack: **Metrics:**")),
    jira: posts.filter((post) => post.startsWith("jira: Comment: Errors on acme-checkout")),
  };
}

/** The booked metrics checks. */
async function booked(id: string) {
  return inside(id, (instance) => instance.getSchedules().filter((schedule) => schedule.callback === "metricsCheckDue"));
}

/** The booked metrics checks still to come: alarms don't fire on their own here, so one past due just waits. */
async function upcoming(id: string) {
  const now = Math.floor(Date.now() / 1000);
  return (await booked(id)).filter((schedule) => schedule.time > now);
}

/** Cancels every booked metrics check, so what a step books next can be told apart. */
async function cancelBooked(id: string): Promise<void> {
  await inside(id, async (instance) => {
    for (const schedule of instance.getSchedules()) {
      if (schedule.callback === "metricsCheckDue") await instance.cancelSchedule(schedule.id);
    }
  });
}

/** The watch has stopped: it made as many checks as it may, and nothing is booked. */
async function stopWatch(id: string): Promise<void> {
  await inside(id, (instance) => {
    instance.setState({ ...instance.state, metrics: { ...instance.state.metrics!, checks: WATCH.MAX_CHECKS_SIMULATED } });
  });
  await cancelBooked(id);
  expect(await booked(id)).toEqual([]);
}

/** Runs a watch poll now, as the scheduler would, and waits for it to finish. */
async function watchPoll(id: string): Promise<IncidentSnapshot["state"]> {
  const since = new Date().toISOString();
  await inside(id, (instance) => instance.metricsCheckDue({ reason: "watch", since: Date.now() }));
  return vi.waitFor(
    async () => {
      const state = await record(id);
      if (!state.metrics || state.metrics.status === "running" || Date.parse(state.metrics.at) < Date.parse(since)) throw new Error("still checking");
      return state;
    },
    { timeout: 10_000, interval: 50 },
  );
}

/** The chat-model requests whose system prompt starts with `prefix`. */
function promptsStarting(ai: FakeAI, prefix: string): ChatRequest[] {
  return ai.run.mock.calls
    .map(([, input]) => input as ChatRequest)
    .filter((input) => Array.isArray(input?.messages) && systemPrompt(input).startsWith(prefix));
}

function contentText(request: ChatRequest): string {
  return request.messages
    .map(({ content }) =>
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("")
          : "",
    )
    .join("\n");
}

/** The tool outputs in a chat reply's event stream. */
function toolOutputs(body: string): string[] {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: {") && line.includes('"tool-output-available"'))
    .map((line) => JSON.stringify((JSON.parse(line.slice(6)) as { output: unknown }).output));
}

describe("the opening's metrics check", () => {
  it("finds the onset, moves the start to it, and tells every channel once", async () => {
    expect(env.SIMULATED_CHANNELS).toBe("slack,jira,github,cloudflare");
    const { id, state, reported } = await openCheckout();
    const onset = minutesFrom(floorMinute(reported), -4);

    expect(state.opening.steps.find((step) => step.name === "signals")).toMatchObject({
      status: "done",
      detail: `Errors on acme-checkout (simulated) rose at ${clock(onset, "UTC")}`,
    });
    expect(state.metrics).toMatchObject({
      status: "done",
      worker: "acme-checkout",
      simulated: true,
      source: "metrics",
      phase: "elevated",
      onset,
      peakRate: 0.2,
      checks: 1,
      simulatedFaultAt: onset,
    });
    expect(Date.parse(state.metrics!.reportedStart!)).toBe(Date.parse(reported));
    // The start moved to the onset; when it was detected (reported) didn't.
    expect(state.startedAt).toBe(onset);
    expect(Date.parse(state.detectedAt!)).toBeGreaterThan(Date.parse(reported));
    expect(state.status).toBe("investigating");

    const findings = state.timeline.filter((entry) => entry.source === "cloudflare");
    expect(findings).toEqual([expect.objectContaining({ kind: "finding", at: onset })]);

    expect(state.signals).toHaveLength(1);
    const [signal] = state.signals;
    expect(signal).toMatchObject({ kind: "onset", at: onset, worker: "acme-checkout", simulated: true, dashboardUrl: SIMULATED_FIXTURE_URL });
    expect(signal!.summary).toContain("rose from 0.1% to 16.7%");
    // Errors are still elevated, so the window stays open, and each part is a sentence of its own.
    expect(signal!.summary).toContain(`Elevated since ${clock(onset, "UTC")} (read through `);
    expect(signal!.summary).not.toContain("Failures from");
    expect(signal!.summary).toMatch(/ Failing path: \/checkout, [\d.]+% of its requests \(100% of failures\)\. Version 7f3a9c1 carries 100% of failures\. /);
    expect(signal!.summary).toMatch(/ Top exception \(from Workers Logs\): “payment provider timed out after 2000 ms”, \d+ times\./);
    expect(signal!.summary).not.toMatch(/\. [a-z]/);
    expect(signal!.summary).toContain(`Start time moved from ${clock(reported, "UTC")} to ${clock(onset, "UTC")}`);
    expect(findings[0]!.text).toBe(signal!.summary);

    // One post per simulated channel, and one notice in the feed, each with the simulated link.
    const posts = await metricPosts(id);
    expect(posts.slack).toHaveLength(1);
    expect(posts.jira).toHaveLength(1);
    expect(posts.slack[0]).toContain(`(simulated) [Dashboard](${SIMULATED_FIXTURE_URL})`);
    const notices = await metricNotices(id);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(`[Metrics \\(simulated\\)](${SIMULATED_FIXTURE_URL})`);
  });

  it("finds the onset at open when the report gives no time, and never says there was no spike", async () => {
    const { id, state, reported } = await openCheckout([], "checkout", 0);
    // The fault starts five minutes before the minute of the first read (four before the report's
    // minute when the read comes a minute later), so that read holds a run long enough to call.
    const onset = state.metrics!.onset!;
    const reportedMinute = Date.parse(floorMinute(reported));
    expect(Date.parse(onset)).toBeGreaterThanOrEqual(reportedMinute - 5 * MINUTE);
    expect(Date.parse(onset)).toBeLessThanOrEqual(reportedMinute - 4 * MINUTE);
    expect(state.metrics).toMatchObject({ status: "done", phase: "elevated", simulatedFaultAt: onset });
    expect(state.startedAt).toBe(onset);
    expect(state.signals.map((signal) => signal.kind)).toEqual(["onset"]);
    expect(state.opening.steps.find((step) => step.name === "signals")).toMatchObject({
      status: "done",
      detail: `Errors on acme-checkout (simulated) rose at ${clock(onset, "UTC")}`,
    });
    const posts = await metricPosts(id);
    expect(posts.slack).toHaveLength(1);
    expect([...posts.slack, ...posts.jira].join("\n")).not.toContain("No sustained error spike");
    expect(await metricNotices(id)).toHaveLength(1);
  });

  it("updates the opening's signals step when a later check calls what the first one couldn't", async () => {
    const { id, state } = await openCheckout();
    const found = state.opening.steps.find((step) => step.name === "signals");
    // As if the opening's read had held too few elevated minutes to call an onset.
    await inside(id, (instance) => {
      const { opening, metrics } = instance.state;
      const steps = opening.steps.map((step) => step.name === "signals" ? { ...step, detail: "Errors on acme-checkout (simulated) rising; confirming" } : step);
      instance.setState({ ...instance.state, metrics: { ...metrics!, phase: "rising" }, opening: { ...opening, steps } });
    });
    const after = await watchPoll(id);
    expect(after.metrics!.phase).toBe("elevated");
    expect(after.opening.steps.find((step) => step.name === "signals")).toEqual(found);
  });

  it("anchors the look for changes at the onset, with the Worker's deploy folded into PR #48", async () => {
    const { id, state } = await openCheckout();
    const onset = state.metrics!.onset!;
    // PR #48 is GitHub's, but it carries Cloudflare's deploy: the notice names both sources it read.
    const changeNotices = (await feed(id)).filter((line) => line.startsWith("notice: Changes worth a look"));
    expect(changeNotices).toHaveLength(1);
    expect(changeNotices[0]).toContain(
      String.raw`(leads to check, not confirmed causes) from acme/checkout \(simulated\) and acme-checkout \(simulated Cloudflare\):`,
    );
    expect(changeNotices[0]).not.toContain("GitHub history");

    expect(state.opening.steps.map((step) => step.name).filter((name) => name === "signals" || name === "changes")).toEqual(["signals", "changes"]);
    const [top] = state.suspectedChanges;
    expect(top).toMatchObject({ ref: "PR #48", kind: "deploy", score: 0.98, at: minutesFrom(onset, -2) });
    expect(top).toMatchObject({
      confidence: "high",
      evidence: expect.stringMatching(/^deployed 2 min before the onset; its version 7f3a9c1 carries \d+% of failures$/),
      suggestedFix: expect.stringMatching(/^Roll back acme-checkout to version [0-9a-f]{7}( \([0-9a-z]+\))?, the one live before this deploy; then revert PR #48$/),
    });
    // The Cloudflare deployment of version 7f3a9c1 names PR #48, so it isn't a change of its own.
    expect(state.suspectedChanges.filter((change) => change.ref.includes("7f3a9c1"))).toEqual([]);
    expect(state.changeScan).toMatchObject({ status: "done", githubSimulated: true, cloudflareSimulated: true });
    expect(state.changeScan!.detail).toContain("acme-checkout (simulated Cloudflare)");
  });

  it("adds nothing when the watch reads the same minutes again", async () => {
    const { id, state } = await openCheckout();
    const posts = await metricPosts(id);
    const notices = await metricNotices(id);

    const again = await watchPoll(id);
    expect(again.metrics).toMatchObject({ status: "done", onset: state.metrics!.onset, checks: 2 });
    expect(again.signals).toEqual(state.signals);
    expect(again.timeline.filter((entry) => entry.source === "cloudflare")).toHaveLength(1);
    expect(await metricPosts(id)).toEqual(posts);
    expect(await metricNotices(id)).toEqual(notices);
    // The next poll is booked.
    expect(await upcoming(id)).toHaveLength(1);
  });

  it("books the next poll no sooner than Cloudflare asked, even when the read went on without the limited part", async () => {
    // Codex's review of #58: a 429 on a breakdown became a note, so the watch kept polling every minute.
    const { id } = await openCheckout();
    await inside(id, (instance) => {
      const agent = instance as unknown as { metricsClient: (...args: unknown[]) => CloudflareClient };
      const original = agent.metricsClient.bind(instance);
      agent.metricsClient = (...args) => {
        const inner = original(...args);
        let retryAfter: number | undefined;
        return {
          accountId: inner.accountId,
          simulated: inner.simulated,
          get calls() { return inner.calls; },
          get retryAfter() { return retryAfter; },
          get: (path, query) => inner.get(path, query),
          graphql: (operation, query, variables) => inner.graphql(operation, query, variables),
          telemetry: async (endpoint, body) => {
            if ("queryId" in body && body.queryId === TELEMETRY_QUERY_IDS.exceptions) {
              retryAfter = 600;
              throw new CloudflareError("rate_limited", "Cloudflare is rate limiting reads.", { status: 429, retryAfter });
            }
            return inner.telemetry(endpoint, body);
          },
        };
      };
    });
    await cancelBooked(id);

    const polled = await watchPoll(id);
    expect(polled.metrics).toMatchObject({ status: "done", checks: 2 });
    const [next] = await upcoming(id);
    expect(next!.time - Math.floor(Date.now() / 1000)).toBeGreaterThanOrEqual(600 - 5);

    // The pause is for that poll only: the one after it keeps the usual pace.
    await cancelBooked(id);
    await inside(id, (instance) => {
      delete (instance as unknown as { metricsClient?: unknown }).metricsClient;
    });
    await watchPoll(id);
    const [after] = await upcoming(id);
    expect(after!.time - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(WATCH.QUIET_S);
  });

  it("skips a service the stand-in doesn't cover, and says why", async () => {
    const { state } = await openCheckout([], "payments");
    const skip = "No Worker is mapped to payments (simulated Cloudflare covers checkout)";
    expect(state.opening.steps.find((step) => step.name === "signals")).toMatchObject({ status: "skipped", detail: skip });
    expect(state.metrics).toMatchObject({ status: "skipped", detail: skip });
    expect(state.signals).toEqual([]);
    expect(state.timeline.filter((entry) => entry.source === "cloudflare")).toEqual([]);
  });
});

describe("a new service", () => {
  it("puts the start the onset moved back to the reported one when the new service has no Worker", async () => {
    const opened = await openCheckout([{ calls: [{ name: "set_service", args: { service: "payments" } }] }, { text: "Updated the service." }]);
    const { id } = opened;
    const { onset, reportedStart } = opened.state.metrics!;
    expect(opened.state.startedAt).toBe(onset);

    const since = new Date().toISOString();
    await chat(id, "It's payments, not checkout", { author: "Sam" });
    const state = await metricsChecked(id, since);
    expect(state.service).toBe("payments");
    expect(state.metrics).toMatchObject({ status: "skipped", detail: "No Worker is mapped to payments (simulated Cloudflare covers checkout)" });
    expect(state.metrics!.onset).toBeUndefined();
    // Checkout's onset no longer sets the start, the change scan's anchor or the postmortem; a
    // later onset may move the start (and record the reported one) again.
    expect(state.startedAt).toBe(reportedStart);
    expect(state.metrics!.reportedStart).toBeUndefined();
    expect(scanAnchor(state)).toBe(Date.parse(reportedStart!));
    // Checkout's findings go too, so the timeline, the prompts and the postmortem don't keep a
    // "Start time moved" for a payments incident.
    expect(opened.state.signals).toHaveLength(1);
    expect(state.signals).toEqual([]);
    expect(state.timeline.filter((entry) => entry.source === "cloudflare")).toEqual([]);
    // Moving the start back books no further check: the record already says why it is skipped.
    expect(await booked(id)).toEqual([]);
  });

  it("drops another Worker's onset from the start before reading the new Worker", async () => {
    const { id, state: opened } = await openCheckout();
    const { onset, reportedStart } = opened.metrics!;
    // The last read was of another Worker, whose onset an hour earlier moved the start.
    const otherOnset = minutesFrom(onset!, -60);
    const text = "Errors on acme-other rose. Start time moved.";
    await inside(id, (instance) => {
      const { state } = instance;
      instance.setState({
        ...state,
        startedAt: otherOnset,
        metrics: { ...state.metrics!, worker: "acme-other", onset: otherOnset },
        signals: [...state.signals, { ...state.signals[0]!, at: otherOnset, worker: "acme-other", summary: `${text} Resolve once you're sure it holds.` }],
        timeline: [...state.timeline, { at: otherOnset, kind: "finding", source: "cloudflare", text }],
      });
    });

    const state = await watchPoll(id);
    // The start went back to the reported one, so checkout's own onset moves it.
    expect(state.metrics).toMatchObject({ status: "done", worker: "acme-checkout", onset, reportedStart });
    expect(state.startedAt).toBe(onset);
    // Only checkout's findings are left.
    expect(state.signals.map((signal) => [signal.worker, signal.at])).toEqual([["acme-checkout", onset]]);
    expect(state.timeline.filter((entry) => entry.source === "cloudflare").map((entry) => entry.at)).toEqual([onset]);
  });
});

describe("recovery", () => {
  it("names the rollback and the impact once monitoring is set, and leaves the status to people", async () => {
    // The rollback took effect 14.5 minutes after the onset (about 10 minutes ago): errors stop
    // from the onset's 16th minute, so the impact is 16 whole minutes: 88 of 480 requests.
    const monitoring = monitoringTurns();
    const opened = await openCheckout(monitoring.turns);
    const { id } = opened;
    const onset = opened.state.metrics!.onset!;
    const rollback = rollbackAfter(onset);
    const recovered = minutesFrom(onset, 16);
    monitoring.args.at = rollback;

    const since = new Date().toISOString();
    await chat(id, `We rolled back PR 48 at ${hhmm(rollback)}`, { author: "Sam" });
    expect(await record(id)).toMatchObject({ status: "monitoring", mitigatedAt: rollback });
    // A check is booked: the move to monitoring books one unless the next poll comes sooner.
    expect(await upcoming(id)).toHaveLength(1);

    const state = await metricsChecked(id, since);
    expect(state.status).toBe("monitoring");
    expect(state.metrics).toMatchObject({ status: "done", phase: "recovered", onset, recoveredAt: recovered, peakRate: 0.2 });
    expect(state.impactMetrics).toMatchObject({
      failedRequests: 88,
      requests: 480,
      percentAffected: 18.3,
      minutes: 16,
      from: onset,
      to: recovered,
      worker: "acme-checkout",
      source: "metrics",
      simulated: true,
    });
    const recovery = state.signals.find((signal) => signal.kind === "recovery");
    expect(recovery).toMatchObject({ at: recovered, worker: "acme-checkout", simulated: true });
    expect(recovery!.summary).toContain(`back at baseline (0.1%) since ${clock(recovered, "UTC")}, after a peak of 20.0%`);
    expect(recovery!.summary).toContain("88 of 480 requests failed (18.3%) over 16 min.");
    expect(recovery!.summary).toContain(`A rollback deployment at ${clock(rollback, "UTC")} put version 41 back.`);
    expect(recovery!.summary).toContain("Resolve once you're sure it holds.");
    const findings = state.timeline.filter((entry) => entry.source === "cloudflare");
    expect(findings.map((entry) => entry.at)).toEqual([onset, recovered]);
    // The timeline, and so the postmortem, keeps the finding without the status suggestion.
    expect(findings[1]!.text).toBe(recovery!.summary.replace(" Resolve once you're sure it holds.", ""));
    // The read that found the recovery doesn't also call it steady: that takes 5 more minutes of
    // data (demo mode) past the 5 it took to find the recovery, so the channels hear it once.
    expect(state.signals.map((signal) => signal.kind)).toEqual(["onset", "recovery"]);
    expect(state.metrics!.steadySuggestedAt).toBeUndefined();

    const posts = await metricPosts(id);
    expect(posts.slack).toHaveLength(2);
    expect(posts.jira).toHaveLength(2);
    expect(await metricNotices(id)).toHaveLength(2);

    // The next poll has read too little past the recovery for steady (about 6 minutes, not 10).
    const next = await watchPoll(id);
    expect(next.signals.map((signal) => signal.kind)).toEqual(["onset", "recovery"]);
    // So the watch goes on.
    expect((await upcoming(id)).length).toBeGreaterThan(0);
  });

  it("restarts a stopped watch at the move to monitoring, a minute later, so it can see the recovery hold", async () => {
    const monitoring = monitoringTurns();
    const opened = await openCheckout(monitoring.turns);
    const { id } = opened;
    monitoring.args.at = rollbackAfter(opened.state.metrics!.onset!);
    await stopWatch(id);

    await chat(id, `We rolled back PR 48 at ${hhmm(monitoring.args.at)}`, { author: "Sam" });
    expect(await record(id)).toMatchObject({ status: "monitoring", metrics: { capFrom: WATCH.MAX_CHECKS_SIMULATED } });
    const [job, ...others] = await booked(id);
    expect(others).toEqual([]);
    expect(job!.payload).toMatchObject({ reason: "watch" });
    const now = Math.floor(Date.now() / 1000);
    expect(job!.time).toBeGreaterThan(now + 50);
    expect(job!.time).toBeLessThanOrEqual(now + 60);

    // That check finds the recovery; steady takes more minutes, so the watch goes on.
    const state = await metricsChecked(id, new Date().toISOString());
    expect(state.metrics).toMatchObject({ status: "done", phase: "recovered", checks: WATCH.MAX_CHECKS_SIMULATED + 1 });
    expect(state.metrics!.steadySuggestedAt).toBeUndefined();
    expect(state.metrics!.detail).not.toContain("Stopped watching");
    expect(await upcoming(id)).toHaveLength(1);
  });

  it("suggests monitoring when errors recover while the status is still investigating", async () => {
    const opened = await openCheckout();
    const { id } = opened;
    const onset = opened.state.metrics!.onset!;
    // Someone rolled back without saying so here. The stand-in puts its rollback at a stated
    // mitigation, so the record gets one while the status stays investigating.
    await inside(id, (instance) => instance.setState({ ...instance.state, mitigatedAt: rollbackAfter(onset) }));

    const state = await watchPoll(id);
    expect(state.status).toBe("investigating");
    expect(state.metrics).toMatchObject({ phase: "recovered", recoveredAt: minutesFrom(onset, 16) });
    const recovery = state.signals.find((signal) => signal.kind === "recovery");
    expect(recovery!.summary).toContain("If a fix or rollback is in place, say so and the status moves to Monitoring.");
    expect(recovery!.summary).not.toContain("Resolve once");
  });
});

describe("query_metrics", () => {
  it("answers from a check just made, and looks again when the last one is old", async () => {
    const ask = { calls: [{ name: "query_metrics", args: {} }] };
    const { id } = await openCheckout([ask, { text: "Here is what the metrics say." }, ask, { text: "Checking again." }]);

    const fresh = await chat(id, "What do the metrics say?");
    const [answer] = toolOutputs(fresh.body);
    expect(answer).toContain("acme-checkout (Workers metrics, simulated), checked at");
    expect(answer).toContain("Errors elevated.");
    expect(answer).toContain("baseline 0.1%");
    expect(answer).toContain("peak 20.0%");
    // The advice rides along for the model, outside the message the feed shows: with it only in
    // the prompt, Llama 3.3 asked about monitoring while errors were elevated (#19 live check).
    const parsed = JSON.parse(answer) as { message: string; statusAdvice?: string };
    expect(parsed.statusAdvice).toBe("Errors are still elevated: don't suggest monitoring or resolving yet.");
    expect(parsed.message).not.toContain("don't suggest");

    // Three minutes later, asking again books a check at once and says so.
    await inside(id, (instance) => {
      const metrics = instance.state.metrics!;
      instance.setState({ ...instance.state, metrics: { ...metrics, at: minutesAgo(3) } });
    });
    const since = new Date().toISOString();
    const stale = await chat(id, "Check the metrics again");
    const [booking] = toolOutputs(stale.body);
    expect(booking).toContain("Checking acme-checkout (simulated Cloudflare) now; the result will show under What the metrics say.");
    expect(booking).toContain("Last read:");
    expect(booking).toContain('"statusAdvice":"Errors are still elevated');

    const state = await metricsChecked(id, since);
    expect(state.metrics).toMatchObject({ status: "done", checks: 2 });
    // Nothing new was found, so the answer goes to the feed.
    await vi.waitFor(
      async () => {
        const notices = (await feed(id)).filter((line) => line.startsWith("notice: Checked the Cloudflare metrics."));
        if (notices.length !== 1) throw new Error("no answer yet");
      },
      { timeout: 5_000, interval: 50 },
    );
  });

  it("says once how the check went when a second request joins the read", async () => {
    const { id } = await openCheckout();
    const checked = async () => (await feed(id)).filter((line) => line.startsWith("notice: Checked the Cloudflare metrics."));
    const since = new Date().toISOString();
    await inside(id, async (instance) => {
      // Two query_metrics bookings fall due together: the second joins the first one's read.
      await instance.metricsCheckDue({ reason: "asked", since: Date.now() });
      await instance.metricsCheckDue({ reason: "asked", since: Date.now() });
    });
    await vi.waitFor(
      async () => {
        const state = await record(id);
        if (state.metrics!.status === "running" || Date.parse(state.metrics!.at) < Date.parse(since)) throw new Error("still checking");
        if ((await checked()).length === 0 || (await upcoming(id)).length === 0) throw new Error("not reported yet");
      },
      { timeout: 10_000, interval: 50 },
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await checked()).toHaveLength(1);
  });

  it("keeps the metrics out of the customer impact unless the person asks for them there", async () => {
    // After reading the metrics the model copies them into the impact, as Llama 3.3 did in the
    // live check (#19).
    const copied = { calls: [{ name: "set_impact", args: { impact: "71 of 390 requests to /checkout failed (18.2%) over 13 minutes" } }] };
    const ask = { calls: [{ name: "query_metrics", args: {} }] };
    const { id } = await openCheckout([ask, copied, { text: "Errors are still elevated." }, ask, copied, { text: "Recorded." }]);

    const unasked = await chat(id, "What do the metrics say right now?");
    const [, refused] = toolOutputs(unasked.body);
    expect(refused).toContain("The measured impact is already kept from the metrics.");
    expect((await record(id)).impact).toBeUndefined();

    const asked = await chat(id, "What do the metrics say? Put that in as the impact.");
    expect(toolOutputs(asked.body)[1]).toContain("Impact recorded.");
    expect((await record(id)).impact).toBe("71 of 390 requests to /checkout failed (18.2%) over 13 minutes");
  });
});

describe("resolving", () => {
  it("stops the watch, and the postmortem carries the measured impact and times", async () => {
    const monitoring = monitoringTurns();
    const opened = await openCheckout([...monitoring.turns, { calls: [{ name: "resolve_incident", args: {} }] }, { text: "Resolved." }]);
    const { id, ai } = opened;
    const rollback = rollbackAfter(opened.state.metrics!.onset!);
    monitoring.args.at = rollback;
    const since = new Date().toISOString();
    await chat(id, `We rolled back PR 48 at ${hhmm(rollback)}`, { author: "Sam" });
    await metricsChecked(id, since);

    await chat(id, "Resolve the incident", { author: "Sam" });
    const done = await settled(id);
    expect(done.status).toBe("resolved");
    expect(await booked(id)).toEqual([]);
    expect(done.postmortem.status).toBe("done");

    const markdown = done.postmortem.markdown ?? "";
    expect(markdown).toMatch(/## Impact \(from (simulated )?Cloudflare metrics\)/);
    expect(markdown).toContain("88 of 480 requests failed (18.3%) over 16 min.");
    expect(markdown).toMatch(/\| Onset \| [^|]*\(from (simulated )?Cloudflare metrics\) \|/);
    expect(markdown).toMatch(/\| Mitigated \| [^|]*\(from (simulated )?Cloudflare metrics\) \| 16 min \|/);

    // The analysis gets what code wrote about the metrics: the impact sentence and whole findings,
    // with no status advice and no fragments to mistake for a cause.
    const [analysis] = promptsStarting(ai, "You write blameless incident postmortems");
    const prompt = contentText(analysis!);
    expect(prompt).toContain('"impactFromMetrics":"88 of 480 requests failed (18.3%) over 16 min. Source: Workers metrics, simulated."');
    expect(prompt).toContain("Top exception (from Workers Logs): “payment provider timed out after 2000 ms”");
    expect(prompt).not.toContain("Exceptions from Workers Logs");
    expect(prompt).not.toContain("Resolve once");
    expect(prompt).not.toContain('"failedRequests"');
  });

  it("keeps the old Worker's onset, impact and findings out of the postmortem when the service changes as it resolves", async () => {
    // The service changes and the incident resolves in one turn, so the check booked for the new
    // service is cancelled before it can drop checkout's onset: the snapshot step drops it instead.
    const opened = await openCheckout([
      { calls: [{ name: "set_service", args: { service: "payments" } }, { name: "resolve_incident", args: {} }] },
      { text: "Moved it to payments and resolved it." },
    ]);
    const { id } = opened;
    const { onset, reportedStart } = opened.state.metrics!;
    expect(opened.state.startedAt).toBe(onset);
    expect(opened.state.impactMetrics?.worker).toBe("acme-checkout");

    await chat(id, "It was payments, not checkout, and it's fixed. Resolve the incident", { author: "Sam" });
    const done = await settled(id);
    expect(done).toMatchObject({ status: "resolved", service: "payments", startedAt: reportedStart });
    expect(done.postmortem.status).toBe("done");
    expect(done.metrics).toMatchObject({ status: "skipped" });
    expect(done.metrics?.worker).toBeUndefined();
    expect(done.metrics?.onset).toBeUndefined();
    expect(done.impactMetrics).toBeUndefined();
    expect(done.signals).toEqual([]);
    expect(done.timeline.filter((entry) => entry.source === "cloudflare")).toEqual([]);

    const markdown = done.postmortem.markdown ?? "";
    expect(markdown).not.toContain("acme-checkout");
    expect(markdown).not.toMatch(/Cloudflare metrics/);
    expect(markdown).not.toContain("Start time moved");
  });

  it("resolves when the person says so, not at the recovery the metrics found", async () => {
    const monitoring = monitoringTurns();
    // The model dates the resolve at the recovery minute, as Llama 3.3 did in the live check (#19),
    // and is told to leave the time out.
    const resolveAt = { at: "" };
    const opened = await openCheckout([
      ...monitoring.turns,
      { calls: [{ name: "resolve_incident", args: resolveAt }] },
      { calls: [{ name: "resolve_incident", args: {} }] },
      { text: "Resolved." },
    ]);
    const { id } = opened;
    const onset = opened.state.metrics!.onset!;
    monitoring.args.at = rollbackAfter(onset);
    resolveAt.at = minutesFrom(onset, 16);
    await chat(id, `We rolled back PR 48 at ${hhmm(monitoring.args.at)}`, { author: "Sam" });

    const asked = new Date().toISOString();
    const reply = await chat(id, "Errors have held at baseline since the rollback. Resolve the incident.", { author: "Sam" });
    const [rejected, resolved] = toolOutputs(reply.body);
    expect(rejected).toContain(`Nobody gave ${new Date(resolveAt.at).toISOString()} as the time it was resolved.`);
    expect(resolved).toContain("Resolved at");
    const done = await settled(id);
    expect(done.status).toBe("resolved");
    expect(Date.parse(done.resolvedAt!)).toBeGreaterThanOrEqual(Date.parse(asked));
  });

  it("resolves at a time the person gave as minutes ago, or in UTC from another zone", async () => {
    const ago = new Date(Math.floor(Date.now() / MINUTE) * MINUTE - 10 * MINUTE).toISOString();
    const relative = { at: ago };
    const first = await openCheckout([{ calls: [{ name: "resolve_incident", args: relative }] }, { text: "Resolved." }]);
    await chat(first.id, "We fixed it 10 minutes ago, please resolve the incident", { author: "Sam" });
    const fixed = await settled(first.id);
    expect(fixed.status).toBe("resolved");
    expect(Date.parse(fixed.resolvedAt!)).toBe(Date.parse(ago));

    const utc = { at: ago };
    const second = await openCheckout([{ calls: [{ name: "resolve_incident", args: utc }] }, { text: "Resolved." }]);
    await postChat(second.id, JSON.stringify({
      message: { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text: `It was resolved at ${hhmm(ago)} UTC, please resolve` }] },
      timeZone: "America/Los_Angeles",
      workspace: WORKSPACE,
      author: "Sam",
    }));
    const resolved = await settled(second.id);
    expect(resolved.status).toBe("resolved");
    expect(Date.parse(resolved.resolvedAt!)).toBe(Date.parse(ago));
  });

  it("cancels the watch's booked poll", async () => {
    const { id } = await openCheckout([{ calls: [{ name: "resolve_incident", args: {} }] }, { text: "Resolved." }]);
    // Errors are still elevated, so the next poll is booked.
    expect(await upcoming(id)).toHaveLength(1);

    await chat(id, "Resolve the incident", { author: "Sam" });
    const done = await settled(id);
    expect(done.status).toBe("resolved");
    expect(await booked(id)).toEqual([]);
  });

  it("keeps the last read when it cuts off a check", async () => {
    const { id, state: opened } = await openCheckout();
    const last = opened.metrics!;
    await inside(id, async (instance) => {
      // The poll writes "running" before its first await; the resolve lands while it reads.
      const poll = instance.metricsCheckDue({ reason: "watch", since: Date.now() });
      expect(instance.state.metrics!.status).toBe("running");
      instance.setState({ ...instance.state, status: "resolved", resolvedAt: new Date().toISOString() });
      await poll;
    });
    const state = await vi.waitFor(
      async () => {
        const current = await record(id);
        if (current.metrics!.status === "running") throw new Error("still checking");
        return current;
      },
      { timeout: 10_000, interval: 50 },
    );
    expect(state.metrics).toMatchObject({ status: "done", at: last.at, detail: last.detail, onset: last.onset, phase: "elevated", checks: last.checks });
    // So the chat still has the numbers to quote.
    const context = incidentPromptContext(await storedRecord(id), new Date(), "UTC");
    const shown = (JSON.parse(context.slice(context.indexOf("{"))) as { metrics: Record<string, unknown> }).metrics;
    expect(shown).not.toHaveProperty("read");
    expect(shown).toMatchObject({ worker: "acme-checkout", phase: "elevated", onset: expect.any(String) });
  });
});

describe("a restart", () => {
  it("marks a check it cut off as failed, counts it, and books another", async () => {
    const { id, state } = await openCheckout();
    await inside(id, async (instance) => {
      instance.setState({ ...instance.state, metrics: { ...instance.state.metrics!, status: "running", at: new Date().toISOString() } });
      await instance.onStart();
    });
    const interrupted = await record(id);
    expect(interrupted.metrics).toMatchObject({
      status: "failed",
      detail: "The check was interrupted by a restart",
      checks: state.metrics!.checks + 1,
      onset: state.metrics!.onset,
    });
    const [job, ...others] = await upcoming(id);
    expect(others).toEqual([]);
    expect(job!.time).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 3);

    const since = new Date().toISOString();
    const again = await metricsChecked(id, since);
    expect(again.metrics).toMatchObject({ status: "done", phase: "elevated", checks: state.metrics!.checks + 2 });
    expect(again.signals).toEqual(state.signals);
  });

  it("doesn't book another check once the cut-off one reaches the watch's cap", async () => {
    const { id } = await openCheckout();
    await cancelBooked(id);
    await inside(id, async (instance) => {
      const metrics = { ...instance.state.metrics!, status: "running" as const, checks: WATCH.MAX_CHECKS_SIMULATED - 1 };
      instance.setState({ ...instance.state, metrics });
      await instance.onStart();
    });
    const stopped = await record(id);
    expect(stopped.metrics).toMatchObject({
      status: "failed",
      detail: "The check was interrupted by a restart. Stopped watching; ask the Guide to check again",
      checks: WATCH.MAX_CHECKS_SIMULATED,
    });
    expect(await booked(id)).toEqual([]);
  });

  it("drops a restart's booked check that falls due after the watch reached its cap", async () => {
    const { id, state } = await openCheckout();
    await stopWatch(id);
    await inside(id, async (instance) => {
      await instance.metricsCheckDue({ reason: "restart", since: Date.now() });
      // A check writes "running" before its first await, so none started.
      expect(instance.state.metrics).toMatchObject({ status: "done", at: state.metrics!.at, checks: WATCH.MAX_CHECKS_SIMULATED });
    });
  });
});
