import { tool } from "ai";
import { z } from "zod";
import {
  normalizeService,
  ROLES,
  SEVERITIES,
  SEVERITY_RUBRIC_LINE,
  SUSPECT_STATUSES,
  type Incident,
  type Role,
  type Severity,
  type Source,
  type SuspectedChange,
  type SuspectStatus,
  type TimelineEntry,
  type TimelineKind,
} from "../../shared/incident";
import {
  addPending,
  livePending,
  pendingBasis,
  pendingKey,
  pendingSummary,
  type PendingChange,
  type PendingProposal,
} from "../../shared/pending";
import { proposeRole } from "../../shared/roles";
import { decideSuspect, findSuspect, STATUS_DECISION } from "../../shared/suspects";
import type { JudgedTool, JudgeOutcome } from "./judge";
import type { SeverityStated, StatedStatus } from "./stated";
import { fillText, TOOL_TEXT } from "./tool-text";

/**
 * The record tools the model may call. Each one is validated in code before it touches the
 * record (see "How the LLM updates the record" in docs/DESIGN.md), and a rejected call returns
 * the reason so the model can correct itself.
 */

/** What the tools need from the agent. */
export interface RecordAccess {
  read(): Incident;
  /** Applies the change and whatever it triggers, with its effective ISO time when known. */
  write(next: Incident, at?: string): Promise<void>;
  /**
   * Asks for a look at recent changes (#17). Never scans inside the turn: it answers from a scan
   * of the same inputs made in the last two minutes, or books one and says so at once.
   */
  requestChangeScan(): ToolResult;
  /**
   * Asks what the Cloudflare metrics say (#19). Never reads Cloudflare inside the turn: it answers
   * from a check made in the last two minutes, or books one now and answers with the last numbers
   * and "checking now".
   */
  requestMetricsCheck(): ToolResult;
}

/**
 * Where the instruction came from, for the timeline, and whether the person's latest message
 * asked to resolve (see userAskedToResolve): resolving starts the postmortem, so the model may
 * only do it when asked.
 */
export type ToolContext = {
  source: Source;
  author?: string;
  now?: () => Date;
  /** Whether the record changed the field or a channel reported it after this time (ms). */
  fieldChangedAfter?: (field: "status" | "severity", at: number) => boolean;
  mayResolve: boolean;
  /** What the person's latest message says about severity (see severitiesStated). */
  severitiesStated: SeverityStated;
  /** Every level that message names, kept or set aside (see severitiesNamed). */
  severitiesNamed: readonly Severity[];
  /** Whether the person's latest message gives this role to this person (see roleStated). */
  mayAssignRole: (role: Role, person: string) => boolean;
  /** What the person's latest message says about a change worth a look (see suspectDecisionStated). */
  suspectDecision: (change: SuspectedChange) => SuspectStatus | null;
  /** Whether a newer suspect decision takes precedence over this message. */
  decidedSince?: (change: SuspectedChange) => boolean;
  /** Statuses the person's latest message moves the incident to (see statusesStated); empty means none. */
  statusesStated: StatedStatus[];
  /** Whether the person's latest message names follow-up work (see actionItemStated). */
  mayAddActionItem: boolean;
  /** Whether the person's latest message is about customer impact (see impactStated). */
  impactStated: boolean;
  /** Whether the person's latest message gives this time: a clock time, or minutes or hours ago (see clockTimeStated). */
  timeStated: (iso: string) => boolean;
  /**
   * The judge (#57), asked only when the wording rules above don't find a change in the message:
   * "apply" makes it, "confirm" holds it for a person to confirm (pendingChanges), "ask" refuses
   * it as the rules would. Unset (commands, confirmations), the rules decide alone.
   */
  judge?: (ask: JudgeAsk) => Promise<JudgeOutcome>;
  /** The Slack thread the message is in: a change held for confirmation can be confirmed there. */
  threadTs?: string;
};

