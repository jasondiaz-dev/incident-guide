import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IncidentAgent } from "../src/worker/agents/incident-agent";
import { agent, chat, feed, newId, record, request, scanned, settled, settleSuspect, simulatedPosts } from "./app";
import { fakeWorkersAI, systemPrompt, WORKFLOW_REPLIES, type ChatRequest } from "./fake-ai";

/**
 * Changes worth a look (#17), end to end in the Workers runtime: the opening Workflow's `changes`
 * step, rescans when the service or the start changes, find_recent_changes, decisions from the web
 * app, and the postmortem. GitHub is the simulated history for `checkout` that wrangler.jsonc turns
 * on (SIMULATED_CHANNELS lists "github"), so no network is needed. Its changes are timed from the
 * incident's start: PR #48 deployed 2 minutes before it, commit 3f9a2c1 landed 50 minutes before.
 */

afterEach(() => vi.restoreAllMocks());

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const minutesFrom = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();

const [PR_48_REASON, HEALTH_REASON] = WORKFLOW_REPLIES.reasons.split("\n").map((line) => line.replace(/^\d+: /, ""));

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A first turn that records a detection 10 minutes ago (the start) and the checkout service. */
const SAMPLE_TURN = [
  {
    calls: [
      { name: "add_timeline_event", args: { kind: "detection", text: "Checkout returns 500s.", at: minutesAgo(10) } },
      { name: "set_service", args: { service: "checkout" } },
    ],
  },
  { text: "Recorded. I'm checking recent changes to checkout." },
];

type FakeAI = ReturnType<typeof fakeWorkersAI>;

/** The chat-model requests whose system prompt starts with `prefix` (Workflow prompts and reasons included). */
function promptsStarting(ai: FakeAI, prefix: string): ChatRequest[] {
  return ai.run.mock.calls
    .map(([, input]) => input as ChatRequest)
    .filter((input) => Array.isArray(input?.messages) && systemPrompt(input).startsWith(prefix));
}

/** How many times the model was asked for reasons for changes worth a look. */
function reasonsCalls(ai: FakeAI): number {
  return promptsStarting(ai, "You explain recent code changes").length;
}

/** Opens the sample checkout incident and waits for the opening Workflow, its scan included. */
async function sampleIncident() {
  const id = newId();
  await chat(id, "Checkout has been failing for 10 minutes", { author: "Sam" });
  const state = await settled(id);
  return { id, state };
}

function inside<T>(id: string, fn: (instance: IncidentAgent) => T | Promise<T>): Promise<T> {
  return agent(id).then((stub) => runInDurableObject(stub, fn));
}

/** Makes the last look for changes three minutes old, so asking again looks again. */
async function ageLastScan(id: string): Promise<void> {
  await inside(id, (instance) => {
    const scan = instance.state.changeScan!;
    instance.setState({ ...instance.state, changeScan: { ...scan, at: minutesAgo(3) } });
  });
}

/** The feed's "Changes worth a look" notices from scans. */
async function changeNotices(id: string): Promise<string[]> {
  return (await feed(id)).filter((line) => line.startsWith("notice: Changes worth a look"));
}

async function readThrough(reader: ReadableStreamDefaultReader<string>, expected: string) {
  let text = "";
  while (!text.includes(expected)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`The event stream closed before sending ${expected}`);
    text += value;
  }
}

