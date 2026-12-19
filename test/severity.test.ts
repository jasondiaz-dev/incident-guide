import { afterEach, describe, expect, it, vi } from "vitest";
import { SEVERITIES, type Severity } from "../src/shared/incident";
import { Outbox } from "../src/worker/channels/outbox";
import { chat, finishSlackBatch, record, settled, setupSlack, slack } from "./app";
import { fakeWorkersAI, said, type ModelReply } from "./fake-ai";

/**
 * The design's severity phrases (#13) through the real chat route and Slack. The judge fake reports
 * SEV1 unless a test passes another level: asked about the level it reports it would apply it, and
 * it refuses any other. So a change's old level or a level beside one off the scale is recorded
 * only if the rules let it through.
 */

afterEach(() => vi.restoreAllMocks());

const TWO_LEVELS = "SEV2, though it could become SEV1. Who is running the incident?";
const setSeverity = (severity: Severity): ModelReply => ({ calls: [{ name: "set_severity", args: { severity } }] });

/** The question the judge gets about severity, while the record holds `now`. It never holds the proposed level. */
const severityQuestion = (message: string, now: Severity | "not set") => ({
  subject: { kind: "severity", name: "severity" },
  values: [...SEVERITIES],
  record: [`Severity now: ${now}`],
  guideReplyBefore: null,
  writer: "Sam",
  message,
});

describe("severity phrases in the web chat (#13)", () => {
  // The model calls SEV1, SEV2 and SEV3 in that order. Each row names SEV1 and SEV2 or none: a
  // named level other than the stated one is refused without the judge, so the judge is asked once,
  // about SEV3, the level the message never names, while the record holds `judgedAt`. From no
  // severity, the old level's call is refused rather than "already": had it reached the judge, the
  // fake would have applied SEV1 and been asked twice.
  it.each<{ message: string; start: Severity | null; after: Severity | null; judgedAt: Severity[] }>([
    { message: "downgrade from SEV1 to SEV2", start: "SEV1", after: "SEV2", judgedAt: ["SEV2"] },
    { message: "bump it to SEV1, it was SEV2", start: "SEV2", after: "SEV1", judgedAt: ["SEV1"] },
    { message: "sev1 -> sev2", start: "SEV1", after: "SEV2", judgedAt: ["SEV2"] },
    { message: "downgrade from SEV1 to SEV2", start: null, after: "SEV2", judgedAt: ["SEV2"] },
    { message: "sev1 -> sev2", start: null, after: "SEV2", judgedAt: ["SEV2"] },
    { message: "SEV0", start: null, after: null, judgedAt: [] },
    { message: "SEV4", start: null, after: null, judgedAt: [] },
    { message: "P0", start: null, after: null, judgedAt: [] },
  ])("$message from $start leaves $after", async ({ message, start, after, judgedAt }) => {
    const ai = fakeWorkersAI([...SEVERITIES.map(setSeverity), { text: "Noted." }], {}, () => said("SEV1"));
    const { id } = await setupSlack(start);

    expect((await chat(id, message, { author: "Sam" })).status).toBe(200);

    expect((await settled(id)).severity).toBe(after);
    expect(ai.judged).toEqual(judgedAt.map((now) => severityQuestion(message, now)));
  });

  it("asks which level a yes to two levels means, and records neither", async () => {
    const ai = fakeWorkersAI(
      [{ text: TWO_LEVELS }, ...SEVERITIES.map(setSeverity), { text: "Which do you mean, SEV1 or SEV2?" }],
      {},
      () => said("SEV1"),
    );
    const { id } = await setupSlack();

    expect((await chat(id, "Search is failing for about half of queries.", { author: "Sam" })).status).toBe(200);
    const reply = await chat(id, "yes", { author: "Sam" });

    expect(reply.status).toBe(200);
    expect(reply.body).toContain("ask whether they mean SEV1 or SEV2");
    expect((await settled(id)).severity).toBeNull();
    expect(ai.judged).toEqual([]);
  });
});

