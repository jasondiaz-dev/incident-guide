import { describe, expect, it } from "vitest";
import { callKey, callsThisTurn, onlyRepeats } from "./repeated-calls";

describe("callKey", () => {
  it("same key for the same input with keys in a different order", () => {
    expect(callKey("add_timeline_event", { kind: "comms", text: "x" })).toBe(callKey("add_timeline_event", { text: "x", kind: "comms" }));
  });

  it("same key when a null field is dropped", () => {
    expect(callKey("add_timeline_event", { text: "x", at: null })).toBe(callKey("add_timeline_event", { text: "x" }));
  });

  it("same key for a JSON string and the object it holds", () => {
    expect(callKey("add_timeline_event", '{"text":"x"}')).toBe(callKey("add_timeline_event", { text: "x" }));
  });

  it("different keys for different tool names with the same input", () => {
    expect(callKey("add_timeline_event", { text: "x" })).not.toBe(callKey("set_impact", { text: "x" }));
  });

  it("different keys for the same tool with different values", () => {
    expect(callKey("add_timeline_event", { text: "x" })).not.toBe(callKey("add_timeline_event", { text: "y" }));
  });
});

describe("onlyRepeats", () => {
  it("false when there are no steps", () => {
    expect(onlyRepeats([])).toBe(false);
  });

  it("false when the last step has no calls", () => {
    expect(onlyRepeats([{ toolCalls: [{ toolName: "query_metrics", input: {} }] }, { toolCalls: [] }])).toBe(false);
  });

  it("true when the last step only repeats an earlier step's call", () => {
    const steps = [
      { toolCalls: [{ toolName: "add_timeline_event", input: { text: "x" } }] },
      { toolCalls: [{ toolName: "query_metrics", input: {} }] },
      { toolCalls: [{ toolName: "query_metrics", input: {} }] },
    ];
    expect(onlyRepeats(steps)).toBe(true);
  });

  it("false when the last step makes a new call", () => {
    const steps = [
      { toolCalls: [{ toolName: "query_metrics", input: {} }] },
      { toolCalls: [{ toolName: "set_service", input: { service: "checkout" } }] },
    ];
    expect(onlyRepeats(steps)).toBe(false);
  });

  it("false when the last step repeats one call but also makes a new one", () => {
    const steps = [
      { toolCalls: [{ toolName: "query_metrics", input: {} }] },
      {
        toolCalls: [
          { toolName: "query_metrics", input: {} },
          { toolName: "set_service", input: { service: "checkout" } },
        ],
      },
    ];
    expect(onlyRepeats(steps)).toBe(false);
  });

  it("false when one step holds the same call twice and no earlier step made it", () => {
    const steps = [
      {
        toolCalls: [
          { toolName: "query_metrics", input: {} },
          { toolName: "query_metrics", input: {} },
        ],
      },
    ];
    expect(onlyRepeats(steps)).toBe(false);
  });
});

describe("callsThisTurn", () => {
  it("returns only the calls made since the latest user message", () => {
    const prompt: Parameters<typeof callsThisTurn>[0] = [
      { role: "user", content: [{ type: "text", text: "first" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "1", toolName: "set_service", input: { service: "checkout" } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "1",
            toolName: "set_service",
            output: { type: "json", value: { ok: true } },
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "second" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "2", toolName: "query_metrics", input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "2",
            toolName: "query_metrics",
            output: { type: "json", value: { count: 3 } },
          },
        ],
      },
    ];
    expect(callsThisTurn(prompt)).toEqual(new Set([callKey("query_metrics", {})]));
  });

  it("gives an empty set for an empty prompt", () => {
    expect(callsThisTurn([])).toEqual(new Set());
  });
});