describe("the opening Workflow's look for recent changes", () => {
  it("finds the seeded change once the first turn records the service, and posts it as a lead", async () => {
    // This project turns simulated Cloudflare off (vitest.config.ts), so no metric onset moves the start.
    expect(env.SIMULATED_CHANNELS).toBe("slack,jira,github");
    const ai = fakeWorkersAI(SAMPLE_TURN);
    const { id, state } = await sampleIncident();

    expect(state.service).toBe("checkout");
    expect(state.metrics).toMatchObject({ status: "skipped", detail: "Cloudflare isn't connected" });
    expect(state.startedAt).toBe(state.timeline[0]!.at);
    const step = state.opening.steps.find((candidate) => candidate.name === "changes");
    expect(step).toMatchObject({ status: "done", detail: "2 changes worth a look in acme/checkout (simulated); top PR #48" });

    const [pr48, health, ...rest] = state.suspectedChanges;
    expect(rest).toEqual([]);
    expect(pr48).toMatchObject({
      ref: "PR #48",
      kind: "deploy",
      where: "acme/checkout",
      title: "checkout: lower payment provider timeout to 2s",
      at: minutesFrom(state.startedAt, -2),
      score: 0.98,
      reason: PR_48_REASON,
      status: "suspected",
      simulated: true,
    });
    expect(health).toMatchObject({ ref: "commit 3f9a2c1", kind: "commit", score: 0.48, reason: HEALTH_REASON, status: "suspected" });
    expect(state.changeScan).toMatchObject({ status: "done", repositories: ["acme/checkout"], githubSimulated: true });
    // Cloudflare isn't read here, so it gets no badge of its own.
    expect(state.changeScan).not.toHaveProperty("cloudflareSimulated");

    // One notice in the feed, and each simulated channel hears about each lead with its reason.
    const notices = await changeNotices(id);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(String.raw`leads to check, not confirmed causes) from acme/checkout \(simulated\):`);
    expect(notices[0]).toContain("**PR #48**");
    const posts = await simulatedPosts(id);
    // Channels give the landing time absolute (the web app and the prompt give it relative).
    expect(posts.filter((post) => post.startsWith("slack: Change worth a look: [PR #48 "))).toEqual([
      expect.stringMatching(new RegExp(`\\(simulated\\) · deployed \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC · Medium confidence: deployed 2 min before the start; no version data\\n${escapeRegExp(PR_48_REASON)}\\nSuggested fix: Revert PR #48$`)),
    ]);
    expect(posts.filter((post) => post.startsWith("jira: Comment: change worth a look, [PR #48 "))).toEqual([
      expect.stringMatching(new RegExp(`\\(simulated\\), deployed \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC · Medium confidence: deployed 2 min before the start; no version data\\. ${escapeRegExp(PR_48_REASON)}\\nSuggested fix: Revert PR #48$`)),
    ]);
    expect(posts.filter((post) => post.includes("commit 3f9a2c1") && post.includes(HEALTH_REASON))).toHaveLength(2);

    // Every chat turn was used, and the reasons were one call of their own, not a turn.
    expect(ai.unused()).toBe(0);
    expect(ai.chats).toHaveLength(2);
    expect(reasonsCalls(ai)).toBe(1);
  });

  it("waits for the service, then looks once it is known, and doesn't look again for the same inputs", async () => {
    const ai = fakeWorkersAI([
      { text: "Which service is it?" },
      { calls: [{ name: "set_service", args: { service: "checkout" } }] },
      { text: "Recorded checkout." },
    ]);
    const id = newId();
    await chat(id, "Payments are failing for everyone");
    const opened = await settled(id);
    expect(opened.opening.steps.find((step) => step.name === "changes")).toMatchObject({
      status: "skipped",
      detail: "Waiting for the affected service",
    });
    expect(opened.changeScan).toMatchObject({ status: "skipped", detail: "Waiting for the affected service" });

    const since = new Date().toISOString();
    await chat(id, "It's the checkout service");
    // The new service booked a look a few seconds out, so one turn's writes make one scan.
    const booked = await inside(id, (instance) => instance.getSchedules().map((schedule) => schedule.callback));
    expect(booked).toContain("changeScanDue");

    const state = await scanned(id, since);
    expect(state.suspectedChanges.map((change) => change.ref)).toEqual(["PR #48", "commit 3f9a2c1"]);
    // The opening's skipped step now shows that the look happened.
    expect(state.opening.steps.find((step) => step.name === "changes")).toMatchObject({
      status: "done",
      detail: "2 changes worth a look in acme/checkout (simulated); top PR #48",
    });
    expect(await changeNotices(id)).toHaveLength(1);
    expect(reasonsCalls(ai)).toBe(1);
    const posts = await simulatedPosts(id);

    // Looking again with the same inputs finds the same changes: no notice, no posts, no reasons call.
    await ageLastScan(id);
    const again = new Date().toISOString();
    await inside(id, (instance) => instance.changeScanDue({ force: true, since: Date.now() }));
    const rescanned = await scanned(id, again);
    expect(rescanned.changeScan).toMatchObject({ status: "done" });
    expect(rescanned.suspectedChanges).toEqual(state.suspectedChanges);
    expect(await changeNotices(id)).toHaveLength(1);
    expect(await simulatedPosts(id)).toEqual(posts);
    expect(reasonsCalls(ai)).toBe(1);
  });

  it("falls back to reasons written from the changed files when the model fails", async () => {
    fakeWorkersAI(SAMPLE_TURN, { reasons: new Error("Workers AI is unavailable") });
    const id = newId();
    await chat(id, "Checkout has been failing for 10 minutes");
    const state = await settled(id);

    expect(state.suspectedChanges.map((change) => change.reason)).toEqual([
      "Changes src/checkout/payment-client.ts and wrangler.jsonc in acme/checkout.",
      "Changes src/health.ts in acme/checkout.",
    ]);
  });
});

