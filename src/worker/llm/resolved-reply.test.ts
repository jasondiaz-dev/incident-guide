import { isTextUIPart, toUIMessageStream, type TextStreamPart, type ToolSet, type UIMessage } from "ai";
import { convertArrayToReadableStream, convertReadableStreamToArray } from "ai/test";
import { describe, expect, it } from "vitest";
import { blankIncident, type Incident } from "../../shared/incident";
import { keepsBlock, resolvedReply, sayWhenResolved } from "./resolved-reply";

type Part = TextStreamPart<ToolSet>;

const RUNNING = "The postmortem draft is being written and will appear under Postmortem in the record.";
const FULL = `INC-2 is resolved. ${RUNNING}`;
/** A reply with Markdown in it, as the prompt allows ("a short list"). */
const LIST = "Next steps:\n1. Update the status page.\n2. Thank the team.";

/** INC-2 (or `number`) with its status and its postmortem at `postmortem`. */
function incident(postmortem: Incident["postmortem"]["status"], status: Incident["status"] = "resolved", number = 2): Incident {
  const blank = blankIncident("inc", new Date("2026-12-14T10:00:00Z"));
  return { ...blank, number, status, postmortem: { ...blank.postmortem, status: postmortem } };
}

// Stream parts with only the fields the transform reads; the rest don't matter here.
const part = (value: Record<string, unknown>) => value as unknown as Part;
const startStep = part({ type: "start-step", request: {}, warnings: [] });
const finishStep = part({ type: "finish-step", finishReason: "stop" });
const finish = part({ type: "finish", finishReason: "stop" });
const resolveCall = part({ type: "tool-call", toolCallId: "c1", toolName: "resolve_incident", input: {} });
const resolveResult = (output: unknown) => part({ type: "tool-result", toolCallId: "c1", toolName: "resolve_incident", input: {}, output });
const RESOLVED = resolveResult({ ok: true, message: "Resolved at 2026-12-14T10:00:00.000Z." });

/** One text block, sent as `deltas`. */
function text(id: string, ...deltas: string[]): Part[] {
  return [
    part({ type: "text-start", id }),
    ...deltas.map((delta) => part({ type: "text-delta", id, text: delta })),
    part({ type: "text-end", id }),
  ];
}

/** A step that resolves the incident, then a reply step with `reply`'s parts. */
const resolveThen = (reply: Part[]): Part[] => [startStep, resolveCall, RESOLVED, finishStep, startStep, ...reply, finishStep, finish];

async function run(parts: Part[], options: { wasOpen?: boolean; record?: Incident } = {}): Promise<Part[]> {
  const record = options.record ?? incident("running");
  return convertReadableStreamToArray(
    sayWhenResolved(convertArrayToReadableStream(parts), { wasOpen: options.wasOpen ?? true, record: () => record }),
  );
}

/** The id code gave the sentence's own block, when no block of the model's was there to take. */
function sentenceId(parts: Part[]): string {
  const start = parts.find((each) => each.type === "text-start" && each.id.startsWith("resolved-"));
  expect(start).toBeDefined();
  return (start as { id: string }).id;
}

/** The text of each text block in `parts`, in order. */
function blocks(parts: Part[]): { id: string; text: string }[] {
  const found: { id: string; text: string }[] = [];
  for (const each of parts) {
    if (each.type === "text-start") found.push({ id: each.id, text: "" });
    if (each.type === "text-delta") found.find((block) => block.id === each.id)!.text += each.text;
  }
  return found;
}

describe("resolvedReply", () => {
  it("reads the record", () => {
    expect(resolvedReply(incident("running"))).toEqual({ resolved: "INC-2 is resolved.", postmortem: RUNNING });
    expect(resolvedReply(incident("done")).postmortem).toBe("The postmortem draft is ready, under Postmortem in the record.");
    expect(resolvedReply(incident("failed")).postmortem).toBe("The postmortem couldn't be started.");
    expect(resolvedReply(incident("none"))).not.toHaveProperty("postmortem");
    expect(resolvedReply(incident("running", "resolved", 0))).toEqual({ resolved: "The incident is resolved.", postmortem: RUNNING });
  });
});

