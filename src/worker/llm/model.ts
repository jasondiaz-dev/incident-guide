import { createAI, CloudflareAIError } from "agents/models/ai-sdk";
import {
  InvalidToolInputError,
  NoSuchToolError,
  RetryError,
  wrapLanguageModel,
  type LanguageModelMiddleware,
} from "ai";
import { callsThisTurn } from "./repeated-calls";
import { recoverTextToolCalls } from "./text-tool-calls";

/** The one place the chat model is chosen. */
export const CHAT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

const RETRIES = 2;
const RETRY_DELAY_MS = 500;

export function chatModel(env: Env) {
  return wrapLanguageModel({ model: createAI({ binding: env.AI })(CHAT_MODEL), middleware: chatMiddleware });
}

/** What the chat model's calls go through; exported so tests can wrap a mock model with it. */
export const chatMiddleware: LanguageModelMiddleware = {
  specificationVersion: "v4",
  transformParams: async ({ params }) => ({ ...params, prompt: oneToolCallPerMessage(params.prompt) }),
  // Retried here because these fail before any output, so a retry can't repeat anything.
  wrapGenerate: ({ doGenerate }) => withRetry(doGenerate),
  wrapStream: async ({ doStream, params }) => {
    const result = await withRetry(doStream);
    const toolNames = (params.tools ?? []).flatMap((tool) => (tool.type === "function" ? [tool.name] : []));
    const toolsAllowed = toolNames.length > 0 && params.toolChoice?.type !== "none";
    const madeThisTurn = callsThisTurn(params.prompt);
    return { ...result, stream: recoverTextToolCalls(result.stream, { toolNames, toolsAllowed, madeThisTurn }) };
  },
};

type Prompt = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"]["prompt"];

/**
 * Llama 3.3's chat template rejects any assistant message holding more than one tool call
 * ("This model only supports single tool-calls at once!"), yet the model now and then makes two
 * in one step. The stored history keeps that message, so without this every later turn of the
 * incident's chat fails too. Replays each call as its own assistant message followed by its own
 * result, the shape the model produces when it makes one call per step.
 */
export function oneToolCallPerMessage(prompt: Prompt): Prompt {
  const out: Prompt = [];
  for (let i = 0; i < prompt.length; i += 1) {
    const message = prompt[i]!;
    const results = prompt[i + 1];
    if (message.role !== "assistant" || results?.role !== "tool") {
      out.push(message);
      continue;
    }
    const calls = message.content.filter((part) => part.type === "tool-call");
    if (calls.length < 2) {
      out.push(message);
      continue;
    }
    const rest = message.content.filter((part) => part.type !== "tool-call");
    calls.forEach((call, n) => {
      out.push({ ...message, content: n === 0 ? [...rest, call] : [call] });
      const own = results.content.filter((part) => "toolCallId" in part && part.toolCallId === call.toolCallId);
      if (own.length > 0) out.push({ ...results, content: own });
    });
    i += 1; // The tool message was split up with the calls.
  }
  return out;
}

/**
 * Retries a model call that failed before it produced anything because the binding returned no
 * response at all (seen locally as "Cannot read properties of undefined (reading 'get')" inside
 * the Agents SDK, about one call in fifteen). The AI SDK already retries Workers AI's own
 * retryable errors, such as rate limits, so retrying those here too would multiply the calls.
 */
async function withRetry<T>(call: () => PromiseLike<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= RETRIES || !isTransient(error)) throw error;
      console.warn(`model call failed, retrying (${attempt + 1}/${RETRIES})`, error instanceof Error ? error.message : error);
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (attempt + 1)));
    }
  }
}

function isTransient(error: unknown): boolean {
  return error instanceof CloudflareAIError && error.code === "unknown" && error.status === undefined;
}

/** The error underneath the AI SDK's retry wrapper, if there is one. */
function rootError(error: unknown): unknown {
  return RetryError.isInstance(error) ? (error.lastError ?? error) : error;
}

/** Workers AI's answer when the account's free daily allocation (10,000 neurons) is used up. */
function isDailyQuotaExhausted(error: CloudflareAIError): boolean {
  return /daily free allocation|neurons/i.test(`${error.message} ${error.responseBody ?? ""}`);
}

/**
 * Turns a failure during a chat reply into the sentence the user sees in the chat.
 * Tool-input errors go back to the model verbatim, so it can correct its own call.
 */
export function describeChatError(thrown: unknown): string {
  if (InvalidToolInputError.isInstance(thrown) || NoSuchToolError.isInstance(thrown)) {
    return thrown.message;
  }
  console.error("chat error", thrown);
  const error = rootError(thrown);
  if (error instanceof CloudflareAIError) {
    switch (error.code) {
      case "rate-limit":
        if (isDailyQuotaExhausted(error)) {
          return "This Cloudflare account has used up its free daily Workers AI allowance, so the Guide can't reply until it resets at midnight UTC (or the account moves to the Workers Paid plan).";
        }
        return "Workers AI is rate limiting requests right now. Wait a few seconds, then send your message again.";
      case "auth":
        return "The Guide couldn't reach Workers AI: the AI binding isn't authorized. Check that Wrangler is signed in (npx wrangler login).";
      case "not-found":
        return `The model ${CHAT_MODEL} isn't available on Workers AI.`;
      default:
        return "Workers AI couldn't produce a reply just now. Send your message again.";
    }
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return "The reply took too long and was stopped. Send your message again.";
  }
  return "Something went wrong while writing the reply. Send your message again.";
}
