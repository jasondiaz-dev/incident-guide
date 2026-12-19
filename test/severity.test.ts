import { afterEach, describe, expect, it, vi } from "vitest";
import { SEVERITIES, type Severity } from "../src/shared/incident";
import { Outbox } from "../src/worker/channels/outbox";
import { chat, finishSlackBatch, record, settled, setupSlack, slack } from "./app";
import { fakeWorkersAI, said, type ModelReply } from "./fake-ai";

/**
 * The design's severity phrases (#13) through the real chat route and Slack. The judge fake always
 * reports SEV1: asked about SEV1 it would apply it, and it refuses any other level. So a change's
 * old level or a level beside one off the scale is recorded only if the rules let it through.
 */

afterEach(() => vi.restoreAllMocks());

const TWO_LEVELS = "SEV2, though it could become SEV1. Who is running the incident?";
const setSeverity = (severity: Severity): ModelReply => ({ calls: [{ name: "set_severity", args: { severity } }] });

/** The question the judge gets about severity, while the record holds `now`. It never holds the proposed level. */
const severityQuestion = (message: string, now: Severity) => ({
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
  // about SEV3, the level the message never names, while the record holds `judgedAt`.
  it.each<{ message: string; start: Severity | null; after: Severity | null; judgedAt: Severity[] }>([
    { message: "downgrade from SEV1 to SEV2", start: "SEV1", after: "SEV2", judgedAt: ["SEV2"] },
    { message: "bump it to SEV1, it was SEV2", start: "SEV2", after: "SEV1", judgedAt: ["SEV1"] },
    { message: "sev1 -> sev2", start: "SEV1", after: "SEV2", judgedAt: ["SEV2"] },
    { message: "SEV0", start: null, after: null, judgedAt: [] },
    { message: "SEV4", start: null, after: null, judgedAt: [] },
    { message: "P0", start: null, after: null, judgedAt: [] },
  ])("$message leaves $after", async ({ message, start, after, judgedAt }) => {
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
  it.each<{ text: string; extracted: Severity; mentioned: boolean; after: Severity | null }>([
    { text: "sev1 -> sev2", extracted: "SEV1", mentioned: false, after: null },
    { text: "sev1 -> sev2", extracted: "SEV2", mentioned: false, after: "SEV2" },
    { text: "sev1 -&gt; sev2", extracted: "SEV2", mentioned: false, after: "SEV2" }, // as Slack sends a typed "->"
    { text: "Moving this to SEV0", extracted: "SEV1", mentioned: false, after: null },
    { text: "Moving this to SEV0", extracted: "SEV1", mentioned: true, after: null },
  ])("$text extracted as $extracted (mentioned: $mentioned) leaves $after", async ({ text, extracted, mentioned, after }) => {
    const extraction = { changes: [{ message: 0, operation: { type: "severity", severity: extracted } }], replies: [] };
    const ai = fakeWorkersAI([{ text: JSON.stringify(extraction) }], {}, () => said("SEV1"));
    const add = vi.spyOn(Outbox.prototype, "add");
    const replies = () => add.mock.calls.flatMap(([channel, event]) => (channel === "slack" && event.type === "channel_reply" ? [event] : []));
    const { id, stub } = await setupSlack();
    const message = slack(1, text, mentioned);

    await stub.receiveInbound([message]);
    await finishSlackBatch(stub);

    expect((await record(id)).severity).toBe(after);
    expect(ai.judged).toEqual([]);
    const notice = "Not recorded, since your message doesn't say to: set the severity to SEV1";
    expect(replies()).toEqual(
      mentioned ? [{ type: "channel_reply", threadTs: message.slack!.threadTs, text: expect.stringContaining(notice) }] : [],
    );
  });
});
