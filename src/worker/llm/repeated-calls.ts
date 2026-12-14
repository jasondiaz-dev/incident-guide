import type { LanguageModelMiddleware } from "ai";

/**
 * Llama 3.3 sometimes makes the same tool call step after step and gets the same answer each time
 * (#75: it read the metrics ten times over, until the turn ran out of steps). These tell when a
 * call repeats one the model already made in the turn, so code can end the turn in words.
 */

type Prompt = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"]["prompt"];

/** A tool call as a step holds it. */
export type MadeCall = { toolName: string; input: unknown };

/**
 * What makes two calls the same: the tool and its input, with object keys in order and empty
 * (null) fields left out, as the tools treat them. Input given as JSON text is read first.
 */
export function callKey(toolName: string, input: unknown): string {
  return `${toolName} ${canonical(typeof input === "string" ? parsed(input) : input)}`;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const fields = Object.entries(value)
      .filter(([, field]) => field !== null && field !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${fields.map(([name, field]) => `${JSON.stringify(name)}:${canonical(field)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Whether the latest step made calls and every one of them repeats a call from an earlier step of
 * the turn. The model has nothing new to do, so the turn should end in words.
 */
export function onlyRepeats(steps: readonly { toolCalls: readonly MadeCall[] }[]): boolean {
  const latest = steps.at(-1)?.toolCalls ?? [];
  const made = new Set(steps.slice(0, -1).flatMap((step) => step.toolCalls.map((call) => callKey(call.toolName, call.input))));
  return latest.length > 0 && latest.every((call) => made.has(callKey(call.toolName, call.input)));
}

/** The calls made since the person's latest message, by callKey: this turn's calls so far. */
export function callsThisTurn(prompt: Prompt): Set<string> {
  const turn = prompt.slice(prompt.findLastIndex((message) => message.role === "user") + 1);
  const calls = new Set<string>();
  for (const message of turn) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type === "tool-call") calls.add(callKey(part.toolName, part.input));
    }
  }
  return calls;
}