describe("keepsBlock", () => {
  it("drops a bare Noted.", () => {
    expect(keepsBlock("Noted.")).toBe(false);
    expect(keepsBlock(" noted! ")).toBe(false);
    expect(keepsBlock("**Noted.**")).toBe(false);
  });

  it("drops a block that mentions resolving, closing or the postmortem, which the sentence says", () => {
    for (const said of [
      "I've resolved the incident.",
      "The postmortem is being drafted.",
      "A post-mortem will follow.",
      "I'll start the post mortem now.",
      "Resolution confirmed at 10:02.",
      "Incident closure noted.",
      "Resolved. Writing the postmortem.",
      "INC-2 closes now.",
      // The whole block goes, its other words too.
      "I've closed INC-2. Remember to update the status page.",
      // Something else that resolved goes too: one rule, no guessing at what was meant.
      "The rollback worked and it resolved the errors.",
    ]) {
      expect(keepsBlock(said), said).toBe(false);
    }
  });

  it("keeps any other block", () => {
    for (const kept of [
      "Who is running the incident?",
      LIST,
      "Noted, thanks.",
      "Thanks for the disclosure.",
      // "close" as in near, not as in closing the incident.
      "Keep a close eye on checkout error rates for the next hour.",
    ]) {
      expect(keepsBlock(kept), kept).toBe(true);
    }
  });
});