describe("severity phrases in Slack (#13)", () => {
  /** One Slack message whose extraction proposes `extracted`, judged by a fake that reports `judge`. */
  async function extractOnSlack(text: string, extracted: Severity, mentioned: boolean, start: Severity | null = null, judge: Severity = "SEV1") {
    const extraction = { changes: [{ message: 0, operation: { type: "severity", severity: extracted } }], replies: [] };
    const ai = fakeWorkersAI([{ text: JSON.stringify(extraction) }], {}, () => said(judge));
    const add = vi.spyOn(Outbox.prototype, "add");
    const replies = () => add.mock.calls.flatMap(([channel, event]) => (channel === "slack" && event.type === "channel_reply" ? [event] : []));
    const { id, stub } = await setupSlack(start);
    const message = slack(1, text, mentioned);
    await stub.receiveInbound([message]);
    await finishSlackBatch(stub);
    /** The one "Not recorded" reply a mentioned person gets for `level`. */
    const notice = (level: Severity) => [{
      type: "channel_reply",
      threadTs: message.slack!.threadTs,
      text: expect.stringContaining(`Not recorded, since your message doesn't say to: set the severity to ${level}`),
    }];
    return { id, ai, replies, notice };
  }

  it.each<{ text: string; extracted: Severity; mentioned: boolean; after: Severity | null }>([
    { text: "sev1 -> sev2", extracted: "SEV1", mentioned: false, after: null },
    { text: "sev1 -> sev2", extracted: "SEV2", mentioned: false, after: "SEV2" },
    { text: "sev1 -&gt; sev2", extracted: "SEV2", mentioned: false, after: "SEV2" }, // as Slack sends a typed "->"
    { text: "Moving this to SEV0", extracted: "SEV1", mentioned: false, after: null },
    { text: "Moving this to SEV0", extracted: "SEV1", mentioned: true, after: null },
  ])("$text extracted as $extracted (mentioned: $mentioned) leaves $after", async ({ text, extracted, mentioned, after }) => {
    const { id, ai, replies, notice } = await extractOnSlack(text, extracted, mentioned);

    expect((await record(id)).severity).toBe(after);
    expect(ai.judged).toEqual([]);
    expect(replies()).toEqual(mentioned ? notice("SEV1") : []);
  });

  // Beside the level the rules find (SEV1 here), a level the message never names still goes to the
  // judge, which can find it in the message or refuse it.
  it.each<{ judge: Severity; mentioned: boolean; after: Severity | null }>([
    { judge: "SEV2", mentioned: false, after: "SEV2" },
    { judge: "SEV1", mentioned: true, after: null },
  ])("asks the judge about an unnamed level beside a stated one, which reports $judge", async ({ judge, mentioned, after }) => {
    const text = "It's like the SEV1 last week";
    const { id, ai, replies, notice } = await extractOnSlack(text, "SEV2", mentioned, null, judge);

    expect((await record(id)).severity).toBe(after);
    expect(ai.judged).toEqual([severityQuestion(text, "not set")]);
    expect(replies()).toEqual(mentioned ? notice("SEV2") : []);
  });

  it("sends no notice for a named level the record already holds", async () => {
    const { id, ai, replies } = await extractOnSlack("sev1 -> sev2", "SEV1", true, "SEV1");

    expect((await record(id)).severity).toBe("SEV1");
    expect(ai.judged).toEqual([]);
    expect(replies()).toEqual([]);
  });
});

describe("a Guide reply in a Slack thread is not the web chat's previous reply (#13)", () => {
  // A mentioned "sev1 -> sev2" extracted as SEV1, then SEV2 records SEV2 and tells the person SEV1
  // wasn't recorded. A web "ok" after it doesn't answer that notice, so a call for SEV1 goes to the
  // judge, which here reports SEV2 and refuses SEV1.
  it("sends a web agreement's call for the notice's level to the judge", async () => {
    const changes = (["SEV1", "SEV2"] as const).map((severity) => ({ message: 0, operation: { type: "severity", severity } }));
    const ai = fakeWorkersAI([{ text: JSON.stringify({ changes, replies: [] }) }, setSeverity("SEV1"), { text: "Noted." }], {}, () => said("SEV2"));
    const add = vi.spyOn(Outbox.prototype, "add");
    const { id, stub } = await setupSlack();
    await stub.receiveInbound([slack(1, "sev1 -> sev2", true)]);
    await finishSlackBatch(stub);

    expect((await record(id)).severity).toBe("SEV2");
    expect(ai.judged).toEqual([]);
    expect(add.mock.calls.some(([channel, event]) => channel === "slack" && event.type === "channel_reply" && event.text.includes("set the severity to SEV1"))).toBe(true);

    expect((await chat(id, "ok, Priya is IC", { author: "Sam" })).status).toBe(200);

    expect((await settled(id)).severity).toBe("SEV2");
    expect(ai.judged).toEqual([severityQuestion("ok, Priya is IC", "SEV2")]);
  });
});
