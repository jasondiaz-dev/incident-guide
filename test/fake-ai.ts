import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { EMBEDDING_MODEL } from "../src/worker/llm/embeddings";
import { JUDGE_MODEL, type JudgeAnswer as JudgeOutput, type JudgeStatement, type SubjectKind } from "../src/worker/llm/judge";
import { CHAT_MODEL } from "../src/worker/llm/model";

/**
 * Workers AI, faked for the tests. The Agents SDK's model provider calls
 * `env.AI.run(model, input, { returnRawResponse: true })` with an OpenAI-style chat request and
 * reads an OpenAI `chat.completion` back (a JSON body is accepted for streamed turns too), so the
 * fake answers in that shape. The AI binding is one object shared by the tests, the agents and the
 * Workflows, so spying on it here reaches all of them.
 */

/** A chat-model request, as the provider sends it. */
export type ChatRequest = {
  messages: { role: string; content?: unknown; tool_calls?: unknown }[];
  tools?: { type: string; function: { name: string } }[];
  tool_choice?: unknown;
  stream?: boolean;
};

/** One model step: some text, tool calls, or both. */
export type ModelReply = { text?: string; calls?: { name: string; args: Record<string, unknown> }[] };

type Run = (model: string, input: unknown, options?: unknown) => Promise<unknown>;

/** The subject and data the judge reads, as judgePrompt sends them. */
export type JudgeQuestion = {
  subject: { kind: SubjectKind; name: string };
  values: readonly string[] | string;
  record: string[];
  guideReplyBefore: string | null;
  writer: string;
  message: string;
};

/** The judge's answer to one question, or an Error to fail that call. */
export type JudgeAnswer = (Pick<JudgeOutput, "statements" | "confidence"> & { reason?: string }) | Error;

/** Unless a test says otherwise, the judge finds nothing about the subject, so the Guide asks. */
const JUDGE_SAYS_NOTHING: JudgeAnswer = { statements: [], confidence: 100 };

/** An answer with one statement about this incident. */
export function said(
  value: string,
  options: Partial<Pick<JudgeStatement, "form" | "limit" | "negated" | "role">> & { confidence?: number } = {},
): JudgeOutput {
  const { form = "says", limit = "none", negated = false, role, confidence = 95 } = options;
  return {
    reason: "fake",
    statements: [{ about: "this incident", value, form, limit, negated, ...(role ? { role } : {}) }],
    confidence,
  };
}

/** What the Workflows' model calls answer unless a test says otherwise. */
export const WORKFLOW_REPLIES = {
  title: "Checkout API returning errors",
  analysis: [
    "## Summary",
    "Checkout failed for most customers until the bad deploy was rolled back.",
    "## Impact",
    "Customers couldn't complete purchases.",
    "## Root cause and contributing factors",
    "A deploy broke checkout.",
    "## What went well",
    "- The rollback was quick.",
    "## What could be better",
    "- Detection was slow.",
  ].join("\n"),
  actions: "- Add an alert on checkout error rate\n- Add a canary stage to deploys",
  /** One line per new change worth a look: simulated GitHub's PR #48, then commit 3f9a2c1. */
  reasons: [
    "1: Lowers the payment provider timeout below its usual latency, so checkout calls could now fail with 5xx errors.",
    "2: Only touches the health endpoint; nothing links it to checkout beyond timing.",
  ].join("\n"),
};

/**
 * Replaces Workers AI until vi.restoreAllMocks(). Chat turns take their replies from `turns` in
 * order, one per model step (a tool call and the reply after it are two steps), and an Error
 * there fails that call; once they run out, the model says "Noted.". On a step that can't make
 * calls (no tools, or tool_choice "none") a turn's calls come back written out as text, as Workers
 * AI returns them. The Workflows' prompts (title, analysis, action items) and
 * the reasons for recent changes get `workflow`'s answers, or an error where one is an Error;
 * they never use up the chat turns. Embeddings are word-count vectors, so texts that share words
 * come out similar. The judge (#57) answers with `judge`, by default "says nothing" (the Guide asks);
 * its questions are kept in `judged` and never use up the chat turns.
 */
