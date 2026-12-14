import { isStepCount, streamText, tool, wrapLanguageModel } from "ai";
import { convertArrayToReadableStream, convertReadableStreamToArray, MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { chatMiddleware } from "./model";
import { callKey } from "./repeated-calls";
import {
  readTextToolCall,
  recoverTextToolCalls,
  REPEATED_CALL_REPLY,
  TEXT_CALL_FALLBACK,
  type RecoveryOptions,
  type StreamPart,
} from "./text-tool-calls";

const TOOLS = ["assign_role", "set_severity"];
const ASSIGN = '{"name": "assign_role", "parameters": {"role": "commander", "person": "Priya"}}';
const ASSIGN_INPUT = JSON.stringify({ role: "commander", person: "Priya" });
const READ = '{"name": "query_metrics", "parameters": {}}';

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};
const finish = (unified: "stop" | "tool-calls" = "stop"): StreamPart => ({
  type: "finish",
  usage,
  finishReason: { unified, raw: unified },
});

/** A model step that writes `chunks` as one text block. */
function textStep(chunks: string[]): StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    ...chunks.map((delta): StreamPart => ({ type: "text-delta", id: "t1", delta })),
    { type: "text-end", id: "t1" },
    finish(),
  ];
}

async function recover(parts: StreamPart[], toolsAllowed = true, more: Partial<RecoveryOptions> = {}): Promise<StreamPart[]> {
  const stream = recoverTextToolCalls(convertArrayToReadableStream(parts), {
    toolNames: TOOLS,
    toolsAllowed,
    newCallId: () => "call-1",
    ...more,
  });
  return convertReadableStreamToArray(stream);
}

const textOf = (parts: StreamPart[]) =>
  parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("");

describe("readTextToolCall", () => {
  it.each([
    ["Llama's own format", ASSIGN],
    ["with arguments instead of parameters", '{"name": "assign_role", "arguments": {"role": "commander", "person": "Priya"}}'],
    ["with arguments as a JSON string", '{"name": "assign_role", "arguments": "{\\"role\\": \\"commander\\", \\"person\\": \\"Priya\\"}"}'],
    ["in OpenAI's shape", '{"type": "function", "function": {"name": "assign_role", "parameters": {"role": "commander", "person": "Priya"}}}'],
    ["after a python tag", `<|python_tag|>${ASSIGN}`],
    ["with space around it", `\n  ${ASSIGN}  \n`],
    ["followed by more text", `${ASSIGN}\n\nWho is on comms?`],
  ])("reads a call written %s", (_, text) => {
    expect(readTextToolCall(text, TOOLS)).toEqual({ kind: "call", toolName: "assign_role", input: ASSIGN_INPUT });
  });

  it.each([
    ["an unknown tool", '{"name": "page_everyone", "parameters": {}}'],
    ["JSON that is cut off", '{"name": "assign_role", "parameters": {"role": "comm'],
    ["JSON that doesn't parse", '{"name": "assign_role", parameters: {}}'],
    ["arguments that don't parse", '{"name": "assign_role", "arguments": "{role"}'],
  ])("calls %s broken", (_, text) => {
    expect(readTextToolCall(text, TOOLS)).toEqual({ kind: "broken" });
  });

  it.each([
    "Who is running the incident?",
    "{braces} are fine in a sentence",
    '{"impact": "half of searches fail"}',
    "",
  ])("leaves ordinary text %j alone", (text) => {
    expect(readTextToolCall(text, TOOLS)).toEqual({ kind: "text" });
  });
});

