import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityItem } from "../src/shared/incident";
import type { IncidentAgent } from "../src/worker/agents/incident-agent";
import { TEXT_CALL_FALLBACK } from "../src/worker/llm/text-tool-calls";
import { agent, chat, feed, newClient, newId, postChat, record, request, sampleSuspects, settled, WORKSPACE } from "./app";
import { fakeWorkersAI, type ModelReply } from "./fake-ai";

/**
 * The IncidentAgent through its chat: opening an incident, the record tools the model calls,
 * the checks on what the model may change, and the reminders those changes book.
 */

afterEach(() => vi.restoreAllMocks());

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/** The Guide's latest reply in the feed. */
const lastGuide = async (id: string) => (await feed(id)).filter((line) => line.startsWith("guide:")).at(-1);

/** The text parts of the Guide's latest reply, as saved: the feed joins them with spaces. */
async function lastGuideTexts(id: string): Promise<string[] | undefined> {
  const items = await inside(id, (instance) => (instance as unknown as { activity: { latest(limit: number): ActivityItem[] } }).activity.latest(500));
  const reply = items.filter((item) => item.type === "message" && item.source === "guide").at(-1);
  return reply?.type === "message" ? reply.message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])) : undefined;
}

/** Runs code inside the incident's agent, as the agent. */
async function inside<T>(id: string, run: (instance: IncidentAgent) => T | Promise<T>): Promise<T> {
  return runInDurableObject(await agent(id), run);
}

describe("opening an incident", () => {
  it("opens on the first message, with a number, a title and a commander check", async () => {
    fakeWorkersAI([{ text: "Which service is it?" }]);
    const id = newId();
    const before = Date.now();

    const reply = await chat(id, "Checkout is failing for everyone", { author: "Sam" });

    expect(reply.status).toBe(200);
    expect(reply.body).toContain("Which service is it?");
    const state = await settled(id);
    expect(state).toMatchObject({
      id,
      timeZone: "UTC",
      title: "Checkout API returning errors",
      status: "investigating",
      severity: null,
    });
    expect(state).not.toHaveProperty("workspace");
    expect(await inside(id, (instance) => instance.recordForWorkflow())).toHaveProperty("workspace", WORKSPACE);
    expect(state.number).toBeGreaterThan(0);
    expect(Date.parse(state.detectedAt ?? "")).toBeGreaterThanOrEqual(before);
    expect(state.startedAt).toBe(state.detectedAt);
    expect(await inside(id, (instance) => instance.getSchedules().map((schedule) => schedule.callback))).toContain(
      "commanderCheck",
    );
    expect(await feed(id)).toEqual(
      expect.arrayContaining([
        "web Sam: Checkout is failing for everyone",
        "guide: Which service is it?",
        `notice: Opened INC-${state.number}: Checkout API returning errors.`,
      ]),
    );
  });

  it("numbers incidents per workspace", async () => {
    fakeWorkersAI();
    const [first, second, other] = [newId(), newId(), newId()];
    const workspace = `ws-${crypto.randomUUID()}`;
    await chat(first, "Search is down", { workspace });
    await chat(second, "Login is slow", { workspace });
    await chat(other, "Payments are failing", { workspace: `ws-${crypto.randomUUID()}` });

    expect((await settled(first)).number).toBe(1);
    expect((await settled(second)).number).toBe(2);
    expect((await settled(other)).number).toBe(1);
  });

  it("titles the incident with the reporter's words when the model can't", async () => {
    fakeWorkersAI([], { title: new Error("Workers AI is down") });
    const id = newId();
    await chat(id, "Payments API timing out in eu-west");
    expect((await settled(id)).title).toBe("Payments API timing out in eu-west");
  });

  it("lets one client open only a few incidents a minute", async () => {
    fakeWorkersAI();
    const client = newClient();
    for (let n = 0; n < 3; n += 1) expect((await chat(newId(), "Something broke", { client })).status).toBe(200);

    const refused = await chat(newId(), "Something else broke", { client });

    expect(refused.status).toBe(429);
    expect(refused.body).toContain("a few new incidents a minute");
  });
});