/** A change the judge is asked about: the tool, and the change in words. */
export type JudgeAsk = { tool: JudgedTool; change: string };

/**
 * statusAdvice goes to the model only: the feed and Slack show the message. `awaiting` marks a
 * change held for a person to confirm (#57): it isn't made yet, and the web app shows its
 * Confirm button from the record's pendingChanges.
 */
export type ToolResult =
  | { ok: true; message: string; statusAdvice?: string }
  | { ok: false; error: string; awaiting?: { id: string; summary: string } };

const MAX_TEXT = 500;
const MAX_NAME = 80;
const FUTURE_SLACK_MS = 5 * 60_000;
/** How far before now a resolve may be dated without the person giving that time. */
const RESOLVE_PAST_SLACK_MS = 5 * 60_000;
const MAX_AGE_MS = 30 * 24 * 60 * 60_000;

const timeInput = z
  .string()
  .nullish()
  .describe(
    "When it happened, as ISO 8601 with the user's UTC offset, e.g. 2026-12-01T14:05:00-08:00. Leave out for now.",
  );

export function recordTools(record: RecordAccess, context: ToolContext) {
  const now = () => (context.now ? context.now() : new Date());
  /** Whether this turn has called query_metrics. */
  let metricsRead = false;

  // Read, change and write happen with no await in between, so concurrent updates never interleave.
  const update = (change: (current: Incident) => Incident, at?: string): Promise<void> =>
    record.write(change(record.read()), at);

  const timelineEntry = (kind: TimelineKind, text: string, at: string): TimelineEntry => ({
    at,
    kind,
    text,
    source: context.source,
    ...(context.author ? { author: context.author } : {}),
  });

  const appendTimeline = (incident: Incident, entry: TimelineEntry): Incident => ({
    ...incident,
    timeline: [...incident.timeline, entry].sort((a, b) => a.at.localeCompare(b.at)),
  });

  /**
   * The wording rules didn't find the change: the judge decides (#57). Asking it awaits, so after
   * an "apply" or a "confirm" each tool reads the record again and redoes its checks.
   */
  const judged = (tool: JudgedTool, change: string): Promise<JudgeOutcome> =>
    context.judge ? context.judge({ tool, change }) : Promise.resolve("ask");

  /** Holds a change for a person to confirm (judge 50 to 90). Nothing else on the record changes. */
  const hold = async (proposal: PendingProposal, error: string): Promise<ToolResult> => {
    const current = record.read();
    const summary = pendingSummary(proposal);
    const entry = {
      ...proposal,
      id: crypto.randomUUID().slice(0, 8),
      summary,
      at: now().toISOString(),
      source: context.source,
      ...(context.author ? { author: context.author } : {}),
      ...(context.threadTs ? { threadTs: context.threadTs } : {}),
      basis: pendingBasis(current, proposal),
    } as PendingChange;
    const next = addPending(current, entry);
    if (next === current) {
      const key = pendingKey(proposal, current);
      const newer = livePending(current).find((waiting) => pendingKey(waiting, current) === key);
      if (newer) {
        return {
          ok: false,
          error: `Not recorded: a newer message proposed to ${newer.summary.charAt(0).toLowerCase()}${newer.summary.slice(1)}, and that waits for a person to confirm it. Don't change this.`,
        };
      }
    }
    // A resolved incident or an action item already on the record can't keep the hold.
    if (!livePending(next).includes(entry)) return { ok: false, error };
    await record.write(next);
    const where = context.threadTs ? "by replying `@Incident Guide confirm` in the Slack thread, or with" : "with";
    return {
      ok: false,
      error: `Not recorded yet: it isn't clear the message says to ${summary.charAt(0).toLowerCase()}${summary.slice(1)}, so it waits for a person to confirm it ${where} the Confirm button in the web app. Say in one short sentence that it needs their confirmation. Don't call this again for it.`,
      awaiting: { id: entry.id, summary },
    };
  };

  const fieldRefusal = (field: "status" | "severity", at: string, stated = false): ToolResult | null => {
    if (!context.fieldChangedAfter?.(field, Date.parse(at))) return null;
    const when = stated ? "the time they gave" : "their message";
    return { ok: false, error: `The ${field} changed or was reported again after ${when}. Ask whether they still want this change now.` };
  };

  const holdField = (
    proposal: Extract<PendingProposal, { tool: "set_severity" | "set_status" | "resolve_incident" }>,
    error: string,
  ): ToolResult | Promise<ToolResult> => {
    const field = proposal.tool === "set_severity" ? "severity" : "status";
    const statedAt = proposal.tool === "set_severity" ? null : proposal.input.at;
    return fieldRefusal(field, statedAt ?? now().toISOString(), statedAt !== null) ?? hold(proposal, error);
  };

  return {
    add_timeline_event: tool({
      description:
        "Add an event to the incident timeline: what was detected, found, done, or communicated, and when. A detection is the problem starting: its `at` is required and is when the problem started, as the user said it (\"since 7:40 PM\", \"for the last 15 minutes\"), or now if they didn't say.",
      inputSchema: z.object({
        text: z.string().describe("One short sentence."),
        kind: z.enum(["detection", "finding", "action", "comms"]),
        at: timeInput,
      }),
      execute: async ({ text, kind, at }): Promise<ToolResult> => {
        const clean = cleanText(text, MAX_TEXT, "text");
        if (!clean.ok) return clean;
        // Testing showed the model writing "since 7:40 PM" into the text and leaving `at` out,
        // which made the incident start when it was reported. The start drives every response time.
        if (kind === "detection" && !at?.trim()) {
          return {
            ok: false,
            error:
              "A detection needs `at`: when the problem started, as the user said it (\"since 7:40 PM\" is 7:40 PM today, \"for the last 15 minutes\" is 15 minutes before now), or the current time if they didn't say. Call again with `at`.",
          };
        }
        const time = parseTime(at, now());
        if (!time.ok) return time;
        // The model sometimes records the same event twice in one turn; keep the first.
        const duplicate = record.read().timeline.some(
          (entry) =>
            entry.kind === kind &&
            sameText(entry.text, clean.value) &&
            Math.abs(Date.parse(entry.at) - Date.parse(time.value)) <= 2 * 60_000,
        );
        if (duplicate) return { ok: true, message: "That event is already on the timeline." };
        await update((incident) => {
          const next = appendTimeline(incident, timelineEntry(kind, clean.value, time.value));
          if (kind !== "detection") return next;
          // The incident started no later than its earliest detection. When it was detected
          // (reported) is when the incident was opened, so it is set there, not here.
          return {
            ...next,
            startedAt: earliest(incident.startedAt, time.value),
            detectedAt: incident.detectedAt ?? now().toISOString(),
          };
        });
        return { ok: true, message: `Added ${kind === "action" ? "an" : "a"} ${kind} event at ${time.value}.` };
      },
    }),

    set_severity: tool({
      description:
        `Set the incident severity to the level a person gave or agreed to. ${SEVERITY_RUBRIC_LINE}.`,
      inputSchema: z.object({ severity: z.enum(SEVERITIES) }),
      execute: async ({ severity }): Promise<ToolResult> => {
        const strings = TOOL_TEXT.set_severity;
        const already = (incident: Incident): ToolResult | null =>
          incident.severity === severity ? { ok: true, message: fillText(strings.already, { severity }) } : null;
        const early = already(record.read());
        if (early) return early;
        // Severity sets the update cadence (and, with Slack and Jira, who gets paged), so it is
        // only ever what a person said: never the model's guess (#31). The rules, then the judge (#57).
        // An unclear message, and beside a stated level another level it names (a change's old
        // level), are refused without the judge, so a change records the level it moves to
        // whatever the judge would say (#13). A level the message never names, and any level when
        // it states none, still goes to the judge.
        const stated = context.severitiesStated;
        if (stated.kind === "unclear") {
          const error = stated.levels.length >= 2
            ? fillText(strings.twoLevels, { levels: levelList(stated.levels) })
            : fillText(strings.offScale, {});
          return { ok: false, error };
        }
        if (stated.kind === "none" || stated.level !== severity) {
          const error = stated.kind === "level"
            ? fillText(strings.otherLevel, { stated: stated.level, severity })
            : fillText(strings.noneGiven, {});
          if (stated.kind === "level" && context.severitiesNamed.includes(severity)) return { ok: false, error };
          const proposal: PendingProposal = { tool: "set_severity", input: { severity } };
          const basis = pendingBasis(record.read(), proposal);
          const outcome = await judged("set_severity", pendingSummary(proposal));
          if (outcome === "ask") return { ok: false, error };
          const current = record.read();
          const late = already(current) ?? changedWhileJudging(current, proposal, basis);
          if (late) return late;
          if (outcome === "confirm") return holdField(proposal, error);
        }
        const at = now().toISOString();
        const refusal = fieldRefusal("severity", at);
        if (refusal) return refusal;
        const current = record.read();
        const text = current.severity
          ? fillText(strings.changed, { from: current.severity, severity })
          : fillText(strings.set, { severity });
        await update(
          (incident) => appendTimeline({ ...incident, severity }, timelineEntry("status", text, at)),
          at,
        );
        return { ok: true, message: text };
      },
    }),

    set_status: tool({
      description:
        "Move the incident to investigating (cause unknown), identified (cause known, fix in progress) or monitoring (fix applied, watching). Use resolve_incident to resolve it.",
      inputSchema: z.object({
        status: z.enum(["investigating", "identified", "monitoring"]),
        at: timeInput.describe(
          "When it changed, if the user said, e.g. when a rollback took effect. ISO 8601 with the user's UTC offset; leave out for now.",
        ),
      }),
      execute: async ({ status, at: when }): Promise<ToolResult> => {
        const settled = (incident: Incident): ToolResult | null =>
          incident.status === "resolved"
            ? { ok: false, error: "The incident is already resolved; its status can't change." }
            : incident.status === status
              ? { ok: true, message: `Status was already ${status}.` }
              : null;
        const early = settled(record.read());
        if (early) return early;
        const time = parseTime(when, now());
        if (!time.ok) return time;
        const beforeStart = startsAfter(record.read(), time.value);
        if (beforeStart) return beforeStart;
        // Identified says the cause is known, and the first move to monitoring is the mitigation
        // time the postmortem reports, so both are only ever what a person said (#53): the rules,
        // then the judge (#57). Moving back to investigating claims neither.
        if (status !== "investigating" && !context.statusesStated.includes(status)) {
          const proposal: PendingProposal = { tool: "set_status", input: { status, at: when?.trim() ? time.value : null } };
          const basis = pendingBasis(record.read(), proposal);
          const outcome = await judged("set_status", pendingSummary(proposal));
          const error = STATUS_NOT_STATED[status];
          if (outcome === "ask") return { ok: false, error };
          const current = record.read();
          const late = settled(current) ?? changedWhileJudging(current, proposal, basis);
          if (late) return late;
          if (outcome === "confirm") return holdField(proposal, error);
        }
        const at = time.value;
        const refusal = fieldRefusal("status", at, Boolean(when?.trim()));
        if (refusal) return refusal;
        const current = record.read();
        const text = `Status changed from ${current.status} to ${status}.`;
        await update(
          (incident) => appendTimeline(
            // Monitoring means a fix is in place: the first time is when the incident was mitigated.
            { ...incident, status, ...(status === "monitoring" && !incident.mitigatedAt ? { mitigatedAt: at } : {}) },
            timelineEntry("status", text, at),
          ),
          at,
        );
        return { ok: true, message: text };
      },
    }),

    set_service: tool({
      description: "Record which service is affected, by its short name, e.g. checkout.",
      inputSchema: z.object({ service: z.string() }),
      execute: async ({ service }): Promise<ToolResult> => {
        const name = normalizeService(service);
        if (!name) {
          return { ok: false, error: "service must be a short name of letters, digits and dashes, e.g. checkout." };
        }
        await update((incident) => ({ ...incident, service: name }));
        return { ok: true, message: `Service set to ${name}.` };
      },
    }),

    assign_role: tool({
      description:
        "Record who holds an incident role: commander (runs the incident), comms (status updates to stakeholders) or ops (hands-on fixes). The person named is asked to confirm it, and the record shows them as the holder once they do.",
      inputSchema: z.object({
        role: z.enum(ROLES),
        person: z.string().describe("The person's name or handle."),
      }),
      execute: async ({ role, person }): Promise<ToolResult> => {
        const clean = cleanText(person, MAX_NAME, "person");
        if (!clean.ok) return clean;
        // Only a role somebody gave, never one assumed from who sent the message (#31): the rules,
        // then the judge (#57). Above 50 it is proposed either way, since the person named
        // confirms a proposed role themselves (#37).
        if (!context.mayAssignRole(role, clean.value)) {
          const outcome = await judged("assign_role", `Give the ${ROLE_WORDS[role]} role to ${clean.value}`);
          if (outcome === "ask") {
            return {
              ok: false,
              error: `Nobody said ${clean.value} holds the ${role} role. Don't assume it; ask who is ${role === "commander" ? "running the incident" : `on ${role}`}.`,
            };
          }
        }
        // Proposed, not recorded: the person named confirms or rejects it in the web app (#37).
        const change = proposeRole(record.read(), role, clean.value, context.author, now().toISOString());
        if (!change.ok) return { ok: false, error: change.error };
        if (change.incident !== record.read()) await record.write(change.incident);
        return { ok: true, message: change.message };
      },
    }),

    set_impact: tool({
      description:
        "Record the customer impact people describe, in words: who is affected, what fails, how much. The measured impact from the metrics is kept separately: don't copy it here unless someone asks.",
      inputSchema: z.object({ impact: z.string() }),
      execute: async ({ impact }): Promise<ToolResult> => {
        const clean = cleanText(impact, MAX_TEXT, "impact");
        if (!clean.ok) return clean;
        if (/^(unknown|not known|n\/?a|none|tbd|unclear|not (yet )?(stated|recorded|specified))\.?$/i.test(clean.value)) {
          return { ok: false, error: "Only record an impact the user described; ask them about it instead." };
        }
        // Testing showed Llama 3.3 copying the metrics into the impact after query_metrics, unasked
        // and wrong (#19). Code keeps the measured impact apart, for the postmortem.
        if (metricsRead && !context.impactStated) {
          return {
            ok: false,
            error: "The measured impact is already kept from the metrics. Only record a customer impact someone describes; nobody did here.",
          };
        }
        await update((incident) => ({ ...incident, impact: clean.value }));
        return { ok: true, message: "Impact recorded." };
      },
    }),

    add_action_item: tool({
      description: "Add a follow-up task, with an owner when one was named.",
      inputSchema: z.object({
        text: z.string().describe("The task, as an imperative sentence."),
        owner: z.string().nullish().describe("Who will do it, if named."),
      }),
      execute: async ({ text, owner }): Promise<ToolResult> => {
        const clean = cleanText(text, MAX_TEXT, "text");
        if (!clean.ok) return clean;
        const cleanOwner = owner?.trim() ? cleanText(owner, MAX_NAME, "owner") : null;
        if (cleanOwner && !cleanOwner.ok) return cleanOwner;
        // Only follow-up work a person named, never the model's own idea of what to do next (#53):
        // the rules, then the judge (#57).
        if (!context.mayAddActionItem) {
          const proposal = { tool: "add_action_item" as const, input: { text: clean.value, owner: cleanOwner?.value ?? null } };
          const outcome = await judged("add_action_item", pendingSummary(proposal));
          const error = "Nobody named follow-up work. Don't add an action item yourself: suggest it, and ask whether to add it as an action item.";
          if (outcome === "ask") return { ok: false, error };
          if (outcome === "confirm") return hold(proposal, error);
        }
        const id = crypto.randomUUID().slice(0, 8);
        await update((incident) => ({
          ...incident,
          actionItems: [
            ...incident.actionItems,
            { id, text: clean.value, done: false, ...(cleanOwner ? { owner: cleanOwner.value } : {}) },
          ],
        }));
        return { ok: true, message: `Action item ${id} added.` };
      },
    }),

    find_recent_changes: tool({
      description:
        "Check GitHub and Cloudflare for merged pull requests, commits, releases, Worker deployments and configuration changes to the affected service shortly before the incident started. Use when someone asks what changed.",
      inputSchema: z.object({}),
      // Never scans inside the turn: it answers from a scan just made, or books one (#17).
      execute: async (): Promise<ToolResult> => record.requestChangeScan(),
    }),

    query_metrics: tool({
      description:
        "Read what the Cloudflare metrics say about the affected service's Worker: the error rate, when errors started (the onset), whether they recovered, and the impact, as code measured them. Use when someone asks what the metrics, the error rate or the impact look like.",
      inputSchema: z.object({}),
      // Never reads inside the turn: it answers from a recent check, or books one (#19).
      execute: async (): Promise<ToolResult> => {
        metricsRead = true;
        return record.requestMetricsCheck();
      },
    }),

    mark_suspect: tool({
      description:
        "Record what someone said about a change in changesWorthALook: confirmed (it is a cause), ruled_out (it isn't), or suspected (back on the list). Only when they said so.",
      inputSchema: z.object({
        change: z.string().describe("The change's ref from changesWorthALook, e.g. PR #48"),
        status: z.enum(SUSPECT_STATUSES),
      }),
      execute: async ({ change, status }): Promise<ToolResult> => {
        /** The decision on the record as it is now, or why there is nothing to write. */
        const decide = (
          incident: Incident,
          lookup: string,
        ): { done: ToolResult } | { target: SuspectedChange; next: Incident; message: string; at: string } => {
          const found = findSuspect(incident.suspectedChanges, lookup);
          if (!found.ok) return { done: { ok: false, error: found.error } as ToolResult };
          const at = now().toISOString();
          const result = decideSuspect(incident, found.change.url, STATUS_DECISION[status], context.author, at);
          if (!result.ok) return { done: { ok: false, error: result.error } as ToolResult };
          if (!result.changed) return { done: { ok: true, message: result.message } as ToolResult };
          const current = found.change;
          // A newer decision can arrive while the Guide is reading the message.
          if (context.decidedSince?.(current)) {
            const decision = { confirmed: "confirmed as a cause", ruled_out: "ruled out", suspected: "put back on the list" }[current.status];
            const by = current.status !== "suspected" && current.decidedBy ? ` by ${current.decidedBy}` : "";
            return { done: { ok: false, error: `A newer decision stands: ${current.ref} was ${decision}${by} after this message.` } };
          }
          return { target: found.change, next: result.incident, message: result.message, at };
        };
        let decided = decide(record.read(), change);
        if ("done" in decided) return decided.done;
        const target = decided.target;
        // Only a decision a person stated, never the model's reading of the evidence (#17): the
        // rules, then the judge (#57).
        if (context.suspectDecision(target) !== status) {
          const proposal = { tool: "mark_suspect" as const, input: { change: target.ref, url: target.url, status } };
          // When another listed change shares the ref (PR #48 in two repositories), the judge is told
          // the repository, or it can't tell which one the change means.
          const sharesRef = record
            .read()
            .suspectedChanges.some((other) => !other.outdated && other.ref === target.ref && other.url !== target.url);
          const named = sharesRef ? { ...proposal, input: { ...proposal.input, change: `${target.ref} in ${target.where}` } } : proposal;
          const basis = pendingBasis(record.read(), proposal);
          const outcome = await judged("mark_suspect", pendingSummary(named));
          const error = `Nobody said ${target.ref} ${SUSPECT_STATUS_SAID[status]}. Don't decide it yourself: ask, or point them to the buttons under Changes worth a look.`;
          if (outcome === "ask") return { ok: false, error };
          const current = record.read();
          decided = decide(current, target.url);
          if ("done" in decided) return decided.done;
          const late = changedWhileJudging(current, named, basis);
          if (late) return late;
          // Held with the repository in its summary, so two holds for PR #48 can be told apart.
          if (outcome === "confirm") return hold(named, error);
        }
        await record.write(decided.next, decided.at);
        return { ok: true, message: decided.message };
      },
    }),

    resolve_incident: tool({
      description:
        "Resolve the incident once the user says it is resolved or the fix is confirmed. Only when the user asks or clearly confirms.",
      inputSchema: z.object({ at: timeInput }),
      execute: async ({ at }): Promise<ToolResult> => {
        const already: ToolResult = { ok: true, message: "The incident was already resolved." };
        if (record.read().status === "resolved") return already;
        const time = parseTime(at, now());
        if (!time.ok) return time;
        // Resolved is when a person says so: now, or a time they gave. Testing showed Llama 3.3
        // dating it at the metrics' recovery minute, which put the postmortem's times wrong (#19).
        if (Date.parse(time.value) < now().getTime() - RESOLVE_PAST_SLACK_MS && !context.timeStated(time.value)) {
          return {
            ok: false,
            error: `Nobody gave ${time.value} as the time it was resolved. If they gave a time, ask them for it as a clock time (e.g. 13:52) instead of resolving; if they gave none, leave \`at\` out to resolve it now.`,
          };
        }
        const beforeStart = startsAfter(record.read(), time.value);
        if (beforeStart) return beforeStart;
        // Resolving starts the postmortem, so only when a person asks (userAskedToResolve), then
        // the judge (#57).
        if (!context.mayResolve) {
          const proposal: PendingProposal = { tool: "resolve_incident", input: { at: at?.trim() ? time.value : null } };
          const basis = pendingBasis(record.read(), proposal);
          const outcome = await judged("resolve_incident", pendingSummary(proposal));
          const error = "The user hasn't asked to resolve the incident. Set the status to monitoring if a fix is in, and ask whether to resolve.";
          if (outcome === "ask") return { ok: false, error };
          const current = record.read();
          if (current.status === "resolved") return already;
          const late = changedWhileJudging(current, proposal, basis);
          if (late) return late;
          if (outcome === "confirm") return holdField(proposal, error);
        }
        const refusal = fieldRefusal("status", time.value, Boolean(at?.trim()));
        if (refusal) return refusal;
        await update(
          (incident) => appendTimeline(
            { ...incident, status: "resolved", resolvedAt: time.value },
            timelineEntry("status", "Incident resolved.", time.value),
          ),
          time.value,
        );
        return { ok: true, message: `Resolved at ${time.value}.` };
      },
    }),
  };
}