describe("recoverTextToolCalls", () => {
  it("turns a call written as text into a tool call, even when it streams in pieces", async () => {
    const parts = await recover(textStep(['{"name": "assign', '_role", "parameters": ', '{"role": "commander", "person": "Priya"}}']));
    expect(parts).toEqual([
      { type: "stream-start", warnings: [] },
      { type: "tool-call", toolCallId: "call-1", toolName: "assign_role", input: ASSIGN_INPUT },
      // The loop goes on to run the tool; the provider's own reason is kept as raw.
      { type: "finish", usage, finishReason: { unified: "tool-calls", raw: "stop" } },
    ]);
  });

  it("asks again instead of showing a call on a step that must answer in words", async () => {
    const parts = await recover(textStep([ASSIGN]), false);
    expect(parts.some((part) => part.type === "tool-call")).toBe(false);
    expect(textOf(parts)).toBe(TEXT_CALL_FALLBACK);
    expect(parts.at(-1)).toEqual(finish());
  });

  it("only says Noted. for a call the turn already made, written out on a step that must answer in words (#75)", async () => {
    const madeThisTurn = new Set([callKey("assign_role", { person: "Priya", role: "commander" })]);
    const parts = await recover(textStep([ASSIGN]), false, { madeThisTurn });
    expect(parts.some((part) => part.type === "tool-call")).toBe(false);
    expect(textOf(parts)).toBe(REPEATED_CALL_REPLY);
    // On the reply step no tools are offered at all, so the call names none of them.
    const read = await recover(textStep([READ]), false, { toolNames: [], madeThisTurn: new Set([callKey("query_metrics", {})]) });
    expect(textOf(read)).toBe(REPEATED_CALL_REPLY);
  });

  it("still asks again for a call the turn hasn't made (#75)", async () => {
    const madeThisTurn = new Set([callKey("assign_role", { role: "commander", person: "Sam" })]);
    expect(textOf(await recover(textStep([ASSIGN]), false, { madeThisTurn }))).toBe(TEXT_CALL_FALLBACK);
  });

  it("asks again instead of showing a call to an unknown tool", async () => {
    const parts = await recover(textStep(['{"name": "page_everyone", "parameters": {}}']));
    expect(textOf(parts)).toBe(TEXT_CALL_FALLBACK);
  });

  it("passes an ordinary reply through unchanged", async () => {
    const step = textStep(["Who is ", "running the incident?"]);
    expect(await recover(step)).toEqual(step);
  });

  it("passes text that starts with a brace but isn't a call through unchanged", async () => {
    const step = textStep(["{braces}", " in a sentence"]);
    expect(await recover(step)).toEqual(step);
  });

  it("leaves real tool calls alone", async () => {
    const step: StreamPart[] = [
      { type: "tool-call", toolCallId: "real", toolName: "set_severity", input: '{"severity":"SEV1"}' },
      finish("tool-calls"),
    ];
    expect(await recover(step)).toEqual(step);
  });
});

describe("the chat middleware", () => {
  it("runs a call the model wrote as text, then asks the model for its reply", async () => {
    const assigned: unknown[] = [];
    const model = new MockLanguageModelV4({
      doStream: [
        { stream: convertArrayToReadableStream(textStep([ASSIGN])) },
        { stream: convertArrayToReadableStream(textStep(["Who is on comms?"])) },
      ],
    });
    const result = streamText({
      model: wrapLanguageModel({ model, middleware: chatMiddleware }),
      prompt: "me",
      tools: {
        assign_role: tool({
          description: "Assign an incident role.",
          inputSchema: z.object({ role: z.enum(["commander", "comms", "ops"]), person: z.string() }),
          execute: async (input) => {
            assigned.push(input);
            return { ok: true };
          },
        }),
      },
      stopWhen: isStepCount(3),
    });
    expect(await result.text).toBe("Who is on comms?");
    expect(assigned).toEqual([{ role: "commander", person: "Priya" }]);
    expect(model.doStreamCalls).toHaveLength(2);
  });

  it("ends in words when the reply step writes out a call the turn already made (#75)", async () => {
    let reads = 0;
    const call: StreamPart[] = [
      { type: "stream-start", warnings: [] },
      { type: "tool-call", toolCallId: "c1", toolName: "query_metrics", input: "{}" },
      finish("tool-calls"),
    ];
    const model = new MockLanguageModelV4({
      doStream: [{ stream: convertArrayToReadableStream(call) }, { stream: convertArrayToReadableStream(textStep([READ])) }],
    });
    const result = streamText({
      model: wrapLanguageModel({ model, middleware: chatMiddleware }),
      prompt: "What do the metrics say?",
      tools: {
        query_metrics: tool({
          description: "Read the metrics.",
          inputSchema: z.object({}),
          execute: async () => {
            reads += 1;
            return { ok: true, message: "Errors are back to normal." };
          },
        }),
      },
      // As the IncidentAgent's reply step: no tools offered.
      prepareStep: ({ stepNumber }) => (stepNumber === 0 ? {} : { toolChoice: "none", activeTools: [] }),
      stopWhen: isStepCount(3),
    });
    expect(await result.text).toBe(REPEATED_CALL_REPLY);
    expect(reads).toBe(1);
    expect(model.doStreamCalls).toHaveLength(2);
    expect(model.doStreamCalls[1]?.tools ?? []).toEqual([]);
  });
});