describe("chat turns", () => {
  it("records what the person said through the tools", async () => {
    const started = minutesAgo(30);
    const mitigated = minutesAgo(5);
    const ai = fakeWorkersAI([
      { calls: [{ name: "add_timeline_event", args: { kind: "detection", text: "Checkout returns 500s.", at: started } }] },
      { calls: [{ name: "set_service", args: { service: "Checkout API" } }] },
      { calls: [{ name: "set_impact", args: { impact: "EU customers can't check out." } }] },
      { calls: [{ name: "set_status", args: { status: "monitoring", at: mitigated } }] },
      { text: "Recorded: checkout since the start, rolled back, now monitoring." },
    ]);
    const id = newId();

    await chat(id, "Checkout has returned 500s for EU customers for 30 minutes. We rolled back 5 minutes ago.", {
      author: "Sam",
    });

    const state = await settled(id);
    expect(ai.unused()).toBe(0);
    expect(state).toMatchObject({
      service: "checkout-api",
      impact: "EU customers can't check out.",
      status: "monitoring",
      startedAt: started,
      mitigatedAt: mitigated,
    });
    expect(state.timeline).toEqual([
      { at: started, kind: "detection", text: "Checkout returns 500s.", source: "web", author: "Sam" },
      { at: mitigated, kind: "status", text: "Status changed from investigating to monitoring.", source: "web", author: "Sam" },
    ]);
    // The model saw its own changes: the record in its instructions grew step by step.
    expect(ai.chats.at(-1)?.messages[0]?.content).toContain("checkout-api");
  });

  it("refuses a severity nobody gave, and tells the model why", async () => {
    fakeWorkersAI([{ calls: [{ name: "set_severity", args: { severity: "SEV1" } }] }, { text: "What severity is it?" }]);
    const id = newId();

    const reply = await chat(id, "Checkout is slow for some people");

    expect(reply.body).toContain("Nobody has given a severity");
    expect((await settled(id)).severity).toBeNull();
  });

  it("won't resolve the incident unless someone asks", async () => {
    fakeWorkersAI([{ calls: [{ name: "resolve_incident", args: {} }] }, { text: "Shall I resolve it?" }]);
    const id = newId();

    const reply = await chat(id, "The rollback is done and errors are back to normal");

    expect(reply.body).toContain("hasn't asked to resolve");
    const state = await settled(id);
    expect(state.status).toBe("investigating");
    expect(state.postmortem.status).toBe("none");
    // A refused resolve leaves the reply as the model wrote it (#78).
    expect(await lastGuide(id)).toBe("guide: Shall I resolve it?");
  });

  it("answers one message at a time", async () => {
    fakeWorkersAI();
    const id = newId();
    await chat(id, "Search is down");
    await inside(id, (instance) => {
      (instance as unknown as { replying: boolean }).replying = true;
    });

    const second = await request(`/agents/incident-agent/${id}/chat`, {
      method: "POST",
      body: JSON.stringify({ message: { id: "m2", role: "user", parts: [{ type: "text", text: "Any news?" }] } }),
    });

    expect(second.status).toBe(409);
    expect(await second.text()).toContain("still answering");
    await inside(id, (instance) => {
      (instance as unknown as { replying: boolean }).replying = false;
    });
  });

  it("refuses malformed, empty, oversized and repeated messages", async () => {
    fakeWorkersAI();
    const id = newId();
    const message = (text: string, messageId = crypto.randomUUID()) =>
      JSON.stringify({ message: { id: messageId, role: "user", parts: [{ type: "text", text }] } });

    expect((await postChat(id, "not json")).status).toBe(400);
    expect((await postChat(id, JSON.stringify({ message: { id: "x", role: "assistant", parts: [] } }))).status).toBe(400);
    expect((await postChat(id, message("   "))).status).toBe(400);
    expect((await postChat(id, message("x".repeat(4001)))).status).toBe(413);
    expect((await request(`/agents/incident-agent/${id}/chat`)).status).toBe(405);

    expect((await chat(id, "Search is down", { messageId: "same-id" })).status).toBe(200);
    const again = await chat(id, "Search is down", { messageId: "same-id" });
    expect(again.status).toBe(409);
    expect(again.body).toContain("already sent");
  });

  it("says so in the feed when the model fails", async () => {
    const failure = new Error("Workers AI hiccup");
    // The first call and both of the middleware's retries fail.
    fakeWorkersAI([failure, failure, failure]);
    const id = newId();

    await chat(id, "Checkout is down");

    expect(await feed(id)).toContain("warning: Workers AI couldn't produce a reply just now. Send your message again.");
  });

  it("ends the turn once the model repeats a call, and doesn't say it failed (#75)", async () => {
    const read = { calls: [{ name: "query_metrics", args: {} }] };
    const ai = fakeWorkersAI([
      { calls: [{ name: "set_service", args: { service: "checkout" } }] },
      { text: "Recorded." },
      // As Llama 3.3 did live: it records the comms event, then reads the metrics over and over.
      { calls: [{ name: "add_timeline_event", args: { kind: "comms", text: "Posted an update to the status page." } }] },
      ...Array.from({ length: 9 }, () => read),
    ]);
    const id = newId();
    await chat(id, "Checkout is failing", { author: "Sam" });
    await settled(id);
    const before = ai.chats.length;

    const reply = await chat(id, "Posted an update to the status page.", { author: "Sam" });

    const state = await settled(id);
    expect(state.timeline.map((entry) => `${entry.kind}: ${entry.text}`)).toContain("comms: Posted an update to the status page.");
    // The reply wrote the read out again. Nothing failed, so it doesn't ask to say it again.
    expect(reply.body).not.toContain(TEXT_CALL_FALLBACK);
    expect((await feed(id)).filter((line) => line.startsWith("guide:")).at(-1)).toBe("guide: Noted.");
    // The comms event, a read, its repeat, then the reply, which is offered no tools to call.
    expect(ai.chats.length - before).toBe(4);
    expect(ai.chats.at(-1)?.tools ?? []).toEqual([]);
  });
});