describe("POST /suspects", () => {
  it("confirms, rules out and puts back a change, and every channel and open page hears it", async () => {
    fakeWorkersAI(SAMPLE_TURN);
    const { id, state } = await sampleIncident();
    const pr48 = state.suspectedChanges[0]!;
    const before = await simulatedPosts(id);

    const response = await request(`/agents/incident-agent/${id}/events`);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      await readThrough(reader, "event: record");
      const confirmed = await settleSuspect(id, pr48.url, "confirm", "Sam");
      expect(confirmed.status).toBe(200);
      // The open page gets the record with the decision.
      await readThrough(reader, '"decidedBy":"Sam"');
    } finally {
      await reader.cancel();
    }

    expect((await record(id)).suspectedChanges[0]).toMatchObject({ status: "confirmed", decidedBy: "Sam", decidedAt: expect.any(String) });
    expect(await feed(id)).toContain("notice: Sam confirmed PR #48 as a cause.");
    // Slack and Jira deliver independently, so their posts can land in either order.
    const confirmedPosts = (await simulatedPosts(id)).slice(before.length).sort();
    expect(confirmedPosts).toEqual([
      expect.stringMatching(/^jira: Comment: \[PR #48 checkout: lower payment provider timeout to 2s\]\(https:\/\/[^)]+\), confirmed as a cause by Sam\.$/),
      expect.stringMatching(/^slack: \[PR #48 checkout: lower payment provider timeout to 2s\]\(https:\/\/[^)]+\): confirmed as a cause by Sam\.$/),
    ]);

    // Saying it again changes nothing and posts nothing.
    const lines = (await feed(id)).length;
    const repeat = await settleSuspect(id, pr48.url, "confirm", "Ana");
    expect(repeat.status).toBe(200);
    expect((await record(id)).suspectedChanges[0]).toMatchObject({ status: "confirmed", decidedBy: "Sam" });
    expect(await feed(id)).toHaveLength(lines);

    expect((await settleSuspect(id, pr48.url, "rule_out", "Ana")).status).toBe(200);
    expect((await record(id)).suspectedChanges[0]).toMatchObject({ status: "ruled_out", decidedBy: "Ana" });
    expect(await feed(id)).toContain("notice: Ana ruled out PR #48.");

    // Undo puts it back on the list, with no decider.
    expect((await settleSuspect(id, pr48.url, "reopen", "Ana")).status).toBe(200);
    const reopened = (await record(id)).suspectedChanges[0]!;
    expect(reopened).toMatchObject({ status: "suspected" });
    expect(reopened).not.toHaveProperty("decidedBy");
    expect(await feed(id)).toContain("notice: Ana put PR #48 back on the list.");
    const posts = await simulatedPosts(id);
    expect(posts.filter((post) => post.includes("ruled out by Ana"))).toHaveLength(2);
    expect(posts.filter((post) => post.includes("under suspicion again"))).toHaveLength(2);
  });

  it("refuses requests it can't act on", async () => {
    fakeWorkersAI(SAMPLE_TURN);
    const { id, state } = await sampleIncident();
    const url = state.suspectedChanges[0]!.url;
    const post = (body: string) =>
      request(`/agents/incident-agent/${id}/suspects`, { method: "POST", headers: { "content-type": "application/json" }, body });

    expect((await settleSuspect(id, url, "blame", "Sam")).status).toBe(400);
    expect((await post(JSON.stringify({ decision: "confirm" }))).status).toBe(400);
    expect((await settleSuspect(id, `${url}-unknown`, "confirm", "Sam")).status).toBe(404);
    expect((await request(`/agents/incident-agent/${id}/suspects`)).status).toBe(405);
    expect((await post(JSON.stringify({ url, decision: "confirm", author: "x".repeat(2000) }))).status).toBe(413);
    expect((await record(id)).suspectedChanges[0]).toMatchObject({ status: "suspected" });
  });
});

describe("a later look at recent changes", () => {
  it("keeps people's decisions when the start moves, and marks a lead it no longer finds as outdated", async () => {
    fakeWorkersAI([
      ...SAMPLE_TURN,
      { calls: [{ name: "add_timeline_event", args: { kind: "detection", text: "First 500s in the logs.", at: minutesAgo(30) } }] },
      { text: "Moved the start 20 minutes earlier." },
    ]);
    const { id, state } = await sampleIncident();
    const [pr48, health] = state.suspectedChanges;
    expect((await settleSuspect(id, pr48!.url, "confirm", "Sam")).status).toBe(200);
    expect((await settleSuspect(id, health!.url, "rule_out", "Sam")).status).toBe(200);
    // A lead an earlier look found that this history no longer has. (`health` is from before the
    // decision above, so it is still undecided.)
    const stale = { ...health!, ref: "PR #46", title: "Tune checkout retries", url: `${health!.url.split("#")[0]}#pr-46` };
    await inside(id, (instance) => {
      instance.setState({ ...instance.state, suspectedChanges: [...instance.state.suspectedChanges, stale] });
    });
    // The channels' posts about changes (they link to the simulated history).
    const changePosts = async () => (await simulatedPosts(id)).filter((post) => post.includes("/changes/fixture.ts#"));
    const posts = await changePosts();
    const notices = await changeNotices(id);

    const since = new Date().toISOString();
    await chat(id, "Actually the first 500s were 30 minutes ago");
    const moved = await scanned(id, since);

    expect(moved.startedAt).toBe(moved.timeline.find((entry) => entry.text === "First 500s in the logs.")?.at);
    expect(Date.parse(state.startedAt) - Date.parse(moved.startedAt)).toBeGreaterThanOrEqual(19 * 60_000);
    const [movedPr48, movedHealth, movedStale, ...rest] = moved.suspectedChanges;
    expect(rest).toEqual([]);
    // The simulated history is timed from the start, so the same changes are found at the new times.
    expect(movedPr48).toMatchObject({ ref: "PR #48", status: "confirmed", decidedBy: "Sam", at: minutesFrom(moved.startedAt, -2) });
    expect(movedHealth).toMatchObject({ ref: "commit 3f9a2c1", status: "ruled_out", decidedBy: "Sam" });
    expect(movedStale).toMatchObject({ ref: "PR #46", status: "suspected", outdated: true });

    // Nothing was announced again, in the feed or the channels (the new detection was).
    expect(await changeNotices(id)).toEqual(notices);
    expect(await changePosts()).toEqual(posts);
    expect(posts).toHaveLength(10);
    expect((await feed(id)).some((line) => line.includes("under suspicion again"))).toBe(false);
  });
});

describe("find_recent_changes", () => {
  it("answers from a look just made, and books a new look when the last one is old", async () => {
    const ai = fakeWorkersAI([
      ...SAMPLE_TURN,
      { calls: [{ name: "find_recent_changes", args: {} }] },
      { text: "PR #48 and commit 3f9a2c1 are worth a look." },
      { calls: [{ name: "find_recent_changes", args: {} }] },
      { text: "Checking GitHub again." },
    ]);
    const { id, state } = await sampleIncident();

    const fresh = await chat(id, "What changed recently?");
    expect(fresh.body).toContain("Checked in the last 2 minutes. Changes worth a look (leads to check, not causes): PR #48");
    expect(fresh.body).toContain("commit 3f9a2c1");
    expect((await record(id)).changeScan).toEqual(state.changeScan);
    const forced = await inside(id, (instance) =>
      instance.getSchedules<{ force?: boolean }>().filter((schedule) => schedule.callback === "changeScanDue" && schedule.payload?.force),
    );
    expect(forced).toEqual([]);

    // Let the look the first turn's service booked run first (a no-op by now), so it can't run
    // alongside the one asked for below.
    await scanned(id, state.changeScan!.at);
    await ageLastScan(id);
    const since = new Date().toISOString();
    const asked = await chat(id, "Check GitHub again please");
    expect(asked.body).toContain("Checking acme/checkout (simulated) for changes since");
    const rescanned = await scanned(id, since);
    expect(rescanned.changeScan).toMatchObject({ status: "done", detail: "2 changes worth a look in acme/checkout (simulated); top PR #48" });
    expect(rescanned.suspectedChanges).toEqual(state.suspectedChanges);
    expect(await changeNotices(id)).toHaveLength(1);
    // Asked for, so the feed says how it went even though it found nothing new.
    await vi.waitFor(async () => {
      expect(await feed(id)).toContain(
        String.raw`notice: Checked recent changes: nothing new. 2 changes worth a look in acme/checkout \(simulated\); top PR #48.`,
      );
    });
    // The changes were already listed with reasons, so the model wasn't asked again.
    expect(reasonsCalls(ai)).toBe(1);
    expect(ai.unused()).toBe(0);
  });
});

describe("the postmortem", () => {
  it("names only confirmed causes to the model, and lists the changes looked at", async () => {
    const ai = fakeWorkersAI([
      ...SAMPLE_TURN,
      { calls: [{ name: "resolve_incident", args: {} }] },
      { text: "Resolved. Writing the postmortem." },
    ]);
    const { id, state } = await sampleIncident();
    expect((await settleSuspect(id, state.suspectedChanges[0]!.url, "confirm", "Sam")).status).toBe(200);

    await chat(id, "It's resolved", { author: "Sam" });
    const done = await settled(id);

    expect(done.postmortem.status).toBe("done");
    const markdown = done.postmortem.markdown ?? "";
    expect(markdown).toContain("## Changes looked at");
    expect(markdown).toContain("Confirmed cause (Sam)");
    expect(markdown).toContain("deployed: checkout: lower payment provider timeout to 2s (confirmed as a cause)");

    // The analysis prompt holds the confirmed cause; the unconfirmed lead never reaches the model.
    const [analysis] = promptsStarting(ai, "You write blameless");
    const prompt = JSON.stringify(analysis?.messages.filter((message) => message.role !== "system"));
    expect(prompt).toContain("confirmedCauses");
    expect(prompt).toContain("lower payment provider timeout");
    expect(prompt).not.toContain("Add cart item count to /health");

    // Resolving cancels any booked look, and decisions are closed.
    const callbacks = await inside(id, (instance) => instance.getSchedules().map((schedule) => schedule.callback));
    expect(callbacks).toEqual([]);
    const late = await settleSuspect(id, state.suspectedChanges[1]!.url, "rule_out", "Sam");
    expect(late.status).toBe(409);
    expect(ai.unused()).toBe(0);
  });
});