describe("sayWhenResolved", () => {
  it("passes every part through on a turn that didn't resolve", async () => {
    const noted = text("t1", "Noted.");
    // (a) No resolve at all.
    const plain = [startStep, ...noted, finishStep, finish];
    expect(await run(plain)).toEqual(plain);
    // (b) A resolve that was refused or held for a click.
    const held = resolveThen(noted).map((each) =>
      each === RESOLVED ? resolveResult({ ok: false, error: "The user hasn't asked to resolve the incident.", awaiting: { id: "p1", summary: "Resolve" } }) : each,
    );
    expect(await run(held)).toEqual(held);
    // (c) An incident that was already resolved when the turn began.
    const again = resolveThen(noted).map((each) => (each === RESOLVED ? resolveResult({ ok: true, message: "The incident was already resolved." }) : each));
    expect(await run(again, { wasOpen: false })).toEqual(again);
    // (d) Another tool's ok: true, while the incident was resolved elsewhere (Slack, say) during the turn.
    const other = resolveThen(noted).map((each) =>
      each === resolveCall
        ? part({ type: "tool-call", toolCallId: "c1", toolName: "add_action_item", input: {} })
        : each === RESOLVED
          ? part({ type: "tool-result", toolCallId: "c1", toolName: "add_action_item", input: {}, output: { ok: true, message: "Added." } })
          : each,
    );
    expect(await run(other)).toEqual(other);
  });

  it("drops a block that says what the sentence says, and says the sentence in its place", async () => {
    // A bare Noted. as the model streams it, and as the #75 middleware sends it in one piece.
    for (const reply of [text("t1", "Not", "ed."), text("t1", "Noted.")]) {
      expect(await run(resolveThen(reply))).toEqual(resolveThen(text("t1", FULL)));
    }
    for (const said of ["I've resolved the incident.", "The postmortem is being drafted.", "I've closed INC-2. Remember to update the status page."]) {
      expect(await run(resolveThen(text("t1", said)))).toEqual(resolveThen(text("t1", FULL)));
    }
  });

  it("keeps any other block whole, after the sentence in a block of its own", async () => {
    const list = text("t1", "Next steps:\n", "1. Update the status page.\n", "2. Thank the team.");
    const out = await run(resolveThen(list));
    // The model's parts come out as they went in, byte for byte.
    expect(out).toEqual(resolveThen([...text(sentenceId(out), FULL), ...list]));
    expect(blocks(out).map((block) => block.text)).toEqual([FULL, LIST]);
  });

  it("holds every block after the resolve to the same rule, not just the first", async () => {
    const thanks = text("t3", "Thanks, everyone.");
    // The first block kept: the sentence goes before it, then the postmortem block is dropped.
    const kept = text("t1", LIST);
    const out = await run(resolveThen([...kept, ...text("t2", "The postmortem is being drafted."), finishStep, startStep, ...thanks]));
    expect(out).toEqual(resolveThen([...text(sentenceId(out), FULL), ...kept, finishStep, startStep, ...thanks]));
    // The first block dropped: the sentence takes its place, and a later block about closing goes too.
    expect(await run(resolveThen([...text("t1", "Noted."), ...text("t2", "INC-2 is closed."), finishStep, startStep, ...thanks]))).toEqual(
      resolveThen([...text("t1", FULL), finishStep, startStep, ...thanks]),
    );
    // Two Noted. blocks in two steps: the sentence once.
    const twice = await run(resolveThen([...text("t1", "Noted."), finishStep, startStep, ...text("t2", "Noted.")]));
    expect(blocks(twice)).toEqual([{ id: "t1", text: FULL }]);
  });

  it("keeps a block held while tool parts go by, and settles it at its text-end", async () => {
    // The Workers AI provider's flush closes a response's tool calls before its text, so text that
    // follows a tool call in one response has tool-input-end and tool-call before its text-end.
    const toolsBefore = [
      part({ type: "tool-input-start", id: "c2", toolName: "set_status" }),
      part({ type: "tool-input-delta", id: "c2", delta: '{"status":"monitoring"}' }),
    ];
    const toolsBetween = [
      part({ type: "tool-input-end", id: "c2" }),
      part({ type: "tool-call", toolCallId: "c2", toolName: "set_status", input: { status: "monitoring" } }),
    ];
    const refused = part({ type: "tool-result", toolCallId: "c2", toolName: "set_status", input: {}, output: { ok: false, error: "Already resolved." } });
    const opened = (words: string) => [part({ type: "text-start", id: "t1" }), part({ type: "text-delta", id: "t1", text: words })];
    const ended = part({ type: "text-end", id: "t1" });
    // Dropped: the sentence takes the block's id.
    const noted = await run(resolveThen([...toolsBefore, ...opened("Noted."), ...toolsBetween, ended, refused]));
    expect(noted).toEqual(resolveThen([...toolsBefore, ...toolsBetween, ...text("t1", FULL), refused]));
    // Kept: the sentence in a block of its own, then the block as it came.
    const question = await run(resolveThen([...toolsBefore, ...opened("Who is running the incident?"), ...toolsBetween, ended, refused]));
    expect(question).toEqual(
      resolveThen([...toolsBefore, ...toolsBetween, ...text(sentenceId(question), FULL), ...opened("Who is running the incident?"), ended, refused]),
    );
  });

  describe("says it once, before finish, when no block after the resolve was settled", () => {
    /** The parts before finish, and checks that the last text block is the sentence, right before it. */
    async function endsWithSentence(input: Part[]): Promise<Part[]> {
      const out = await run(input);
      expect(out.at(-1)).toEqual(finish);
      const [start, delta, end] = out.slice(-4, -1) as [Part, Part, Part];
      expect(start).toMatchObject({ type: "text-start" });
      expect(start.type === "text-start" && start.id.startsWith("resolved-")).toBe(true);
      const id = (start as { id: string }).id;
      expect(delta).toEqual({ type: "text-delta", id, text: FULL });
      expect(end).toEqual({ type: "text-end", id });
      return out.slice(0, -4);
    }

    it("(a) a reply step with no text", async () => {
      const input = resolveThen([]);
      expect(await endsWithSentence(input)).toEqual(input.slice(0, -1));
    });

    it("(b) text from the response that called resolve_incident, which streamed before the resolve, unchanged", async () => {
      for (const words of ["Noted.", "Resolving INC-2 now."]) {
        const input = [startStep, ...text("t0", words), resolveCall, RESOLVED, finishStep, finish];
        expect(await endsWithSentence(input)).toEqual(input.slice(0, -1));
      }
    });

    it("(c) a held block that another part interrupts", async () => {
      const interrupted = [part({ type: "text-start", id: "t1" }), part({ type: "text-delta", id: "t1", text: "Noted." })];
      const reasoning = [part({ type: "reasoning-start", id: "r1" }), part({ type: "reasoning-end", id: "r1" })];
      const error = [part({ type: "error", error: new Error("Workers AI failed") })];
      // Reasoning, an error, or the step's finish-step (resolveThen's own) with no text-end before it.
      for (const interrupter of [reasoning, error, []]) {
        const input = resolveThen([...interrupted, ...interrupter]);
        // Given back as it came, with no text-end added, and the sentence still comes before finish.
        expect(await endsWithSentence(input)).toEqual(input.slice(0, -1));
      }
    });

    it("(d) a stream that ends while a block is held", async () => {
      const input = [startStep, resolveCall, RESOLVED, finishStep, startStep, part({ type: "text-start", id: "t1" }), part({ type: "text-delta", id: "t1", text: "Not" })];
      expect(await run(input)).toEqual(input);
    });
  });

  it("gives the UI message the sentence, as the browser and the saved reply read it", async () => {
    for (const [reply, shown] of [
      [[], [FULL]],
      [text("t1", "Noted."), [FULL]],
      [text("t1", LIST), [FULL, LIST]],
    ] as [Part[], string[]][]) {
      let saved: UIMessage | undefined;
      const chunks = toUIMessageStream({
        stream: sayWhenResolved(convertArrayToReadableStream(resolveThen(reply)), { wasOpen: true, record: () => incident("running") }),
        onEnd: ({ responseMessage }) => {
          saved = responseMessage;
        },
      });
      await convertReadableStreamToArray(chunks);
      expect(saved?.parts.filter(isTextUIPart).map((each) => each.text)).toEqual(shown);
    }
  });
});