const STATUS_NOT_STATED: Record<StatedStatus, string> = {
  identified:
    "Nobody said the cause is known. Don't move the status yourself: ask whether to set the status to identified.",
  monitoring:
    "Nobody said a fix, rollback or mitigation is in place. Don't move the status yourself: ask whether it is in place and when it took effect, or whether to set the status to monitoring.",
};

/** "SEV1 or SEV2", "SEV1, SEV2 or SEV3". */
function levelList(levels: readonly Severity[]): string {
  return levels.length < 2 ? levels.join("") : `${levels.slice(0, -1).join(", ")} or ${levels.at(-1)}`;
}

const ROLE_WORDS: Record<Role, string> = { commander: "incident commander", comms: "comms", ops: "ops" };

const SUSPECT_STATUS_SAID: Record<SuspectStatus, string> = {
  confirmed: "is a cause",
  ruled_out: "is ruled out",
  suspected: "should be back on the list",
};

function changedWhileJudging(incident: Incident, proposal: PendingProposal, basis: string | null): ToolResult | null {
  const current = pendingBasis(incident, proposal);
  if (current === null || current === basis) return null;
  const field = proposal.tool === "mark_suspect"
    ? `decision for ${proposal.input.change}`
    : proposal.tool === "set_severity" ? "severity" : "status";
  const value = current === "none" ? "unset" : current.replace("_", " ");
  const summary = pendingSummary(proposal);
  return {
    ok: false,
    error: `The ${field} changed to ${value} while this was being checked. Ask whether they still want to ${summary.charAt(0).toLowerCase()}${summary.slice(1)} before changing it.`,
  };
}