describe("a turn that resolves the incident (#78)", () => {
  const MESSAGE = "Errors have stopped and checkout is healthy. Resolve the incident.";
  /** The sentence code writes: the incident's key and where the postmortem is. */
  const sentence = (n: number) =>
    expect.stringMatching(
      new RegExp(
        `^INC-${n} is resolved\\. The postmortem draft is (being written and will appear under Postmortem in the record|ready, under Postmortem in the record)\\.$`,
      ),
    );

  /** An open incident with no commander yet, as INC-2 was on the live app. */
  async function openWithoutCommander(turns: ModelReply[]) {
    const ai = fakeWorkersAI([{ text: "Who is running the incident?" }, ...turns]);
    const id = newId();
    await chat(id, "Checkout is failing", { author: "Sam" });
    await settled(id);
    return { ai, id };
  }

  it("says the incident is resolved instead of a bare Noted. (INC-2, live turn)", async () => {
    // As Llama 3.3 did live: it resolved, tried the status (refused, as it was resolved), then said "Noted.".
    const { ai, id } = await openWithoutCommander([
      { calls: [{ name: "resolve_incident", args: {} }] },
      { calls: [{ name: "set_status", args: { status: "monitoring" } }] },
      { text: "Noted." },
    ]);

    const reply = await chat(id, MESSAGE, { author: "Sam" });

    const state = await settled(id);
    expect(state.status).toBe("resolved");
    expect(reply.body).toContain(`INC-${state.number} is resolved.`);
    expect(reply.body).not.toContain('"delta":"Noted."');
    expect(await lastGuideTexts(id)).toEqual([sentence(state.number)]);
    expect(await feed(id)).toContain("notice: Writing the postmortem. Its steps show under Postmortem in the record.");
    expect(ai.unused()).toBe(0);
  });

  it("says it when the reply step writes a repeated call out (#75 middleware path)", async () => {
    const monitoring = { calls: [{ name: "set_status", args: { status: "monitoring" } }] };
    const { ai, id } = await openWithoutCommander([{ calls: [{ name: "resolve_incident", args: {} }] }, monitoring, monitoring, monitoring]);
    const before = ai.chats.length;

    const reply = await chat(id, MESSAGE, { author: "Sam" });

    const state = await settled(id);
    // The resolve, the status, its repeat, then the reply step with no tools, where the fake writes
    // the call out and the middleware makes it "Noted.".
    expect(ai.chats.length - before).toBe(4);
    expect(ai.chats.at(-1)?.tools ?? []).toEqual([]);
    expect(reply.body).not.toContain(TEXT_CALL_FALLBACK);
    expect(reply.body).not.toContain('"delta":"Noted."');
    expect(await lastGuideTexts(id)).toEqual([sentence(state.number)]);
  });

  it("drops the Guide's own words about the resolve and the postmortem, which the sentence says", async () => {
    const { id } = await openWithoutCommander([
      { calls: [{ name: "resolve_incident", args: {} }] },
      { text: "Resolved. Writing the postmortem." },
    ]);

    await chat(id, "Resolve the incident.", { author: "Sam" });

    const state = await settled(id);
    expect(await lastGuideTexts(id)).toEqual([sentence(state.number)]);
  });

  it("keeps the Guide's other words whole, after the sentence", async () => {
    const list = "Next steps:\n1. Update the status page.\n2. Thank the team.";
    const { id } = await openWithoutCommander([{ calls: [{ name: "resolve_incident", args: {} }] }, { text: list }]);

    await chat(id, "Resolve the incident.", { author: "Sam" });

    const state = await settled(id);
    expect(await lastGuideTexts(id)).toEqual([sentence(state.number), list]);
  });

  it("leaves the Guide's words from the response that resolved, which streamed before the resolve, ahead of the sentence", async () => {
    const { id } = await openWithoutCommander([
      { text: "Resolving it now.", calls: [{ name: "resolve_incident", args: {} }] },
      { text: "Noted." },
    ]);

    await chat(id, "Resolve the incident.", { author: "Sam" });

    const state = await settled(id);
    expect(await lastGuideTexts(id)).toEqual(["Resolving it now.", sentence(state.number)]);
  });

  it("leaves the reply alone on a turn that began with the incident already resolved", async () => {
    const { id } = await openWithoutCommander([
      { calls: [{ name: "resolve_incident", args: {} }] },
      { text: "Noted." },
      // Asked again: resolve_incident answers ok: true, "already resolved", but this turn didn't resolve it.
      { calls: [{ name: "resolve_incident", args: {} }] },
      { text: "Noted." },
    ]);
    await chat(id, "Resolve the incident.", { author: "Sam" });
    const state = await settled(id);
    expect(await lastGuideTexts(id)).toEqual([sentence(state.number)]);

    const reply = await chat(id, "Resolve the incident.", { author: "Sam" });

    await settled(id);
    expect(reply.body).toContain("The incident was already resolved.");
    expect(await lastGuideTexts(id)).toEqual(["Noted."]);
  });
});