export function fakeWorkersAI(
  turns: (ModelReply | Error)[] = [],
  workflow: Partial<Record<keyof typeof WORKFLOW_REPLIES, string | Error>> = {},
  judge: (question: JudgeQuestion) => JudgeAnswer = () => JUDGE_SAYS_NOTHING,
) {
  const queue = [...turns];
  const chats: ChatRequest[] = [];
  const judged: JudgeQuestion[] = [];
  const answers = { ...WORKFLOW_REPLIES, ...workflow };
  const run = vi.spyOn(env.AI as unknown as { run: Run }, "run").mockImplementation(async (model, input) => {
    if (model === EMBEDDING_MODEL) {
      const texts = (input as { text: string[] }).text;
      return { shape: [texts.length, DIMENSIONS], data: texts.map(wordVector) };
    }
    if (model === JUDGE_MODEL) {
      const question = JSON.parse(userPrompt(input as ChatRequest)) as JudgeQuestion;
      judged.push(question);
      const answer = judge(question);
      if (answer instanceof Error) throw answer;
      return Response.json(completion({ text: JSON.stringify({ ...answer, reason: answer.reason ?? "fake" }) }));
    }
    if (model !== CHAT_MODEL) throw new Error(`The fake doesn't know the model ${model}.`);
    const request = input as ChatRequest;
    const system = systemPrompt(request);
    const prompt = system.startsWith("You name production incidents")
      ? answers.title
      : system.startsWith("You write blameless incident postmortems")
        ? answers.analysis
        : system.startsWith("You turn a postmortem into follow-up work")
          ? answers.actions
          : system.startsWith("You explain recent code changes")
            ? answers.reasons
            : null;
    if (prompt instanceof Error) throw prompt;
    if (prompt !== null) return Response.json(completion({ text: prompt }));
    chats.push(request);
    const next = queue.shift() ?? { text: "Noted." };
    if (next instanceof Error) throw next;
    return Response.json(completion(callsAllowed(request) ? next : writtenOut(next)));
  });
  return {
    run,
    /** Every chat-turn request the model received, in order. */
    chats,
    /** Every question the judge was asked, in order. */
    judged,
    /** Replies not used yet. */
    unused: () => queue.length,
  };
}

/** The system prompt of a chat request. */
export function systemPrompt(request: ChatRequest): string {
  const system = request.messages.find((message) => message.role === "system")?.content;
  return typeof system === "string" ? system : JSON.stringify(system ?? "");
}

/** The user prompt of a request, as text. */
function userPrompt(request: ChatRequest): string {
  const content = request.messages.find((message) => message.role === "user")?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part: { text?: string }) => part.text ?? "").join("");
  return "";
}

/** Whether Workers AI would return the model's calls as calls: it offers tools and doesn't forbid them. */
function callsAllowed(request: ChatRequest): boolean {
  return (request.tools ?? []).length > 0 && request.tool_choice !== "none";
}

/**
 * A step's calls as Llama 3.3 writes them in its reply (#75). With no tools, or tool_choice "none",
 * Workers AI returns no tool calls, so a call the model makes anyway comes back as text.
 */
function writtenOut(reply: ModelReply): ModelReply {
  if (!reply.calls?.length) return reply;
  return { text: reply.calls.map((call) => JSON.stringify({ name: call.name, parameters: call.args })).join("; ") };
}

let callCount = 0;

function completion(reply: ModelReply) {
  const toolCalls = (reply.calls ?? []).map((call) => ({
    id: `call_${(callCount += 1)}`,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.args) },
  }));
  return {
    id: "chatcmpl-fake",
    object: "chat.completion",
    created: 1_780_000_000,
    model: CHAT_MODEL,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: reply.text ?? "", ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
        finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
  };
}

const DIMENSIONS = 64;

/** Each word adds one to a dimension picked by its hash. */
function wordVector(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let hash = 0;
    for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    vector[hash % DIMENSIONS]! += 1;
  }
  return vector;
}