/**
 * A status change dated before the incident started can't be right: usually the start was
 * recorded too late. The rejection tells the model how to fix that, so it can retry.
 */
function startsAfter(incident: Incident, at: string): { ok: false; error: string } | null {
  if (at >= incident.startedAt) return null;
  return {
    ok: false,
    error: `${at} is before the incident started (${incident.startedAt}, as recorded). If the problem started earlier, first add a detection event with the time it started, then call this again. Otherwise check the time.`,
  };
}

/**
 * Whether a person's message asks to resolve the incident: it says resolve or close, or it says
 * yes to a question from the Guide about resolving. Testing showed Llama 3.3 resolving on its own
 * after hearing that a fix worked, despite the prompt, so code decides.
 */
export function userAskedToResolve(message: string, previousGuideReply: string): boolean {
  const text = message.toLowerCase();
  if (/\b(not|isn'?t|aren'?t|un)\s*(yet\s+)?resolv|\bdon'?t\s+(resolve|close)\b|\bnot\s+(yet\s+)?(closed|done)\b/.test(text)) return false;
  if (/\b(resolve|resolved|close (it|this|the incident|out)|mark (it|this) (as )?(resolved|closed)|all clear)\b/.test(text)) return true;
  const askedAboutResolving = /\bresolv|\bclose\b/i.test(previousGuideReply);
  return askedAboutResolving && /^\s*(yes|yep|yeah|yup|y|sure|ok(ay)?|go ahead|do it|please( do)?|confirmed?|correct)\b/.test(text);
}

function sameText(a: string, b: string): boolean {
  const normal = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return normal(a) === normal(b);
}

function earliest(current: string | undefined, candidate: string): string {
  return current && current < candidate ? current : candidate;
}

function cleanText(
  value: string,
  max: number,
  field: string,
): { ok: true; value: string } | { ok: false; error: string } {
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return { ok: false, error: `${field} is empty.` };
  if (text.length > max) return { ok: false, error: `${field} is longer than ${max} characters; shorten it.` };
  return { ok: true, value: text };
}

/** Accepts an ISO 8601 time with an explicit offset; defaults to now. Rejects far-off times. */
export function parseTime(
  value: string | null | undefined,
  now: Date,
): { ok: true; value: string } | { ok: false; error: string } {
  if (!value?.trim()) return { ok: true, value: now.toISOString() };
  const text = value.trim();
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    return { ok: false, error: `"${text}" has no UTC offset; write it like 2026-12-01T14:05:00-08:00.` };
  }
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) return { ok: false, error: `"${text}" is not a valid ISO 8601 time.` };
  if (ms > now.getTime() + FUTURE_SLACK_MS) return { ok: false, error: `"${text}" is in the future.` };
  if (ms < now.getTime() - MAX_AGE_MS) return { ok: false, error: `"${text}" is more than 30 days ago.` };
  // A time within the last minute means "now": keep the seconds, so it sorts after what just happened.
  if (Math.abs(now.getTime() - ms) < 60_000) return { ok: true, value: now.toISOString() };
  return { ok: true, value: new Date(ms).toISOString() };
}