describe("changes worth a look (#17)", () => {
  /** Opens an incident with no service yet, then gives it the two sample changes. */
  async function withSuspects(id: string) {
    await chat(id, "Checkout is failing for everyone", { author: "Sam" });
    await settled(id);
    await inside(id, (instance) => {
      instance.setState({ ...instance.state, suspectedChanges: sampleSuspects(instance.state.startedAt) });
    });
  }

  it("shows the model the changes as leads, by ref and without scores", async () => {
    const ai = fakeWorkersAI();
    const id = newId();
    await withSuspects(id);

    await chat(id, "Anything new?", { author: "Sam" });

    const system = String(ai.chats.at(-1)?.messages[0]?.content);
    expect(system).toContain('"changesWorthALook"');
    expect(system).toContain('"ref": "PR #48"');
    expect(system).toContain('"timing": "2 min before the start"');
    expect(system).not.toContain('"score"');
    expect(system).toContain("never the cause unless their status is confirmed");
  });

  it("marks a change only when the person said so", async () => {
    fakeWorkersAI([
      { text: "Which service is it?" },
      { calls: [{ name: "mark_suspect", args: { change: "commit 3f9a2c1", status: "ruled_out" } }] },
      { text: "Ruled out." },
      { calls: [{ name: "mark_suspect", args: { change: "PR #48", status: "confirmed" } }] },
      { text: "It landed 2 minutes before the start. Should I confirm PR #48 as a cause?" },
      { calls: [{ name: "mark_suspect", args: { change: "PR #48", status: "confirmed" } }] },
      { text: "Is the status identified now?" },
    ]);
    const id = newId();
    await withSuspects(id);

    const ruledOut = await chat(id, "Rule out commit 3f9a2c1, it's unrelated", { author: "Sam" });
    expect(ruledOut.body).toContain("Sam ruled out commit 3f9a2c1.");
    expect((await record(id)).suspectedChanges[1]).toMatchObject({ status: "ruled_out", decidedBy: "Sam" });

    const asked = await chat(id, "Could PR 48 be it?", { author: "Sam" });
    expect(asked.body).toContain("Nobody said PR #48 is a cause");
    expect((await record(id)).suspectedChanges[0]).toMatchObject({ status: "suspected" });

    // "yes" to the Guide's question about confirming it is the person saying so.
    const agreed = await chat(id, "yes", { author: "Ana" });
    expect(agreed.body).toContain("Ana confirmed PR #48 as a cause.");
    expect((await record(id)).suspectedChanges[0]).toMatchObject({ status: "confirmed", decidedBy: "Ana" });
  });

  it("moves the status and adds action items only when the person said so (#53)", async () => {
    fakeWorkersAI([
      { text: "Which service is it?" },
      // As in testing on 2026-12-05: identified on a timing match, then monitoring and a rollback
      // item on a turn that only confirmed the cause.
      { calls: [{ name: "set_status", args: { status: "identified" } }] },
      { text: "PR #48 landed 2 minutes before the start." },
      { calls: [{ name: "mark_suspect", args: { change: "PR #48", status: "confirmed" } }] },
      { calls: [{ name: "set_status", args: { status: "monitoring" } }] },
      { calls: [{ name: "add_action_item", args: { text: "Roll back PR #48" } }] },
      { text: "Should I set the status to identified?" },
      { calls: [{ name: "set_status", args: { status: "identified" } }] },
      { text: "Done." },
      { calls: [{ name: "set_status", args: { status: "monitoring" } }] },
      { text: "Watching." },
      { calls: [{ name: "add_action_item", args: { text: "Raise the payment provider timeout back to 10s", owner: "Sam" } }] },
      { text: "Added." },
    ]);
    const id = newId();
    await withSuspects(id);

    const linesUp = await chat(id, "PR #48 lines up with when it started", { author: "Sam" });
    expect(linesUp.body).toContain("Nobody said the cause is known.");
    expect((await record(id)).status).toBe("investigating");

    const confirmed = await chat(id, "Confirm PR #48 as the cause, the timeout change broke payments", { author: "Sam" });
    expect(confirmed.body).toContain("Sam confirmed PR #48 as a cause.");
    expect(confirmed.body).toContain("Nobody said a fix, rollback or mitigation is in place.");
    expect(confirmed.body).toContain("Nobody named follow-up work.");
    const afterConfirm = await record(id);
    expect(afterConfirm.suspectedChanges[0]).toMatchObject({ status: "confirmed" });
    expect(afterConfirm).toMatchObject({ status: "investigating", actionItems: [] });
    expect(afterConfirm.mitigatedAt).toBeUndefined();
    expect(afterConfirm.timeline.filter((entry) => entry.kind === "status")).toEqual([]);

    // "yes" to the Guide's question about that move is the person saying so.
    await chat(id, "yes", { author: "Sam" });
    expect((await record(id)).status).toBe("identified");

    await chat(id, "Rolled back PR #48, errors stopped", { author: "Sam" });
    const mitigated = await record(id);
    expect(mitigated.status).toBe("monitoring");
    expect(mitigated.mitigatedAt).toBeDefined();

    await chat(id, "Follow-up for Sam: raise the payment provider timeout back to 10s", { author: "Ana" });
    expect((await record(id)).actionItems).toEqual([
      expect.objectContaining({ text: "Raise the payment provider timeout back to 10s", owner: "Sam", done: false }),
    ]);
  });

  it("confirms a change when the reason for it follows the confirm (#55)", async () => {
    fakeWorkersAI([
      { text: "Which service is it?" },
      { calls: [{ name: "mark_suspect", args: { change: "PR #48", status: "confirmed" } }] },
      { text: "Marked PR #48 as a confirmed cause." },
    ]);
    const id = newId();
    await withSuspects(id);

    // The message from #17's live test: the reason after the comma says what PR #48 broke.
    const confirmed = await chat(id, "Confirm PR #48 as the cause, the timeout change broke payments", { author: "Sam" });
    expect(confirmed.body).toContain("Sam confirmed PR #48 as a cause.");
    expect((await record(id)).suspectedChanges[0]).toMatchObject({ status: "confirmed", decidedBy: "Sam" });
  });

  it("asks for the service before checking recent changes", async () => {
    fakeWorkersAI([
      { text: "Which service is it?" },
      { calls: [{ name: "find_recent_changes", args: {} }] },
      { text: "Which service is affected?" },
    ]);
    const id = newId();
    await chat(id, "Checkout is failing for everyone");
    await settled(id);

    const reply = await chat(id, "What changed recently?");

    expect(reply.body).toContain("No service is recorded yet");
  });
});

