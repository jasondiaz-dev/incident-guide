import type { LanguageModelMiddleware } from "ai";
import { callKey } from "./repeated-calls";

/**
 * Llama 3.3 on Workers AI now and then writes a tool call as its reply text, in its own format
 * (`{"name": "assign_role", "parameters": {...}}`), instead of making the call (#33). Nothing is
 * recorded and the person sees raw JSON. This turns such text back into a real tool call, which
 * then runs through the same tool and guards as any other, or, when no call can be made, into a
 * plain question.
 */

type StreamResult = Awaited<ReturnType<NonNullable<LanguageModelMiddleware["wrapStream"]>>>;
export type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

/** Shown instead of a tool call the model wrote out but that can't be made. */
export const TEXT_CALL_FALLBACK = "I couldn't record that just now. Could you say it again?";

/**
 * Shown instead of a call the model wrote out again on a step that can't make calls (#75): the
 * turn already made that call, so nothing was lost and there is nothing to ask again. On a web
 * turn that resolved the incident, IncidentAgent shows the resolve instead (sayWhenResolved, #78).
 */
export const REPEATED_CALL_REPLY = "Noted.";

/** Llama's marker for a tool call written as text; it sometimes leaks into the reply. */
const PYTHON_TAG = "<|python_tag|>";

/** Text that opens like a tool call: `{"name":`, `{"type":`, `{"function":`, `{"parameters":`. */
const OPENS_LIKE_A_CALL = /^\{\s*"(?:name|type|function|parameters|arguments)"\s*:/;

/** The text without surrounding space or a leading python tag. */
function body(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith(PYTHON_TAG) ? trimmed.slice(PYTHON_TAG.length).trim() : trimmed;
}

/** True while a reply streamed so far could still turn out to be a tool call. */
function mightBeACall(soFar: string): boolean {
  const start = soFar.trimStart();
  if (PYTHON_TAG.startsWith(start)) return true;
  const rest = start.startsWith(PYTHON_TAG) ? start.slice(PYTHON_TAG.length).trimStart() : start;
  return rest === "" || rest.startsWith("{");
}

/** The JSON object the text opens with, by matching braces outside strings; undefined if unclosed. */
function leadingObject(text: string): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(0, i + 1);
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The name and arguments of a call in any of the shapes Llama writes:
 * `{"name", "parameters"}`, `{"name", "arguments"}` (arguments possibly a JSON string), or
 * `{"type": "function", "function": {...}}`.
 */
function asCall(value: unknown): { name: string; args: Record<string, unknown> } | undefined {
  if (!isRecord(value)) return undefined;
  const call = isRecord(value.function) ? value.function : value;
  let args: unknown = call.parameters ?? call.arguments ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  return typeof call.name === "string" && isRecord(args) ? { name: call.name, args } : undefined;
}

/** What a reply that may be a written-out tool call turned out to be. */
export type TextReading =
  | { kind: "call"; toolName: string; input: string }
  /** It is (or opens like) a tool call, but not one of these tools, or it doesn't parse. */
  | { kind: "broken" }
  /** Ordinary text. */
  | { kind: "text" };

/**
 * The call a reply writes out, whatever tool it names; "broken" when the text opens like a call
 * but doesn't parse as one; undefined for ordinary text.
 */
function writtenCall(text: string): { name: string; args: Record<string, unknown> } | "broken" | undefined {
  const rest = body(text);
  if (!rest.startsWith("{")) return undefined;
  const object = leadingObject(rest);
  let parsed: unknown;
  try {
    parsed = object === undefined ? undefined : JSON.parse(object);
  } catch {
    parsed = undefined;
  }
  return asCall(parsed) ?? (OPENS_LIKE_A_CALL.test(rest) ? "broken" : undefined);
}

export function readTextToolCall(text: string, toolNames: readonly string[]): TextReading {
  const call = writtenCall(text);
  if (call === undefined) return { kind: "text" };
  if (call !== "broken" && toolNames.includes(call.name)) {
    return { kind: "call", toolName: call.name, input: JSON.stringify(call.args) };
  }
  return { kind: "broken" };
}

export type RecoveryOptions = {
  /** The function tools offered on this step. */
  toolNames: readonly string[];
  /** False on a step that must answer in words (no tools, or tool choice "none"). */
  toolsAllowed: boolean;
  /** The calls this turn has made so far, by callKey (see callsThisTurn). */
  madeThisTurn?: ReadonlySet<string>;
  newCallId?: () => string;
};

/**
 * Passes the model's stream through, except that a text block that might be a written-out tool
 * call is held back until it ends. Then it becomes the tool call (when the step allows tools),
 * "Noted." (when it can't be made but the turn already made that call), the fallback question
 * (when it can't be made), or, being ordinary text, is released unchanged. Text that can't be a
 * call is released as soon as that is clear, so replies still stream.
 */
export function recoverTextToolCalls(stream: ReadableStream<StreamPart>, options: RecoveryOptions): ReadableStream<StreamPart> {
  const newCallId = options.newCallId ?? (() => `text-call-${crypto.randomUUID()}`);
  let held: { id: string; parts: StreamPart[]; text: string } | undefined;
  let madeCall = false;

  const release = (controller: TransformStreamDefaultController<StreamPart>) => {
    for (const part of held?.parts ?? []) controller.enqueue(part);
    held = undefined;
  };

  const settle = (controller: TransformStreamDefaultController<StreamPart>) => {
    if (!held) return;
    const call = writtenCall(held.text);
    if (call === undefined) return release(controller);
    const id = held.id;
    held = undefined;
    if (call !== "broken" && options.toolsAllowed && options.toolNames.includes(call.name)) {
      controller.enqueue({ type: "tool-call", toolCallId: newCallId(), toolName: call.name, input: JSON.stringify(call.args) });
      madeCall = true;
      return;
    }
    // The model writing out a call the turn already made is going round in circles: it has no
    // reply of its own, but nothing failed to record (#75).
    const repeat = call !== "broken" && options.madeThisTurn?.has(callKey(call.name, call.args));
    controller.enqueue({ type: "text-start", id });
    controller.enqueue({ type: "text-delta", id, delta: repeat ? REPEATED_CALL_REPLY : TEXT_CALL_FALLBACK });
    controller.enqueue({ type: "text-end", id });
  };

  return stream.pipeThrough(
    new TransformStream<StreamPart, StreamPart>({
      transform(part, controller) {
        if (held && "id" in part && part.id === held.id) {
          held.parts.push(part);
          if (part.type === "text-delta") {
            held.text += part.delta;
            if (!mightBeACall(held.text)) release(controller);
          } else if (part.type === "text-end") {
            settle(controller);
          }
          return;
        }
        // Anything else ends the held block first, so the order of parts is kept.
        settle(controller);
        if (part.type === "text-start") {
          held = { id: part.id, parts: [part], text: "" };
        } else if (part.type === "finish" && madeCall) {
          // The step ended in a tool call, so the loop runs the tool and asks the model again.
          controller.enqueue({ ...part, finishReason: { unified: "tool-calls", raw: part.finishReason.raw } });
        } else {
          controller.enqueue(part);
        }
      },
      flush(controller) {
        settle(controller);
      },
    }),
  );
}
