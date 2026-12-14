import type { TextStreamPart, ToolSet } from "ai";
import type { Incident } from "../../shared/incident";

/**
 * After a chat turn resolves the incident, the Guide's reply says so (#78). On the live app,
 * Llama 3.3 answered a resolve with a bare "Noted.", which didn't say the incident was over or
 * that the postmortem was coming. The words come from the record, not the model.
 */

/** Where the postmortem is, as the reply says it; nothing before one has started. */
const POSTMORTEM: Record<Incident["postmortem"]["status"], string | undefined> = {
  none: undefined,
  running: "The postmortem draft is being written and will appear under Postmortem in the record.",
  done: "The postmortem draft is ready, under Postmortem in the record.",
  failed: "The postmortem couldn't be started.",
};

export type ResolvedSaying = { resolved: string; postmortem?: string };

/** What code says once a chat turn has resolved the incident, read from the record. */
export function resolvedReply(incident: Incident): ResolvedSaying {
  const key = incident.number > 0 ? `INC-${incident.number}` : "The incident";
  const postmortem = POSTMORTEM[incident.postmortem.status];
  return { resolved: `${key} is resolved.`, ...(postmortem ? { postmortem } : {}) };
}

/** Both sentences, as one. */
const whole = (said: ResolvedSaying) => [said.resolved, said.postmortem].filter(Boolean).join(" ");

/** The prompt's ready-made reply, and the #75 middleware's (REPEATED_CALL_REPLY). */
const BARE_NOTED = /^[*_]*noted[.!]?[*_]*$/i;
/**
 * Words about what the code's sentence says: resolving or a resolution, closing or a closure, or
 * the postmortem. A bare "close" is left out, since "keep a close eye" is advice worth keeping.
 */
const SAYS_WHAT_CODE_SAYS = /\bresol(v|ution)|\bclos(ed|es|ing|ure)\b|\bpost[- ]?mortem/i;

/**
 * Whether a text block the model wrote after the resolve stays, whole and as written. A bare
 * "Noted." goes, and so does a block that mentions resolving, closing or the postmortem, since
 * the code's sentence says those; the whole block goes, its other words too.
 */
export function keepsBlock(text: string): boolean {
  const words = text.trim();
  return !BARE_NOTED.test(words) && !SAYS_WHAT_CODE_SAYS.test(words);
}

/**
 * On a web chat turn that resolved the incident, makes the Guide's reply say so, whoever wrote
 * the text (the model, or the #75 middleware's "Noted."). Every other turn passes through
 * untouched. After the resolve, each text block is held until its text-end, then kept with its
 * parts as they came or dropped whole (keepsBlock); tool parts that come before its text-end pass
 * straight by. The sentence is a text block of its own, said once: right before the first block
 * settled after the resolve (taking that block's id when it is dropped), or else just before finish.
 *
 * The trigger is this turn's own successful `resolve_incident` on an incident that was open when
 * the turn began. A turn that only finds the incident resolved (from Slack, Jira or a confirmed
 * hold) doesn't count; if the model then calls `resolve_incident` anyway, the tool reports it was
 * already resolved, and the sentence is still true.
 * It reads `result.stream` before the UI stream, so the browser and the saved reply say the same.
 */
export function sayWhenResolved<TOOLS extends ToolSet>(
  stream: ReadableStream<TextStreamPart<TOOLS>>,
  options: { wasOpen: boolean; record: () => Incident },
): ReadableStream<TextStreamPart<TOOLS>> {
  type Part = TextStreamPart<TOOLS>;
  type Out = TransformStreamDefaultController<Part>;
  let resolvedHere = false;
  let told = false;
  let held: { id: string; parts: Part[]; text: string } | undefined;

  /** Gives the held block back as it came. */
  const release = (out: Out) => {
    for (const part of held?.parts ?? []) out.enqueue(part);
    held = undefined;
  };

  /** Says the sentence, as a text block of its own. */
  const tell = (out: Out, record: Incident, id = `resolved-${crypto.randomUUID()}`) => {
    told = true;
    out.enqueue({ type: "text-start", id });
    out.enqueue({ type: "text-delta", id, text: whole(resolvedReply(record)) });
    out.enqueue({ type: "text-end", id });
  };

  /** Settles a held block at its text-end: the sentence first if not said yet, then the block or nothing. */
  const decide = (out: Out) => {
    if (!held) return;
    const record = options.record();
    if (record.status !== "resolved") return release(out);
    const keep = keepsBlock(held.text);
    if (!told) tell(out, record, keep ? undefined : held.id);
    if (keep) release(out);
    else held = undefined;
  };

  return stream.pipeThrough(
    new TransformStream<Part, Part>({
      transform(part, out) {
        if (held && (part.type === "text-delta" || part.type === "text-end") && part.id === held.id) {
          held.parts.push(part);
          if (part.type === "text-delta") held.text += part.text;
          else decide(out);
          return;
        }
        // Tool parts go by a held block: the Workers AI provider closes a response's tool calls
        // before its text, so text after a tool call has tool-input-end and tool-call before its
        // text-end. Any other part (finish-step, finish, abort, error, reasoning, another text
        // block) ends a held block early: it is given back unchanged, never half-settled.
        if (!part.type.startsWith("tool-")) release(out);
        if (
          part.type === "tool-result" &&
          String(part.toolName) === "resolve_incident" &&
          options.wasOpen &&
          (part.output as { ok?: unknown } | undefined)?.ok === true
        ) {
          resolvedHere = true;
        }
        if (part.type === "text-start" && resolvedHere) {
          held = { id: part.id, parts: [part], text: "" };
          return;
        }
        if (part.type === "finish" && resolvedHere && !told) {
          const record = options.record();
          if (record.status === "resolved") tell(out, record);
        }
        out.enqueue(part);
      },
      flush(out) {
        release(out);
      },
    }),
  );
}