describe("reminders", () => {
  it("books status updates for a SEV1, raises the alert when one is due, and clears it when one is posted", async () => {
    fakeWorkersAI([
      { calls: [{ name: "set_severity", args: { severity: "SEV1" } }] },
      { text: "SEV1 recorded." },
      { calls: [{ name: "add_timeline_event", args: { kind: "comms", text: "Posted an update to the status page." } }] },
      { text: "Noted the update." },
    ]);
    const id = newId();
    const before = Date.now();

    await chat(id, "Checkout is down for everyone, SEV1");
    const booked = await settled(id);
    // Demo mode (DEMO_MODE in wrangler.jsonc): updates are due every minute.
    const due = Date.parse(booked.nextUpdateDue ?? "");
    expect(due - before).toBeGreaterThanOrEqual(60_000);
    expect(due - Date.now()).toBeLessThanOrEqual(60_000);
    const schedules = await inside(id, (instance) => instance.getSchedules());
    expect(schedules.find((schedule) => schedule.callback === "statusUpdateDue")?.payload).toEqual({ due: booked.nextUpdateDue });

    await inside(id, (instance) => instance.statusUpdateDue({ due: booked.nextUpdateDue! }));
    expect((await record(id)).alerts.statusUpdateDueSince).toBe(booked.nextUpdateDue);

    await chat(id, "I posted an update to the status page");
    const after = await record(id);
    expect(after.alerts.statusUpdateDueSince).toBeUndefined();
    expect(Date.parse(after.nextUpdateDue ?? "")).toBeGreaterThan(due);
  });

  it("ignores a reminder that a newer one replaced", async () => {
    fakeWorkersAI([{ calls: [{ name: "set_severity", args: { severity: "SEV2" } }] }, { text: "SEV2 recorded." }]);
    const id = newId();
    await chat(id, "Search is broken for many customers, SEV2");

    await inside(id, (instance) => instance.statusUpdateDue({ due: minutesAgo(10) }));

    expect((await record(id)).alerts).toEqual({});
  });

  it("asks for a commander until someone confirms they are one", async () => {
    fakeWorkersAI([
      { text: "Who is running the incident?" },
      { calls: [{ name: "assign_role", args: { role: "commander", person: "Priya" } }] },
      { text: "Asked Priya to confirm." },
    ]);
    const id = newId();
    await chat(id, "Search is down");

    await inside(id, (instance) => instance.commanderCheck());
    expect((await record(id)).alerts.noCommanderSince).toBeDefined();

    await chat(id, "I'm IC", { author: "Priya" });
    expect((await record(id)).alerts.noCommanderSince).toBeDefined();
    const confirmed = await request(`/agents/incident-agent/${id}/roles`, {
      method: "POST",
      body: JSON.stringify({ role: "commander", decision: "confirm", author: "Priya" }),
    });
    expect(confirmed.status).toBe(200);
    expect((await record(id)).alerts.noCommanderSince).toBeUndefined();
  });
});
