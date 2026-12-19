import { Agent, getAgentByName, type Connection } from "agents";
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  InvalidToolInputError,
  isStepCount,
  isTextUIPart,
  isToolUIPart,
  NoSuchToolError,
  safeValidateUIMessages,
  streamText,
  toUIMessageStream,
} from "ai";
import {
  MAX_MESSAGE_CHARS,
  POSTMORTEM_STEPS,
  ROLES,
  SOURCES,
  blankIncident,
  openingSteps,
  upgradeIncident,
  pendingSteps,
  type ActionItem,
  type ActivityItem,
  type ChangeScan,
  type ChannelHealth,
  type ChatMessage,
  type ImpactMetrics,
  type Incident,
  type IncidentSnapshot,
  type Job,
  type MetricsCheck,
  type PortalMembership,
  type Role,
  type Signal,
  type SimilarIncident,
  type Source,
  type StepProgress,
  type SuspectedChange,
  type TimelineEntry,
} from "../../shared/incident";
import { heldEffectiveAt, keepNewerHolds, livePending, pendingInThread, pendingSummary, pruneHeldAnnouncements, withoutPending, type PendingChange } from "../../shared/pending";
import { decideRole, displayName } from "../../shared/roles";
import { simulatedSlackTs, slackMicroseconds } from "../../shared/slack-time";
import {
  DECISION_STATUS,
  decidedAfter,
  decideSuspect,
  escapeMarkdown,
  findSuspect,
  mergeSuspects,
  orderForDisplay,
  STATUS_LABELS,
  SUSPECT_DECISIONS,
  suspectUrls,
  type SuspectDecision,
} from "../../shared/suspects";
import { ActivityLog, type NewActivity } from "../activity";
import { changePlan, scanInputs } from "../changes/config";
import { changesNotice } from "../changes/notice";
import { findChanges, scanWhere, type ScanResult } from "../changes/scan";
import { scanAnchor } from "../changes/score";
import { GitHubError } from "../changes/types";
import { readImpact, readSignals } from "../signals/check";
import { CHECK_DEADLINE_MS, cloudflareClient, MAX_CALLS_PER_CHECK } from "../signals/cloudflare-api";
import { metricsInputs, metricsPlan, type MetricsPlan } from "../signals/config";
import { clock, metricsAnswer, signalMarkdown, signalNotice } from "../signals/findings";
import { dashboardLinks } from "../signals/links";
import { ONSET } from "../signals/onset";
import { simulatedCloudflare, simulatedFaultAt } from "../signals/simulated";
import { applySignalsRead, nextWatchDelay, watchCapped } from "../signals/state";
import { CloudflareError, type CloudflareClient, type CloudflareTarget, type RawSignalsRead } from "../signals/types";
import { channelSettings } from "../channels/config";
import { eventsBetween } from "../channels/events";
import { FieldChangeTimes, Outbox, SeenEvents } from "../channels/outbox";
import { channelsFor } from "../channels/registry";
import { slackReply } from "../channels/slack-reply";
import type { ChannelAdapter, InboundEvent } from "../channels/types";
import { EventHub, lastEventId, type ServerEvent } from "../events";
import { mayOpenIncident, tooManyRequests } from "../limits";
import { judgeChange, judgeContext, JUDGE_MODEL, outcomeFor, type JudgeOutcome } from "../llm/judge";
import { chatModel, describeChatError } from "../llm/model";
import { chatInstructions, metricsStatusAdvice, safeTimeZone } from "../llm/prompt";
import { onlyRepeats } from "../llm/repeated-calls";
import { sayWhenResolved } from "../llm/resolved-reply";
import { extractSlack, type SlackMessage, type SlackOperation } from "../llm/slack-extraction";
import {
  actionItemStated,
  clockTimeStated,
  impactStated,
  roleStated,
  severitiesNamed,
  severitiesStated,
  statedButUnrecorded,
  statusesStated,
  suspectDecisionStated,
} from "../llm/stated";
import { parseTime, recordTools, userAskedToResolve, type JudgeAsk, type RecordAccess, type ToolContext, type ToolResult } from "../llm/tools";
import { acknowledgeResponder, addResponderMentions, requestedResponders } from "../responder-requests";

/** One chat request: the new message and a few settings. */
const MAX_CHAT_BODY_BYTES = 64 * 1024;
/** A role confirmation (a role, a decision and a name), or a channel to retry. */
const MAX_SMALL_BODY_BYTES = 1024;
/** A held change's id (#57) is eight characters; anything much longer isn't one. */
const MAX_PENDING_ID = 40;
const NOT_WAITING = "That change isn't waiting for confirmation any more: it was confirmed or dismissed, or the record changed since.";
/** Messages of history sent to the model. */
const MAX_HISTORY = 40;
/** Activity items a new page gets on connect, and the most a reconnect replays. */
const FEED_ON_CONNECT = 200;
const MAX_REPLAY = 500;
/**
 * Model calls per turn. Llama 3.3 usually makes one tool call per step, so a message holding five facts
 * takes five steps before the reply; the last step is always the reply.
 */
const MAX_STEPS = 10;

const OPEN_WORKFLOW = "INCIDENT_OPEN_WORKFLOW";
const POSTMORTEM_WORKFLOW = "POSTMORTEM_WORKFLOW";
const JOBS = { [OPEN_WORKFLOW]: "opening", [POSTMORTEM_WORKFLOW]: "postmortem" } as const;
type JobKey = (typeof JOBS)[keyof typeof JOBS];

const MINUTE = 60;
const SLACK_BATCH_SIZE = 10;
const SLACK_QUIET_MS = 15_000;
const SLACK_RETRY_MS = 30_000;
const SLACK_ATTEMPTS = 3;
const SLACK_TOOL_OPTIONS = { toolCallId: "slack-extraction", messages: [], context: {} };
const DASHBOARD_REQUESTS_PENDING = "dashboard-requests-pending";

/** Recent changes (#17): a change to the service or the start books a scan this many seconds later. */
const CHANGE_SCAN_DELAY_S = 3;
/** How long a booked scan waits for a chat turn or Slack batch to finish, so it sees their changes. */
const CHANGE_SCAN_MAX_WAIT_MS = 60_000;
/** How long the opening Workflow's `changes` step waits for the first turn (it may set the service). */
const OPENING_SCAN_WAIT_MS = 30_000;
const OPENING_SCAN_POLL_MS = 500;
/** A scan this recent, of the same inputs, answers "what changed?" without looking again. */
const CHANGE_SCAN_FRESH_MS = 2 * 60_000;
/** What find_recent_changes reads back from such a scan. */
const MAX_CHANGES_ANSWER = 400;
/** A change's url in POST /suspects. */
const MAX_SUSPECT_URL = 500;

/**
 * Cloudflare metrics (#19). A new service or a start a person moved books a check
 * CHANGE_SCAN_DELAY_S later; the move to monitoring books one this many seconds later, to look
 * for recovery.
 */
const MONITORING_CHECK_DELAY_S = 60;
/** A look for recent changes waits for a metrics check booked to fall due within this many seconds. */
const METRICS_IMMINENT_S = 10;
/**
 * A check booked for new inputs or by the opening, moments after a read of the same record (the
 * same inputs, status and mitigation), reuses that read: one chat turn's writes book one check.
 */
const METRICS_REPEAT_MS = 20_000;
/** query_metrics answers from a check this recent without looking again. */
const METRICS_FRESH_MS = 2 * 60_000;
/** What query_metrics reads back. */
const MAX_METRICS_ANSWER = 700;
const MINUTE_MS = 60_000;

type SlackInboxRow = { seq: number; message: string; received_at: number; attempts: number; retry_at: number };

/**
 * One per incident, and the single source of truth for it: the record, reminders, the Workflows
 * that act on it and (with #14) the outbox that keeps Slack, Jira and the web view in step.
 *
 * Routes, under /agents/incident-agent/:id:
 * - GET  /            the record
 * - GET  /events      live record and activity (Server-Sent Events), replayed from Last-Event-ID
 * - POST /chat        a chat turn: the new message in, a UI message stream (SSE) out
 * - POST /postmortem  start the postmortem again after a failure
 * - POST /roles       the person a role names confirms or rejects it (#37)
 * - POST /suspects    a person confirms a change worth a look as a cause, rules it out, or puts it back (#17)
 * - POST /pending     a person confirms or dismisses a change held for confirmation (#57)
 * - POST /channels    Retry on a channel that is out of sync (#14)
 * - POST /opening     start the opening Workflow again after a failure
 * - POST /join        add the requesting participant to connected incident channels
 * - POST /respond     acknowledge a request to join the incident
 * - GET  /jobs        how the Workflows engine sees this incident's runs
 */
export class IncidentAgent extends Agent<Env, Incident> {
  initialState: Incident = blankIncident("");

  private readonly events = new EventHub();
  /**
   * One chat turn at a time per incident. This bounds model use exactly: the per-client rate
   * limit is approximate and lets a quick burst through.
   */
  private replying = false;
  private processingSlack = false;
  /** Held changes being confirmed or dismissed now (#57), so a double click applies one once. */
  private readonly settling = new Set<string>();
  private syncingDashboard = false;
  private readonly activity = new ActivityLog((strings, ...values) => this.sql(strings, ...values));
  /** Record changes waiting to reach Slack, Jira and the other channels (#14). */
  private readonly outbox = new Outbox((strings, ...values) => this.sql(strings, ...values));
  /** Inbound event ids already handled. */
  private readonly seen = new SeenEvents((strings, ...values) => this.sql(strings, ...values));
  private readonly fieldTimes = new FieldChangeTimes((strings, ...values) => this.sql(strings, ...values));
  /** Channels with a delivery run going, so each channel's events go out one at a time. */
  private readonly delivering = new Set<string>();
  /** The channel health the browsers were last sent. */
  private healthShown = "";
  /** The look for recent changes that is running, if any: one at a time per incident (#17). */
  private changeScanRun: Promise<ChangeScan> | null = null;
  /** The service or the start changed while a scan ran, so it looks once more. */
  private scanAgain = false;
  /** The Cloudflare metrics check that is running, if any: one at a time per incident (#19). */
  private metricsRun: Promise<MetricsCheck | undefined> | null = null;
  /** What the running check looks at (metricsKey), so a call for other inputs makes it look once more. */
  private metricsRunKey: string | null = null;
  /** The inputs changed while a check ran, so it looks once more. */
  private metricsAgain = false;
  /** The running check will say how it went (someone asked), so a second request joining it doesn't say it again. */
  private metricsRunAsked = false;
  /** Seconds Cloudflare asked to wait (a 429's retry-after) before the next poll. */
  private metricsBackoffS = 0;
  /** The last read applied (metricsRepeatKey, and when it started), for the repeat guard. In memory: a restart reads again. */
  private metricsLastRead: { key: string; at: number } | null = null;
  /** The scan and metrics bookings, one at a time (oneBookingAtATime). */
  private bookings: Promise<void> = Promise.resolve();

  private readonly record: RecordAccess = {
    read: () => this.state,
    write: (next) => this.commit(next),
    requestChangeScan: () => this.requestChangeScan(),
    requestMetricsCheck: () => this.requestMetricsCheck(),
  };

  private recordAt(fallback: string): RecordAccess {
    return {
      ...this.record,
      write: (next, at) => this.record.write(keepNewerHolds(this.state, next, at ?? fallback), at),
    };
  }

  async onStart() {
    // Records saved before a field was added (or removed) are brought up to the current shape.
    const stored = this.state as Incident & { reminder?: unknown };
    if (stored.id !== this.name || !stored.alerts || !stored.proposedRoles || !stored.declinedRoles || !stored.pendingChanges || !stored.heldAnnouncements || "reminder" in stored) {
      // Not news for the channels, so it doesn't go through the outbox.
      super.setState(upgradeIncident({ ...stored, id: this.name }));
    }
    this.sql`CREATE TABLE IF NOT EXISTS slack_inbox (
      seq INTEGER PRIMARY KEY, message_id TEXT NOT NULL UNIQUE, message TEXT NOT NULL, received_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS portal_memberships (delivery_key TEXT PRIMARY KEY, status TEXT NOT NULL)`;
    // A look for recent changes that a restart cut off: say so, and look again.
    const scan = this.state.changeScan;
    if (scan?.status === "running" && !this.changeScanRun) {
      const at = new Date().toISOString();
      super.setState({ ...this.state, changeScan: { ...scan, status: "failed", at, detail: "The check was interrupted by a restart" } });
      if (this.state.status !== "resolved") {
        await this.wantChangeScan().catch((error) => console.warn("booking a change scan failed", error));
      }
    }
    // The same for a metrics check (#19). It counts as a check, and at the watch's cap it isn't
    // booked again, so restarts can't poll past the cap.
    const metrics = this.state.metrics;
    if (metrics?.status === "running" && !this.metricsRun) {
      const at = new Date().toISOString();
      const checks = metrics.checks + 1;
      const capped = watchCapped({ ...metrics, checks });
      const detail = `The check was interrupted by a restart${capped ? ". Stopped watching; ask the Guide to check again" : ""}`;
      const failed: MetricsCheck = { ...metrics, status: "failed", at, detail, checks };
      super.setState({ ...this.state, metrics: failed });
      if (this.state.status !== "resolved" && !capped) {
        await this.wantMetricsCheck("restart").catch((error) => console.warn("booking a metrics check failed", error));
      }
    }
    await this.scheduleSlackBatch();
    // After a restart or redeploy, catch up on any run whose callback this agent missed.
    await this.reconcileJobs().catch((error) => console.warn("reconciling jobs failed", error));
    // And send the channels anything still waiting from before.
    void this.keepAliveWhile(() => this.deliverOutbox());
    this.startDashboardSync();
  }

  /** Only the agent's own code changes the record: never a client (see the WebSocket note in index.ts). */
  validateStateChange(_next: Incident, source: Connection | "server"): void {
    if (source !== "server") throw new Error("The incident record can't be changed by a client.");
  }

  onStateChanged(state: Incident | undefined) {
    if (state) this.events.send({ event: "record", data: this.snapshot(state) });
  }

  /**
   * Every record change comes through here. What changed becomes channel events (eventsBetween),
   * written to the outbox in the same transaction as the record, so a change and its deliveries
   * are saved together or not at all (#14). `origin` is the channel a change came from: it isn't
   * told about its own change again.
   *
   * A new service or start time books a look for recent changes (#17), and so does a new metric
   * onset (#19), whichever path wrote it. A new service, a start a person moved (not the one the
   * onset moved) and the move to monitoring book a metrics check; the move to monitoring also
   * restarts a watch that stopped at its cap. It is checked here rather than in commit() because
   * Workflow callbacks and the metrics check write the record directly.
   */
  override setState(next: Incident, origin?: string): void {
    const previous = this.state;
    // The move to monitoring restarts a watch that reached its cap, for one more run of checks,
    // so it can see the recovery hold (#19).
    if (previous.id && previous.status !== "monitoring" && next.status === "monitoring" && next.metrics && watchCapped(next.metrics)) {
      next = { ...next, metrics: { ...next.metrics, capFrom: next.metrics.checks } };
    }
    const pending = next.number > 0 ? JSON.stringify(requestedResponders(next)) : "[]";
    const prior = previous.number > 0 ? JSON.stringify(requestedResponders(previous)) : "[]";
    const dashboardChanged = Boolean(next.workspace) && pending !== prior;
    const events = previous.id ? eventsBetween(previous, next) : [];
    const deliveries =
      events.length === 0
        ? []
        : this.channels(next)
            .filter((channel) => channel.id !== origin)
            .flatMap((channel) =>
              events.filter((event) => channel.subscribes.includes(event.type)).map((event) => ({ channel: channel.id, event })),
            );
    if (deliveries.length === 0 && !dashboardChanged) {
      super.setState(next);
    } else {
      this.ctx.storage.transactionSync(() => {
        super.setState(next);
        const now = Date.now();
        for (const { channel, event } of deliveries) this.outbox.add(channel, event, now);
        if (dashboardChanged) this.ctx.storage.kv.put(DASHBOARD_REQUESTS_PENDING, pending);
      });
      if (deliveries.length > 0) void this.keepAliveWhile(() => this.deliverOutbox());
      if (dashboardChanged) this.startDashboardSync();
    }
    if (!previous.id || next.opening.status === "none" || next.status === "resolved") return;
    // A scan's own writes never change the service, the start or the onset, so this can't loop.
    const serviceChanged = previous.service !== next.service;
    const startChanged = previous.startedAt !== next.startedAt;
    if (serviceChanged || startChanged || previous.metrics?.onset !== next.metrics?.onset) {
      void this.wantChangeScan().catch((error) => console.warn("booking a change scan failed", error));
    }
    // A check moves the start to its onset, which books nothing, or back to the reported start
    // when it drops another Worker's onset. That books at most one check, which the skip
    // (metricsMayChange) or the repeat guard settles, so a check's own writes can't loop.
    if (serviceChanged || (startChanged && next.startedAt !== next.metrics?.onset)) {
      void this.wantMetricsCheck("changed").catch((error) => console.warn("booking a metrics check failed", error));
    } else if (previous.status !== "monitoring" && next.status === "monitoring") {
      void this.wantMetricsCheck("watch", MONITORING_CHECK_DELAY_S).catch((error) => console.warn("booking a metrics check failed", error));
    }
  }

  async onRequest(request: Request): Promise<Response> {
    const path = subPath(request);
    if (path === "") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return Response.json(this.snapshot(this.state));
    }
    if (path === "events") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      // The record first, then the activity the browser hasn't seen: everything after its last
      // event id on a reconnect, or the latest items for a page that is just opening.
      const after = lastEventId(request);
      const missed = after === null ? this.activity.latest(FEED_ON_CONNECT) : this.activity.after(after, MAX_REPLAY);
      return this.events.connect([{ event: "record", data: this.snapshot(this.state) }, ...missed.map(activityEvent)]);
    }
    if (path === "jobs") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return Response.json(await this.reconcileJobs());
    }
    if (path === "chat") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.chat(request);
    }
    if (path === "roles") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.settleRole(request);
    }
    if (path === "suspects") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.settleSuspect(request);
    }
    if (path === "pending") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.settlePending(request);
    }
    if (path === "channels") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.retryChannel(request);
    }
    if (path === "opening") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.retryOpening(request);
    }
    if (path === "join") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.joinPortal(request);
    }
    if (path === "respond") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.respond(request);
    }
    if (path === "postmortem") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      if (this.state.status !== "resolved") return plainText("Resolve the incident first.", 409);
      if (this.state.postmortem.status === "running") return plainText("The postmortem is already running.", 409);
      await this.startJob(POSTMORTEM_WORKFLOW, { incidentId: this.name });
      return Response.json(this.snapshot(this.state), { status: 202 });
    }
    return new Response("Not found", { status: 404 });
  }

  // ---- Chat ----

  /**
   * A chat turn. The browser sends only its new message; the conversation comes from the
   * activity log. The user's message is saved and broadcast before the model runs, and the
   * reply is saved and broadcast when it is complete, even if the browser has gone away.
   */
  private async chat(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_CHAT_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { message: raw, timeZone, workspace, author } = (body.value ?? {}) as {
      message?: unknown;
      timeZone?: unknown;
      workspace?: unknown;
      author?: unknown;
    };

    const validated = await safeValidateUIMessages<ChatMessage>({ messages: [raw] });
    if (!validated.success) return plainText("The chat request was malformed.", 400);
    const [incoming] = validated.data;
    if (incoming?.role !== "user") return plainText("Only a message from the user can be sent.", 400);
    // Only text is accepted from the browser, and the server decides who it is from.
    const parts = incoming.parts.filter(isTextUIPart);
    const typed = parts.map((part) => part.text).join("\n").trim();
    if (!typed) return plainText("The message is empty.", 400);
    if (typed.length > MAX_MESSAGE_CHARS) {
      return plainText(
        `Your message is ${typed.length.toLocaleString("en-US")} characters; the limit is ${MAX_MESSAGE_CHARS.toLocaleString("en-US")}. Shorten it and send it again.`,
        413,
      );
    }
    if (this.activity.hasMessage(incoming.id)) return plainText("That message was already sent.", 409);
    if (this.replying) {
      return plainText("The Guide is still answering the last message. Wait for its reply, then send yours.", 409);
    }
    // Claimed before the first await, so a second request can't slip in while this one opens the
    // incident. Released when the reply has been read to the end, or below if the turn stops early.
    this.replying = true;
    const name = displayName(author);
    const message: ChatMessage = {
      id: incoming.id,
      role: "user",
      parts,
      metadata: { source: "web", ...(name ? { author: name } : {}) },
    };

    const zone = safeTimeZone(timeZone);
    // The first message opens the incident: code, not the model, starts the provisioning.
    if (this.state.opening.status === "none") {
      try {
        if (!(await mayOpenIncident(request, this.env))) {
          this.replying = false;
          return tooManyRequests("This demo allows a few new incidents a minute per person. Wait a minute, then try again.");
        }
        await this.open(safeWorkspace(workspace), zone, typed, new URL(request.url).origin);
      } catch (error) {
        this.replying = false;
        throw error;
      }
    }

    const history = this.activity.messages(MAX_HISTORY - 1);
    const messageAt = new Date();
    this.addActivity({ at: messageAt.toISOString(), type: "message", source: "web", ...(name ? { author: name } : {}), message });
    const withMentions = addResponderMentions(this.state, typed);
    if (withMentions !== this.state) this.setState(withMentions);
    const conversation = [...history, message];
    const latest = [...history].reverse().find((past) => past.role === "assistant");
    // A Guide reply in a Slack thread (`queueSlackReply`) is not a question the web chat asked, so a
    // web "yes" doesn't answer it. Nor does it answer an older web reply from before it.
    const lastReply = latest?.id.startsWith("slack-guide-") ? undefined : latest;
    const lastReplyText = lastReply?.parts.filter(isTextUIPart).map((part) => part.text).join(" ") ?? "";
    const modelMessages = await convertToModelMessages(conversation.map(withAuthorPrefix)).catch((error: unknown) => {
      this.replying = false;
      throw error;
    });

    // Whether this turn can be the one that resolves the incident, so the reply says so (#78).
    const wasOpen = this.state.status !== "resolved";
    const result = streamText({
      model: chatModel(this.env),
      instructions: chatInstructions(this.state, new Date(), zone),
      messages: modelMessages,
      tools: recordTools(this.recordAt(messageAt.toISOString()), {
        source: "web",
        ...(name ? { author: name } : {}),
        now: () => messageAt,
        fieldChangedAfter: (field, at) => !this.newerThanReports(field, at),
        mayResolve: userAskedToResolve(typed, lastReplyText),
        severitiesStated: severitiesStated(typed, lastReplyText),
        severitiesNamed: severitiesNamed(typed, lastReplyText),
        mayAssignRole: (role, person) => roleStated(role, person, typed, lastReplyText, name),
        suspectDecision: (change) => suspectDecisionStated(typed, lastReplyText, change, this.state.suspectedChanges),
        decidedSince: (change) => decidedAfter(change, messageAt.toISOString()),
        statusesStated: statusesStated(typed, lastReplyText),
        mayAddActionItem: actionItemStated(typed, lastReplyText),
        impactStated: impactStated(typed, lastReplyText),
        timeStated: (iso) => clockTimeStated(typed, iso, zone, messageAt),
        judge: this.judgeFor({ message: typed, previousReply: lastReplyText, ...(name ? { author: name } : {}), source: "web" }),
      }),
      stopWhen: isStepCount(MAX_STEPS),
      prepareStep: ({ stepNumber, steps }) => {
        // The record as it is now, before every step: the model sees its own tool calls take
        // effect, and similar past incidents found while it works (by the opening Workflow, or a
        // search set off when the service became known).
        const instructions = chatInstructions(this.state, new Date(), zone);
        // However many tools it calls, the turn ends in words: on the last step, or as soon as the
        // model only repeats calls it already made this turn, as it has nothing new to do (#75).
        // That step is offered no tools. Offered them with tool choice "none", Llama 3.3 wrote a
        // call out as text there on the live app instead of replying.
        if (stepNumber >= MAX_STEPS - 1 || onlyRepeats(steps)) return { instructions, toolChoice: "none" as const, activeTools: [] };
        const missing = statedButUnrecorded(this.state, typed, lastReplyText, name);
        return {
          instructions:
            missing.length === 0
              ? instructions
              : `${instructions}\n\nThe latest message states this, and the record doesn't hold it yet: ${missing.join("; ")}. Record it with your tools before you reply.`,
        };
      },
      temperature: 0.2,
      maxOutputTokens: 1024,
      timeout: { totalMs: 90_000 },
      // No abortSignal: a reload or a closed tab must not cut the reply off half-way.
    });

    let failure: string | null = null;
    const replies = toUIMessageStream({
      stream: sayWhenResolved(result.stream, { wasOpen, record: () => this.state }),
      originalMessages: conversation,
      // Server-side ids, so the saved reply and the one the browser streamed are the same message.
      generateMessageId: () => crypto.randomUUID(),
      onError: (error) => {
        const text = describeChatError(error);
        // The first failure is the cause; later ones are its echoes.
        if (!isToolInputError(error)) failure ??= text;
        return text;
      },
      onEnd: ({ responseMessage }) => {
        // Keep what the turn did, even if it failed part-way: finished tool calls changed the
        // record, and the next turn's history must show them or the model will make them again.
        const parts = responseMessage.parts.filter((part) =>
          isTextUIPart(part)
            ? part.text.trim() !== ""
            : isToolUIPart(part)
              ? part.state === "output-available" || part.state === "output-error"
              : part.type === "step-start",
        );
        const said = parts.some(isTextUIPart);
        if (said || parts.some(isToolUIPart)) {
          const reply: ChatMessage = { ...responseMessage, parts, metadata: { source: "guide" } };
          this.addActivity({ at: new Date().toISOString(), type: "message", source: "guide", message: reply });
        }
        if (!said) this.notice(failure ?? "The Guide didn't reply. Send your message again.", "warning");
      },
    });

    // One branch streams to this browser; the other is read here to the end, so the reply is
    // finished and saved even when the browser disconnects.
    const [toBrowser, toStore] = replies.tee();
    void this.keepAliveWhile(() => drain(toStore)).finally(() => {
      this.replying = false;
    });
    return createUIMessageStreamResponse({ stream: toBrowser });
  }

  // ---- Role confirmation ----

  /**
   * Confirm or Reject on a role the Guide proposed (#37). Only the person it names may settle it:
   * their page sends its "Posting as" name, which is taken as given since there is no sign-in.
   */
  private async settleRole(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_SMALL_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { role, decision, author } = (body.value ?? {}) as { role?: unknown; decision?: unknown; author?: unknown };
    if (!ROLES.includes(role as Role) || (decision !== "confirm" && decision !== "reject")) {
      return plainText("Send a role (commander, comms or ops) and a decision (confirm or reject).", 400);
    }
    const change = decideRole(this.state, role as Role, decision === "confirm", displayName(author));
    if (!change.ok) return plainText(change.error, change.status);
    await this.commit(change.incident);
    this.notice(change.message);
    return Response.json(this.snapshot(this.state));
  }

  // ---- Recent changes (#17) ----

  /**
   * Confirm, Rule out or Undo on a change worth a look. Anyone may decide: the design asks only
   * that a person does, not a particular one. `author` is the page's "Posting as" name.
   */
  private async settleSuspect(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_SMALL_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { url, decision, author } = (body.value ?? {}) as { url?: unknown; decision?: unknown; author?: unknown };
    if (
      typeof url !== "string" ||
      url.length === 0 ||
      url.length > MAX_SUSPECT_URL ||
      !SUSPECT_DECISIONS.includes(decision as SuspectDecision)
    ) {
      return plainText("Send a change's url and a decision (confirm, rule_out or reopen).", 400);
    }
    const result = decideSuspect(this.state, url, decision as SuspectDecision, displayName(author), new Date().toISOString());
    if (!result.ok) return plainText(result.error, result.status);
    if (result.changed) {
      // No origin: every channel hears about it, through the outbox.
      await this.commit(result.incident);
      this.notice(result.message);
    }
    return Response.json(this.snapshot(this.state));
  }

  // ---- The judge and changes held for confirmation (#57) ----

  /**
   * The judge for one message, asked only when the wording rules don't find a change in it. Each
   * change is judged once per message. The score and its reason go to the logs, never to a person:
   * the web app and the channels see only what happened. A failure falls back to the rules' refusal.
   */
  private judgeFor(said: {
    message: string;
    previousReply: string;
    author?: string;
    source: Source;
  }): (ask: JudgeAsk) => Promise<JudgeOutcome> {
    const outcomes = new Map<string, Promise<JudgeOutcome>>();
    return (ask) => {
      const key = `${ask.tool}\n${ask.change}`;
      const known = outcomes.get(key);
      if (known) return known;
      const log = { incident: this.name, source: said.source, tool: ask.tool, change: ask.change, model: JUDGE_MODEL };
      const outcome = judgeChange(this.env, {
        tool: ask.tool,
        change: ask.change,
        message: said.message,
        previousReply: said.previousReply,
        ...(said.author ? { author: said.author } : {}),
        context: judgeContext(this.state, ask.tool),
      }).then(
        (verdict) => {
          const decided = outcomeFor(verdict.score);
          console.log(JSON.stringify({ event: "judge", ...log, score: verdict.score, outcome: decided, reason: verdict.reason }));
          return decided;
        },
        (error: unknown) => {
          console.warn(JSON.stringify({ event: "judge_failed", ...log, error: error instanceof Error ? error.name : "Unknown error" }));
          return "ask" as const;
        },
      );
      outcomes.set(key, outcome);
      return outcome;
    };
  }

  /**
   * Confirm or Dismiss on a change the judge held for confirmation. Anyone may decide: only roles
   * need the person named, and a role is never held here (it is proposed to that person instead).
   */
  private async settlePending(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_SMALL_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { id, decision, author } = (body.value ?? {}) as { id?: unknown; decision?: unknown; author?: unknown };
    if (typeof id !== "string" || id.length === 0 || id.length > MAX_PENDING_ID || (decision !== "confirm" && decision !== "dismiss")) {
      return plainText("Send a held change's id and a decision (confirm or dismiss).", 400);
    }
    const entry = livePending(this.state).find((change) => change.id === id);
    if (!entry) return plainText(NOT_WAITING, 409);
    const result = await this.settleHeld(entry, decision === "confirm", "web", displayName(author));
    if (!result.ok) return plainText(result.error, 409);
    return Response.json(this.snapshot(this.state));
  }

  /**
   * Applies or drops a held change, from the web app or `@Incident Guide confirm` in Slack. The
   * change is made by its own tool, with the wording checks passed (a person has confirmed it) and
   * the time of the message that asked for it; the tool still checks the record as it is now.
   */
  private async settleHeld(
    entry: PendingChange,
    confirm: boolean,
    source: Source,
    author: string | undefined,
  ): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
    if (this.settling.has(entry.id)) return { ok: false, error: NOT_WAITING };
    this.settling.add(entry.id);
    try {
      const who = author ?? "Someone";
      const from = `${entry.author ? `${entry.author}'s` : "a"} message in ${entry.source === "slack" ? "Slack" : "the chat"}`;
      if (!confirm) {
        await this.commit(withoutPending(this.state, entry.id));
        const message = `${who} dismissed a change from ${from}: ${entry.summary}.`;
        this.notice(message);
        return { ok: true, message };
      }
      // A Jira or Slack report of the field after the time the change takes effect (the time the
      // message gave, or else the message's own), even one that only repeated the value, is newer
      // than the held change: confirming it would undo that report.
      const field = entry.tool === "set_severity" ? "severity" : entry.tool === "set_status" || entry.tool === "resolve_incident" ? "status" : null;
      if (field && !this.newerThanReports(field, Date.parse(heldEffectiveAt(entry)))) {
        await this.commit(withoutPending(this.state, entry.id));
        return { ok: false, error: `The ${field} changed or was reported again after this change's effective time, so it is out of date. Say it again if it still holds.` };
      }
      let written = false;
      const record: RecordAccess = {
        ...this.record,
        write: async (next, at) => {
          written = true;
          await this.record.write(withoutPending(next, entry.id), at);
        },
      };
      const at = new Date(entry.at);
      const tools = recordTools(record, {
        source,
        ...(author ? { author } : {}),
        now: () => (Number.isFinite(at.getTime()) ? at : new Date()),
        mayResolve: true,
        severitiesStated: entry.tool === "set_severity" ? { kind: "level", level: entry.input.severity } : { kind: "none" },
        severitiesNamed: entry.tool === "set_severity" ? [entry.input.severity] : [],
        mayAssignRole: () => false,
        suspectDecision: () => (entry.tool === "mark_suspect" ? entry.input.status : null),
        // A hold from before the judge rechecked decisions may already have the newer status as its basis.
        decidedSince: (change) => decidedAfter(change, entry.at),
        statusesStated: entry.tool === "set_status" ? [entry.input.status] : [],
        mayAddActionItem: true,
        impactStated: false,
        timeStated: () => true,
      });
      const result = await runHeld(tools, entry);
      if (!written) await this.commit(withoutPending(this.state, entry.id));
      if (!result.ok) return { ok: false, error: result.error };
      this.notice(`${who} confirmed a change from ${from}: ${entry.summary}. ${result.message}`);
      return { ok: true, message: result.message };
    } finally {
      this.settling.delete(entry.id);
    }
  }

  /**
   * Books a look for recent changes a few seconds from now, so the several writes of one chat turn
   * make one scan, unless one is already booked. Not `idempotent: true`: that would match the
   * booking that is running now, and a change it can no longer see would be missed. A forced scan
   * (asked for in chat) is due at once and isn't covered by an unforced booking.
   */
  private async wantChangeScan(force = false): Promise<void> {
    await this.bookChangeScan(force ? 0 : CHANGE_SCAN_DELAY_S, { force, since: Date.now() });
  }

  private bookChangeScan(delay: number, payload: ChangeScanPayload): Promise<void> {
    return this.oneBookingAtATime(async () => {
      const now = Math.floor(Date.now() / 1000);
      const booked = this.getSchedules<ChangeScanPayload>().some(
        ({ callback, time, payload: other }) => callback === "changeScanDue" && time > now && (!payload.force || other?.force === true),
      );
      // Deduplicated above; saying so also keeps the SDK from warning when onStart() books one.
      if (!booked) await this.schedule(delay, "changeScanDue", payload, { idempotent: false });
    });
  }

  /**
   * Runs the scan and metrics bookings one at a time. Each reads the schedule and then writes it,
   * and one chat turn's writes (a start, then a service) book in the same moment: run together,
   * both would see nothing booked and both would book.
   */
  private oneBookingAtATime(book: () => Promise<void>): Promise<void> {
    const booking = this.bookings.then(book);
    this.bookings = booking.catch(() => undefined);
    return booking;
  }

  /**
   * A booked look for recent changes. It waits, up to a minute, while a chat turn or Slack batch
   * is running, so one scan sees both the service and a corrected start, and while a metrics check
   * is running or about to, so the scan is anchored at the onset it finds (#19). The scan itself
   * runs detached: a scheduled callback holds up this agent's other jobs (outbox retries, Slack
   * batches) until it returns, and a scan can take most of a minute.
   */
  async changeScanDue(payload: Partial<ChangeScanPayload> = {}): Promise<void> {
    if (this.state.status === "resolved") return;
    const force = payload.force === true;
    const since = typeof payload.since === "number" ? payload.since : Date.now();
    const busy = this.replying || this.processingSlack || this.metricsImminent();
    if (busy && Date.now() - since < CHANGE_SCAN_MAX_WAIT_MS) {
      await this.bookChangeScan(CHANGE_SCAN_DELAY_S, { force, since });
      return;
    }
    void this.keepAliveWhile(async () => {
      const known = new Set(this.state.suspectedChanges.flatMap(suspectUrls));
      const scan = await this.runChangeScan(force);
      if (force) this.reportAskedScan(scan, known);
    }).catch((error) => console.warn("checking recent changes failed", error));
  }

  /**
   * Someone asked for this look (find_recent_changes), so the feed says how it went even when it
   * found nothing new or failed. Changes it added already have their own notice; a look started
   * over for a new service or start reports through that scan's own notice.
   */
  private reportAskedScan(scan: ChangeScan, known: ReadonlySet<string>): void {
    if (scan.status === "running" || this.state.suspectedChanges.some((change) => !suspectUrls(change).some((url) => known.has(url)))) return;
    const detail = escapeMarkdown(scan.detail.replace(/[.!]$/, ""));
    if (scan.status === "failed") return this.notice(`Recent changes couldn't be checked. ${detail}.`, "warning");
    if (scan.status === "skipped") return this.notice(`Recent changes weren't checked. ${detail}.`);
    const listed = this.state.suspectedChanges.some((change) => !change.outdated);
    this.notice(listed ? `Checked recent changes: nothing new. ${detail}.` : `Checked recent changes. ${detail}.`);
  }

  /**
   * Looks for recent changes worth a look and merges them into the record. Every trigger comes
   * here: the opening Workflow, a new service or start, and a request in chat. One scan runs at a
   * time; a call while one runs gets that run, and it looks once more if the service or the start
   * changed meanwhile. A scan of the same inputs as the last finished one returns that one, unless
   * forced (then only within two minutes of it). Never throws: GitHub trouble becomes the scan's
   * detail, and the opening never fails over it.
   */
  private async runChangeScan(force = false): Promise<ChangeScan> {
    if (this.changeScanRun) {
      this.scanAgain = true;
      return this.changeScanRun;
    }
    const run = (async () => {
      let scan = await this.changeScanOnce(force);
      if (this.scanAgain) {
        this.scanAgain = false;
        scan = await this.changeScanOnce(false);
      }
      return scan;
    })();
    this.changeScanRun = run;
    try {
      return await run;
    } finally {
      this.changeScanRun = null;
      // Still changing: leave it to a booked scan rather than looking again and again.
      if (this.scanAgain) {
        this.scanAgain = false;
        if (this.state.status !== "resolved") void this.wantChangeScan().catch((error) => console.warn("booking a change scan failed", error));
      }
    }
  }

  private async changeScanOnce(force: boolean): Promise<ChangeScan> {
    const current = this.state;
    if (current.status === "resolved") {
      return current.changeScan ?? { status: "skipped", at: new Date().toISOString(), detail: "The incident is resolved" };
    }
    const plan = changePlan(this.env, current);
    if ("skip" in plan) return this.noteChangeScan({ status: "skipped", detail: plan.skip });
    const inputs = scanInputs(plan, current);
    const last = current.changeScan;
    if (last?.status === "done" && last.inputs === inputs && (!force || Date.now() - Date.parse(last.at) < CHANGE_SCAN_FRESH_MS)) {
      return last;
    }

    // Where it looks: the repositories, and the Worker when its Cloudflare changes are read (#19).
    const repositories = [...plan.scopes.map((scope) => scope.repo), ...(plan.cloudflare ? [plan.cloudflare.worker] : [])];
    // Each source's stand-in on its own: the Record tab badges them apart.
    const about = {
      inputs,
      repositories,
      ...(plan.source === "simulated" ? { githubSimulated: true as const } : {}),
      ...(plan.cloudflare?.source === "simulated" ? { cloudflareSimulated: true as const } : {}),
    };
    const checking = `Checking ${scanWhere(plan)}`;
    this.setState({ ...current, changeScan: { status: "running", at: new Date().toISOString(), detail: checking, ...about } });
    let result: ScanResult | null = null;
    let failure = "";
    try {
      result = await findChanges(this.env, this.state, plan, { known: new Set(this.state.suspectedChanges.flatMap(suspectUrls)) });
    } catch (error) {
      failure = describeScanError(error);
      const kind = error instanceof GitHubError || error instanceof CloudflareError ? error.kind : errorText(error);
      console.warn("checking recent changes failed", failure, kind);
    }

    // From here to the write there is no await, so nothing changes the record in between.
    const latest = this.state;
    if (latest.status === "resolved") {
      return this.noteChangeScan({ status: "skipped", detail: "The incident was resolved before the check finished", ...about });
    }
    const planNow = changePlan(this.env, latest);
    if ("skip" in planNow || scanInputs(planNow, latest) !== inputs) {
      // What it found was for an earlier service or start: look again with the new ones.
      this.scanAgain = true;
      return latest.changeScan ?? { status: "running", at: new Date().toISOString(), detail: checking, ...about };
    }
    if (!result) return this.noteChangeScan({ status: "failed", detail: failure, ...about });

    const { list, added } = mergeSuspects(latest.suspectedChanges, result.found, { complete: result.complete });
    const changeScan: ChangeScan = { status: "done", at: new Date().toISOString(), detail: result.detail, ...about };
    // No origin: suspect_found goes to every channel through the outbox.
    this.setState({ ...latest, suspectedChanges: list, changeScan });
    if (added.length > 0) this.notice(changesNotice(added, latest.startedAt, result.where));
    this.settleOpeningChanges(result.detail);
    return changeScan;
  }

  /** Records a scan that didn't run or didn't finish; unchanged, it isn't written again. */
  private noteChangeScan(scan: Omit<ChangeScan, "at">): ChangeScan {
    const last = this.state.changeScan;
    if (last && last.status === scan.status && last.detail === scan.detail && last.inputs === scan.inputs) return last;
    const next: ChangeScan = { ...scan, at: new Date().toISOString() };
    this.setState({ ...this.state, changeScan: next });
    return next;
  }

  /**
   * The opening's `changes` step was skipped (no service yet, say) and a later scan has now
   * looked: the step shows that it did.
   */
  private settleOpeningChanges(detail: string): void {
    const { opening } = this.state;
    if (!opening.steps.some((step) => step.name === "changes" && step.status === "skipped")) return;
    this.setJob("opening", {
      ...opening,
      steps: opening.steps.map((step) =>
        step.name === "changes" && step.status === "skipped" ? { name: step.name, label: step.label, status: "done", detail } : step,
      ),
    });
  }

  /** find_recent_changes, through RecordAccess: answers at once, and never scans inside the turn. */
  private requestChangeScan(): ToolResult {
    const current = this.state;
    if (current.status === "resolved") {
      return { ok: false, error: "The incident is resolved, so recent changes aren't checked any more." };
    }
    if (!current.service) {
      return {
        ok: false,
        error: "No service is recorded yet. Ask which service is affected and record it with set_service; its recent changes are checked then.",
      };
    }
    const plan = changePlan(this.env, current);
    if ("skip" in plan) return { ok: false, error: `Recent changes can't be checked: ${plan.skip}.` };
    const last = current.changeScan;
    if (last?.status === "done" && last.inputs === scanInputs(plan, current) && Date.now() - Date.parse(last.at) < CHANGE_SCAN_FRESH_MS) {
      return { ok: true, message: changesAnswer(current.suspectedChanges, last.detail) };
    }
    void this.wantChangeScan(true).catch((error) => console.warn("booking a change scan failed", error));
    const since = scanAnchor(current) - plan.windowHours * 3_600_000;
    const from = Number.isFinite(since) ? new Date(since).toISOString() : "the window's start";
    return { ok: true, message: `Checking ${scanWhere(plan)} for changes since ${from}; they will show under Changes worth a look.` };
  }

  // ---- Cloudflare metrics (#19) ----

  /**
   * Books a metrics check `delay` seconds from now (a few seconds for a new service or start, so
   * one chat turn's writes make one check), unless the check couldn't change anything: the plan
   * is skipped and the record already says so.
   */
  private async wantMetricsCheck(reason: MetricsReason, delay = CHANGE_SCAN_DELAY_S): Promise<void> {
    if (!this.metricsMayChange(this.state)) return;
    await this.bookMetricsCheck(delay, { reason, since: Date.now() });
  }

  /**
   * At most one metrics check stays booked: a booking due no later than this one covers it, and
   * later ones are replaced (the check that runs books the next poll itself). A booking due this
   * second doesn't count: it may be the one running now. Not `idempotent: true`, for the same
   * reason as bookChangeScan.
   */
  private bookMetricsCheck(delay: number, payload: MetricsCheckPayload): Promise<void> {
    return this.oneBookingAtATime(async () => {
      const seconds = Math.max(0, Math.ceil(delay));
      const now = Math.floor(Date.now() / 1000);
      const later: string[] = [];
      for (const { id, callback, time } of this.getSchedules()) {
        if (callback !== "metricsCheckDue" || time <= now) continue;
        if (time <= now + seconds) return;
        later.push(id);
      }
      for (const id of later) await this.cancelSchedule(id);
      await this.schedule(seconds, "metricsCheckDue", payload, { idempotent: false });
    });
  }

  /**
   * A booked metrics check: a watch poll, a new service or start, the move to monitoring, a
   * restart, or a request in chat. One booked for new inputs waits, up to a minute, while a chat
   * turn or Slack batch runs, so it sees both the service and a corrected start. The check runs
   * detached, like the look for recent changes.
   */
  async metricsCheckDue(payload: Partial<MetricsCheckPayload> = {}): Promise<void> {
    if (this.state.status === "resolved") return;
    const reason = METRICS_REASONS.includes(payload.reason as MetricsReason) ? (payload.reason as MetricsReason) : "watch";
    // A restart's check booked before the watch reached its cap (a poll due at the restart ran
    // first, say) adds nothing. A new service, the move to monitoring or a person asking still reads.
    if (reason === "restart" && this.state.metrics && watchCapped(this.state.metrics)) return;
    const since = typeof payload.since === "number" ? payload.since : Date.now();
    if (reason === "changed" && (this.replying || this.processingSlack) && Date.now() - since < CHANGE_SCAN_MAX_WAIT_MS) {
      await this.bookMetricsCheck(CHANGE_SCAN_DELAY_S, { reason, since });
      return;
    }
    // Started here, so metricsRun is set before this callback returns and a look for recent
    // changes due in the same alarm sees it.
    const run = this.runMetricsCheck(reason);
    void this.keepAliveWhile(() => run).catch((error) => console.warn("checking the Cloudflare metrics failed", error));
  }

  /**
   * Reads the Worker's metrics and applies what they say to the record. Every trigger comes here:
   * the opening Workflow, new inputs, the watch's polls and a request in chat. One check runs at a
   * time; a call while one runs gets that run, which looks once more if the inputs changed
   * meanwhile. Then the next poll is booked (nextWatchDelay). Never throws: Cloudflare trouble
   * becomes the check's detail, with status "failed".
   */
  private async runMetricsCheck(reason: MetricsReason): Promise<MetricsCheck | undefined> {
    const known = new Set(this.state.signals.map(signalKey));
    if (this.metricsRun) {
      if (this.metricsRunKey !== this.metricsKey(this.state)) this.metricsAgain = true;
      const running = this.metricsRun;
      if (reason === "asked" && !this.metricsRunAsked) {
        this.metricsRunAsked = true;
        void running.then((check) => this.reportAskedCheck(check, known));
      }
      return running;
    }
    const run = (async () => {
      let check = await this.metricsCheckOnce(reason);
      if (this.metricsAgain) {
        this.metricsAgain = false;
        check = await this.metricsCheckOnce("changed");
      }
      return check;
    })();
    this.metricsRun = run;
    this.metricsRunAsked = reason === "asked";
    try {
      const check = await run;
      await this.bookNextWatch().catch((error) => console.warn("booking a metrics check failed", error));
      if (reason === "asked") this.reportAskedCheck(check, known);
      return check;
    } catch (error) {
      console.warn("checking the Cloudflare metrics failed", errorText(error));
      return this.state.metrics;
    } finally {
      this.metricsRun = null;
      this.metricsRunKey = null;
      this.metricsRunAsked = false;
      // Still changing: leave it to a booked check rather than looking again and again.
      if (this.metricsAgain) {
        this.metricsAgain = false;
        if (this.state.status !== "resolved") void this.wantMetricsCheck("changed").catch((error) => console.warn("booking a metrics check failed", error));
      }
    }
  }

  private async metricsCheckOnce(reason: MetricsReason): Promise<MetricsCheck | undefined> {
    const current = this.state;
    if (current.status === "resolved") return current.metrics;
    const plan = this.planMetrics(current);
    if ("skip" in plan) {
      const skipped = this.noteMetricsSkipped(plan.skip);
      this.metricsRunKey = this.metricsKey(this.state);
      return skipped;
    }
    const last = current.metrics;
    const simulated = plan.source === "simulated";
    const sameTarget = last?.worker === plan.worker && Boolean(last.simulated) === simulated;
    const lastRead = this.metricsLastRead;
    if (
      (reason === "changed" || reason === "opening") &&
      sameTarget &&
      last.status === "done" &&
      lastRead?.key === metricsRepeatKey(plan, current) &&
      Date.now() - lastRead.at < METRICS_REPEAT_MS
    ) {
      this.metricsRunKey = this.metricsKey(current);
      return last;
    }

    // Running, keeping what the last read of this Worker found: the reducer compares its inputs
    // (a quiet finding is posted once per inputs) and keeps the simulated fault's anchor. Another
    // Worker's onset, versions and phase are dropped, so neither the read window nor the change
    // scan's anchor uses them, and a start that onset moved goes back to the reported one
    // (startWithoutOnset), with its findings (withoutWorkerFindings); the count of checks stays.
    const restored = sameTarget ? undefined : startWithoutOnset(current);
    const startedAt = restored?.startedAt ?? current.startedAt;
    const kept: MetricsCheck = sameTarget
      ? last
      : {
          status: "running",
          at: "",
          detail: "",
          checks: last?.checks ?? 0,
          ...(restored?.reportedStart ? { reportedStart: restored.reportedStart } : {}),
          ...(last?.simulatedFaultAt ? { simulatedFaultAt: last.simulatedFaultAt } : {}),
        };
    const running: MetricsCheck = {
      ...kept,
      status: "running",
      at: new Date().toISOString(),
      detail: `Checking ${plan.worker} (${simulated ? "simulated Cloudflare" : "Cloudflare"})`,
      worker: plan.worker,
      ...(simulated ? { simulated: true as const } : {}),
      // Anchored once, before anything can move the start (simulatedFaultAt keeps a stored one).
      ...(simulated ? { simulatedFaultAt: simulatedFaultAt({ ...current, startedAt }, new Date()) } : {}),
    };
    if (!simulated) delete running.simulated;
    const impactMetrics = current.impactMetrics?.worker === plan.worker ? current.impactMetrics : undefined;
    const dropped = sameTarget ? {} : withoutWorkerFindings(current, last?.worker);
    this.setState({ ...current, ...dropped, startedAt, metrics: running, impactMetrics });
    const started = this.state;
    const inputs = metricsInputs(plan, started);
    const key = this.metricsKey(started);
    this.metricsRunKey = key;

    const now = new Date();
    const repeatKey = metricsRepeatKey(plan, started);
    let read: RawSignalsRead | null = null;
    let failure = "";
    const client = this.metricsClient(plan, started, now.getTime());
    try {
      read = await readSignals(client, plan, started, { now });
    } catch (error) {
      failure = describeMetricsError(error);
      if (error instanceof CloudflareError && error.retryAfter) this.metricsBackoffS = Math.max(this.metricsBackoffS, error.retryAfter);
      console.warn("reading the Cloudflare metrics failed", error instanceof CloudflareError ? `${error.kind}: ${error.message}` : errorText(error));
    }
    // A rate-limited part the read went on without (a breakdown, the rollback) still asks for a pause.
    if (client.retryAfter) this.metricsBackoffS = Math.max(this.metricsBackoffS, client.retryAfter);

    // From here to the write there is no await, so nothing changes the record in between.
    const latest = this.state;
    const base = latest.metrics?.worker === plan.worker ? latest.metrics : running;
    if (latest.status === "resolved") {
      // What the last completed read of this Worker said still stands (the record, the prompt and
      // "What the metrics say" keep showing it); with none, the check is skipped.
      const stopped: MetricsCheck =
        sameTarget && last.status !== "running"
          ? { ...base, status: last.status, at: last.at, detail: last.detail }
          : { ...base, status: "skipped", at: new Date().toISOString(), detail: "The incident was resolved before the check finished" };
      this.setState({ ...latest, metrics: stopped });
      return stopped;
    }
    if (this.metricsKey(latest) !== key) {
      // What it read was for an earlier service or start: look again with the new ones.
      this.metricsAgain = true;
      return latest.metrics;
    }
    if (!read) {
      // A failed check still counts, so the watch's cap applies to failures too.
      const checks = base.checks + 1;
      const detail = watchCapped({ ...base, checks }) ? `${failure}. Stopped watching; ask the Guide to check again` : failure;
      const failed: MetricsCheck = { ...base, status: "failed", at: now.toISOString(), detail, checks };
      this.setState({ ...latest, metrics: failed });
      return failed;
    }

    // What the last read of this Worker called; another Worker's call says nothing about this one.
    const before = sameTarget ? last.phase : null;
    const { incident: next, added } = applySignalsRead(latest, read, {
      now: new Date(),
      demo: this.demo(),
      inputs,
      target: plan,
      links: dashboardLinks(plan),
    });
    // No origin: signal_found goes to every channel through the outbox.
    this.setState(next);
    this.metricsLastRead = { key: repeatKey, at: now.getTime() };
    for (const signal of added) this.notice(signalNotice(signal));
    if (next.metrics) this.settleOpeningSignals(next.metrics, before);
    return next.metrics;
  }

  /** The real account within one check's budget, or the recorded stand-in at the simulated fault. */
  private metricsClient(target: CloudflareTarget, incident: Incident, now: number): CloudflareClient {
    if (target.source === "cloudflare") {
      return cloudflareClient(target, { maxCalls: MAX_CALLS_PER_CHECK, deadline: now + CHECK_DEADLINE_MS });
    }
    const faultAt = simulatedFaultAt(incident);
    // The rollback falls at a stated mitigation later than the fault (moving to monitoring sets it).
    const rollbackAt = incident.mitigatedAt && Date.parse(incident.mitigatedAt) > Date.parse(faultAt) ? incident.mitigatedAt : undefined;
    return simulatedCloudflare({ faultAt, ...(rollbackAt ? { rollbackAt } : {}), now });
  }

  /**
   * Records a check that has nothing to read. Another Worker's onset, versions, phase, impact and
   * findings go with it (the service changed; withoutWorkerFindings), and a start that onset moved
   * goes back to the reported one (startWithoutOnset), so the change scan's anchor falls back to
   * that start. The start's move books no check: the record already says the plan is skipped
   * (metricsMayChange).
   */
  private noteMetricsSkipped(detail: string): MetricsCheck {
    const current = this.state;
    const last = current.metrics;
    if (last?.status === "skipped" && last.detail === detail && !last.worker && !current.impactMetrics) return last;
    const next = withoutWorkerMetrics(current, detail);
    this.setState(next);
    return next.metrics!;
  }

  /** Books the watch's next poll, as nextWatchDelay says, no sooner than Cloudflare asked. */
  private async bookNextWatch(): Promise<void> {
    const backoff = this.metricsBackoffS;
    this.metricsBackoffS = 0;
    const current = this.state;
    if (current.status === "resolved") return;
    const delay = nextWatchDelay(current, { now: new Date(), demo: this.demo() });
    if (delay === null) return;
    await this.bookMetricsCheck(Math.max(delay, backoff), { reason: "watch", since: Date.now() });
  }

  /** The metrics plan; settings that can't be read skip it rather than fail the caller. */
  private planMetrics(incident: Incident): MetricsPlan {
    try {
      return metricsPlan(this.env, incident);
    } catch (error) {
      console.warn("planning a metrics check failed", errorText(error).replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]").slice(0, 200));
      return { skip: "The Cloudflare settings couldn't be read" };
    }
  }

  /** What a check would look at now: the skip, or the target and start (metricsInputs). */
  private metricsKey(incident: Incident): string {
    const plan = this.planMetrics(incident);
    return "skip" in plan ? JSON.stringify(["skip", plan.skip]) : metricsInputs(plan, incident);
  }

  /** Whether a check could change the record: there is something to read, or the skip is new. */
  private metricsMayChange(incident: Incident): boolean {
    const plan = this.planMetrics(incident);
    if (!("skip" in plan)) return true;
    const { metrics } = incident;
    return metrics?.status !== "skipped" || metrics.detail !== plan.skip || Boolean(metrics.worker) || Boolean(incident.impactMetrics);
  }

  /** Whether a metrics check is running, or booked to fall due within METRICS_IMMINENT_S, for a Worker. */
  private metricsImminent(): boolean {
    if (this.metricsRun) return true;
    if ("skip" in this.planMetrics(this.state)) return false;
    const soon = Math.floor(Date.now() / 1000) + METRICS_IMMINENT_S;
    return this.getSchedules().some(({ callback, time }) => callback === "metricsCheckDue" && time <= soon);
  }

  /**
   * The opening's `signals` step was skipped (no service yet, say) and a later check has now read
   * the metrics: the step shows that it did. A step done before the errors could be judged (no
   * spike yet, errors rising, or the reported minutes not read) shows what a later check found.
   */
  private settleOpeningSignals(metrics: MetricsCheck, before: MetricsCheck["phase"] | null): void {
    const { opening } = this.state;
    const tentative = before !== null && (before === undefined || before === "none" || before === "rising") && metrics.phase !== before;
    const stale = (step: (typeof opening.steps)[number]) =>
      step.name === "signals" && (step.status === "skipped" || (step.status === "done" && tentative));
    if (!opening.steps.some(stale)) return;
    const detail = metricsStepDetail(metrics, this.state.timeZone);
    this.setJob("opening", {
      ...opening,
      steps: opening.steps.map((step) => stale(step) ? { name: step.name, label: step.label, status: "done", detail } : step),
    });
  }

  /**
   * Someone asked (query_metrics), so the feed says how the check went. New findings already
   * have their own notices.
   */
  private reportAskedCheck(check: MetricsCheck | undefined, known: ReadonlySet<string>): void {
    if (!check || check.status === "running" || this.state.signals.some((signal) => !known.has(signalKey(signal)))) return;
    const detail = signalMarkdown(check.detail.replace(/[.!]$/, ""));
    if (check.status === "failed") return this.notice(`The Cloudflare metrics couldn't be checked. ${detail}.`, "warning");
    if (check.status === "skipped") return this.notice(`The Cloudflare metrics weren't checked. ${detail}.`);
    this.notice(`Checked the Cloudflare metrics. ${signalMarkdown(metricsAnswer(this.state))}`);
  }

  /** query_metrics, through RecordAccess: answers at once, and never reads Cloudflare inside the turn. */
  private requestMetricsCheck(): ToolResult {
    const current = this.state;
    const last = current.metrics;
    if (current.status === "resolved") {
      return last?.worker && last.source
        ? { ok: true, message: cap(`The incident is resolved, so the metrics aren't checked any more. Last read: ${metricsAnswer(current)}`, MAX_METRICS_ANSWER) }
        : { ok: false, error: "The incident is resolved, so the Cloudflare metrics aren't checked any more." };
    }
    if (!current.service) {
      return {
        ok: false,
        error: "No service is recorded yet. Ask which service is affected and record it with set_service; its Cloudflare metrics are checked then.",
      };
    }
    const plan = this.planMetrics(current);
    if ("skip" in plan) return { ok: false, error: `The Cloudflare metrics can't be checked: ${plan.skip}.` };
    const ours = last?.worker === plan.worker && Boolean(last.simulated) === (plan.source === "simulated");
    // What the last read says about the status, when it was this Worker's.
    const advice = ours ? metricsStatusAdvice(current) : undefined;
    const advised = advice ? { statusAdvice: advice } : {};
    if (ours && last.status === "done" && Date.now() - Date.parse(last.at) <= METRICS_FRESH_MS) {
      return { ok: true, message: cap(metricsAnswer(current), MAX_METRICS_ANSWER), ...advised };
    }
    void this.bookMetricsCheck(0, { reason: "asked", since: Date.now() }).catch((error) => console.warn("booking a metrics check failed", error));
    const where = `${plan.worker} (${plan.source === "simulated" ? "simulated Cloudflare" : "Cloudflare"})`;
    const previous = ours && last.source ? ` Last read: ${metricsAnswer(current)}` : "";
    return { ok: true, message: cap(`Checking ${where} now; the result will show under What the metrics say.${previous}`, MAX_METRICS_ANSWER), ...advised };
  }

  /**
   * The postmortem's `snapshot` step (#19): one final read of the impact over
   * [onset, recoveredAt ?? resolvedAt), written to impactMetrics, then the record. applySignalsRead
   * leaves a resolved incident alone, so this counts with readImpact itself. Never throws:
   * without it the postmortem keeps the impact the watch last measured.
   */
  async impactForPostmortem(): Promise<Incident> {
    try {
      // A check still running finishes first, so the impact uses its onset and recovery.
      if (this.metricsRun) await Promise.race([this.metricsRun, sleep(CHECK_DEADLINE_MS)]);
      await this.measureFinalImpact();
    } catch (error) {
      console.warn("measuring the final impact failed", error instanceof CloudflareError ? `${error.kind}: ${error.message}` : errorText(error));
    }
    return this.state;
  }

  private async measureFinalImpact(): Promise<void> {
    const current = this.state;
    const metrics = current.metrics;
    if (!metrics?.worker) return;
    const plan = this.planMetrics(current);
    if ("skip" in plan || plan.worker !== metrics.worker || (plan.source === "simulated") !== Boolean(metrics.simulated)) {
      // The last read was of another Worker than the service now maps to: the service changed (or
      // its mapping did) and resolving cancelled the check that would have dropped that Worker's
      // onset, impact and findings. They go here, before the postmortem takes its snapshot. The
      // record is resolved, so this write books nothing.
      this.setState(withoutWorkerMetrics(current, "skip" in plan ? plan.skip : "The service changed before its Worker was read"));
      return;
    }
    const onset = metrics.onset;
    if (!onset || !Number.isFinite(Date.parse(onset))) return;
    const now = Date.now();
    const end = Date.parse(metrics.recoveredAt ?? current.resolvedAt ?? new Date(now).toISOString());
    // Only complete minutes: the newest may still be filling.
    const complete = now - ONSET.LAG_MIN * MINUTE_MS;
    const to = Math.floor(Math.min(Number.isFinite(end) ? end : now, complete) / MINUTE_MS) * MINUTE_MS;
    if (!(to > Date.parse(onset))) return;
    const window = { worker: plan.worker, from: onset, to: new Date(to).toISOString() };
    // Read in chunks, so a long incident isn't cut at a row limit; a count that stops short says so.
    const read = await readImpact(this.metricsClient(plan, current, now), window, metrics.source ?? "metrics");

    const latest = this.state;
    if (latest.metrics?.onset !== onset || latest.metrics.worker !== plan.worker) return;
    const impactMetrics: ImpactMetrics = {
      ...read.impact,
      source: read.source,
      worker: plan.worker,
      ...(plan.source === "simulated" ? { simulated: true as const } : {}),
      ...(read.sampled ? { sampled: true as const } : {}),
      ...(read.partial ? { partial: true as const } : {}),
    };
    this.setState({ ...latest, impactMetrics });
  }

  // ---- Dashboard join requests ----

  private async respond(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_SMALL_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { name: raw } = (body.value ?? {}) as { name?: unknown };
    const name = displayName(raw);
    if (!name) return plainText("Enter a display name.", 400);
    if (this.state.number === 0) return plainText("This incident hasn't opened yet.", 409);
    const next = acknowledgeResponder(this.state, name);
    if (next !== this.state) this.setState(next);
    return new Response(null, { status: 204 });
  }

  /** Backfills requests from incidents saved before the dashboard began indexing them. */
  dashboardRequestsFor(workspace: string): string[] {
    return this.state.workspace === workspace ? requestedResponders(this.state) : [];
  }

  private startDashboardSync(): void {
    if (!this.ctx.storage.kv.get(DASHBOARD_REQUESTS_PENDING)) return;
    this.ctx.waitUntil(this.syncDashboardRequests().catch((error) => console.warn("syncing dashboard requests failed", error)));
  }

  /** A durable pending value survives a restart. One sender drains it in incident update order. */
  async syncDashboardRequests(): Promise<void> {
    if (this.syncingDashboard || !this.state.workspace) return;
    const storage = this.ctx.storage.kv;
    let pending = storage.get<string>(DASHBOARD_REQUESTS_PENDING);
    if (!pending) return;
    this.syncingDashboard = true;
    try {
      const team = await getAgentByName(this.env.TeamAgent, this.state.workspace);
      while (pending) {
        await team.setDashboardRequests(this.name, pending);
        const latest = storage.get<string>(DASHBOARD_REQUESTS_PENDING);
        if (latest === pending) {
          storage.delete(DASHBOARD_REQUESTS_PENDING);
          return;
        }
        pending = latest;
      }
    } catch (error) {
      console.warn("syncing dashboard requests failed, retrying", error);
      const now = Date.now() / 1000;
      if (!this.getSchedules().some((schedule) => schedule.callback === "syncDashboardRequests" && schedule.time > now)) {
        await this.schedule(5, "syncDashboardRequests");
      }
    } finally {
      this.syncingDashboard = false;
    }
  }

  // ---- Channels (#14) ----

  /** This incident's channels. A simulated one posts what it would have sent into the feed. */
  private channels(incident: Incident = this.state): ChannelAdapter[] {
    return channelsFor(this.env, incident, (channel) => ({
      post: (text) =>
        this.addActivity({ at: new Date().toISOString(), type: "notice", source: asSource(channel), tone: "info", text, simulated: true }),
      recordJiraActionKey: (itemId, jiraKey) => {
        const actionItems = this.state.actionItems.map((item) => item.id === itemId ? { ...item, jiraKey } : item);
        this.setState({ ...this.state, actionItems });
      },
    }));
  }

  /** A saved work email links a participant without adding it to the shared record or feed. */
  private async joinPortal(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_SMALL_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { email: raw, retry } = (body.value ?? {}) as { email?: unknown; retry?: unknown };
    const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return plainText("Enter a valid work email address.", 400);
    }

    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email));
    const member = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const adapters = this.channels().filter((adapter) => !adapter.simulated && adapter.addParticipant);
    const now = Date.now();
    let queued = false;
    const channels = this.ctx.storage.transactionSync(() => adapters.map(({ id, label }): PortalMembership => {
      // Each participant and destination has an independent outbox lane. A failed invite can't
      // block another participant or the incident's status messages.
      const lane = `portal:${id}:${member}`;
      const [previous] = this.sql<{ status: PortalMembership["status"] }>`SELECT status FROM portal_memberships WHERE delivery_key = ${lane}`;
      let status = previous?.status;
      if (!status || (retry === true && (status === "account_not_found" || status === "failed"))) {
        this.sql`INSERT OR REPLACE INTO portal_memberships (delivery_key, status) VALUES (${lane}, 'pending')`;
        this.outbox.add(lane, { type: "portal_join", email }, now);
        status = "pending";
        queued = true;
      }
      if (status === "pending" && this.outbox.head(lane)?.parked) {
        if (retry === true) queued = this.outbox.retry(lane, now) || queued;
        else status = "failed";
      }
      return { id, label, status };
    }));
    if (queued) void this.keepAliveWhile(() => this.deliverOutbox());
    return Response.json({ channels });
  }

  private finishPortalMembership(lane: string, rowId: number, status: Exclude<PortalMembership["status"], "pending">): void {
    this.ctx.storage.transactionSync(() => {
      this.sql`UPDATE portal_memberships SET status = ${status} WHERE delivery_key = ${lane}`;
      this.outbox.delivered(rowId);
    });
  }

  /**
   * Sends each channel its waiting events, oldest first and one at a time. A failure is retried
   * with backoff through the scheduler; after five failures the channel is parked, and the page
   * shows it as out of sync with a Retry button. Runs after every change, on start, and when a
   * retry falls due.
   */
  async deliverOutbox(): Promise<void> {
    const adapters = new Map(this.channels().map((channel) => [channel.id, channel]));
    await Promise.all(
      this.outbox.channels().map(async (channel) => {
        if (this.delivering.has(channel)) return;
        this.delivering.add(channel);
        try {
          const id = channel.startsWith("portal:") ? channel.split(":")[1] : channel;
          await this.deliverChannel(channel, id ? adapters.get(id) : undefined);
        } finally {
          this.delivering.delete(channel);
        }
      }),
    );
    this.showHealth();
  }

  private async deliverChannel(channel: string, adapter: ChannelAdapter | undefined): Promise<void> {
    for (;;) {
      const row = this.outbox.head(channel);
      if (!row || row.parked) return;
      if (row.nextAt > Date.now()) return this.retryAt(row.nextAt);
      if (!adapter) {
        // The channel was turned off since: its waiting events have nowhere to go.
        if (row.event.type === "portal_join") this.finishPortalMembership(channel, row.id, "failed");
        else this.outbox.delivered(row.id);
        continue;
      }
      // The opening Workflow will wake delivery as soon as it records the real channel's id.
      if (adapter.canDeliver?.(this.state) === false) return;
      try {
        if (row.event.type === "portal_join") {
          const status = adapter.addParticipant ? await adapter.addParticipant(this.state, row.event.email) : "failed";
          this.finishPortalMembership(channel, row.id, status);
        } else {
          const delivery = await adapter.deliver(this.state, row.event, { id: row.id, attempt: row.attempts + 1 });
          if (channel === "slack") {
            this.ctx.storage.transactionSync(() => {
              this.outbox.delivered(row.id);
              const { heldAnnouncements } = this.state;
              const postedTs = delivery?.postedTs ?? (adapter.simulated ? simulatedSlackTs(Date.now()) : undefined);
              if (postedTs && heldAnnouncements.some(({ rowId }) => rowId === row.id)) {
                super.setState({
                  ...this.state,
                  heldAnnouncements: heldAnnouncements.map((entry) => entry.rowId === row.id ? { ...entry, postedTs } : entry),
                });
              }
            });
          } else {
            this.outbox.delivered(row.id);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (row.event.type === "portal_join") console.warn(`adding a participant to ${adapter.id} failed`, message);
        else console.warn(`delivering to ${channel} failed`, message);
        const retryAt = this.outbox.failed(row.id, message, Date.now());
        if (retryAt !== null) await this.retryAt(retryAt);
        return;
      }
    }
  }

  /**
   * Books a delivery run for `at` (ms), unless a later one is already booked by then. A run due
   * this second doesn't count: it may be the one running now, which the scheduler still lists
   * until it returns, and a retry it needs would otherwise never be booked.
   */
  private async retryAt(at: number): Promise<void> {
    const due = Math.ceil(at / 1000);
    const now = Math.floor(Date.now() / 1000);
    const booked = this.getSchedules().some(
      (schedule) => schedule.callback === "deliverOutbox" && schedule.time > now && schedule.time <= due,
    );
    if (!booked) await this.schedule(new Date(due * 1000), "deliverOutbox");
  }

  /** Retry on a channel that is out of sync: its parked events are tried again, in order. */
  private async retryChannel(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_SMALL_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { channel } = (body.value ?? {}) as { channel?: unknown };
    if (typeof channel !== "string" || !this.channels().some((adapter) => adapter.id === channel)) {
      return plainText("Send one of this incident's channels, e.g. jira.", 400);
    }
    if (!this.outbox.retry(channel, Date.now())) return plainText("That channel isn't out of sync.", 409);
    await this.deliverOutbox();
    return Response.json(this.snapshot(this.state));
  }

  private channelHealth(incident: Incident = this.state): ChannelHealth[] {
    return this.channels(incident).map((channel) => ({
      id: channel.id,
      label: channel.label,
      simulated: channel.simulated,
      ...this.outbox.health(channel.id),
    }));
  }

  /** Sends the record again when a channel goes out of sync or back, so every page shows it. */
  private showHealth(): void {
    const shown = JSON.stringify(this.channelHealth().map(({ id, parked, lastError }) => [id, parked, parked ? lastError : null]));
    if (shown === this.healthShown) return;
    this.healthShown = shown;
    this.events.send({ event: "record", data: this.snapshot(this.state) });
  }

  /**
   * Events a channel sent about this incident (RPC from the Worker's webhooks, or a test). Each is
   * handled once: a repeated event id is dropped, and so is anything the Guide's own bot or
   * integration user wrote, so nothing echoes. Messages join the activity feed. Field changes are
   * applied when they are newer than the record's, noted on the timeline, and passed on to the
   * other channels but not back to the one they came from.
   */
  async receiveInbound(events: InboundEvent[]): Promise<{ applied: number }> {
    let applied = 0;
    for (const event of events) {
      if (event.self) continue;
      if (event.kind === "message") {
        const text = event.text.trim().slice(0, MAX_MESSAGE_CHARS);
        if (!text) continue;
        const author = displayName(event.author);
        const message: ChatMessage = {
          id: `${event.channel}-${event.id}`,
          role: "user",
          parts: [{ type: "text", text }],
          metadata: { source: event.source, ...(author ? { author } : {}) },
        };
        const activity: NewActivity = { at: event.at, type: "message", source: event.source, ...(author ? { author } : {}), message };
        const workspace = channelSettings(this.env).CHANNELS_WORKSPACE;
        if (event.slack && event.channel === "slack" && workspace && this.state.workspace === workspace) {
          const { text: cleanText, mentioned, threadTs, ts } = event.slack;
          const slack: SlackMessage = { text: cleanText.trim().slice(0, MAX_MESSAGE_CHARS), mentioned, threadTs, ts, at: event.at, ...(author ? { author } : {}) };
          // The feed and pending extraction share a transaction, and the feed's unique message id
          // deduplicates Slack retries and the second event it sends for a mention.
          const saved = this.ctx.storage.transactionSync(() => {
            const item = this.activity.append(activity);
            if (item) {
              this.sql`INSERT INTO slack_inbox (seq, message_id, message, received_at)
                       VALUES (${item.seq}, ${message.id}, ${JSON.stringify(slack)}, ${Date.now()})`;
            } else if (mentioned) {
              // If Slack's plain callback didn't identify the bot, the mention callback can still
              // enrich the pending message without adding a second feed entry or resetting quiet time.
              this.sql`UPDATE slack_inbox SET message = ${JSON.stringify(slack)}
                       WHERE message_id = ${message.id} AND json_extract(message, '$.mentioned') = 0`;
            }
            return item;
          });
          if (saved) {
            this.events.send(activityEvent(saved));
            applied += 1;
          }
        } else if (this.addActivity(activity)) {
          if (event.channel === "jira") {
            const entry: TimelineEntry = { at: event.at, kind: "comment", source: event.source, text, ...(author ? { author } : {}) };
            this.setState(withTimelineEntry(this.state, entry), event.channel);
          }
          applied += 1;
        }
      } else if (this.seen.firstTime(event.channel, event.id, Date.now()) && (await this.applyField(event))) {
        applied += 1;
      }
    }
    await this.scheduleSlackBatch();
    return { applied };
  }

  private slackInbox(): SlackInboxRow[] {
    return this.sql`SELECT * FROM slack_inbox ORDER BY seq LIMIT ${SLACK_BATCH_SIZE}` as SlackInboxRow[];
  }

  private slackBatchDue(rows: SlackInboxRow[]): number {
    const immediate =
      rows.length === SLACK_BATCH_SIZE ||
      rows.some((row) => {
        const message = JSON.parse(row.message) as SlackMessage;
        return (
          isSlackResolve(message) ||
          slackSuspectCommand(message, this.state.suspectedChanges) !== null ||
          slackPendingCommand(message) !== null
        );
      });
    return Math.max(rows[0]!.retry_at, immediate ? 0 : rows.at(-1)!.received_at + SLACK_QUIET_MS);
  }

  private async scheduleSlackBatch(): Promise<void> {
    const rows = this.slackInbox();
    if (rows.length === 0 || this.processingSlack) return;
    const now = Math.floor(Date.now() / 1000);
    const due = Math.max(now + 1, Math.ceil(this.slackBatchDue(rows) / 1000));
    // A previously booked alarm can wake early and see the newer quiet deadline.
    const booked = this.getSchedules().some(({ callback, time }) => callback === "processSlackBatch" && time > now && time <= due);
    if (!booked) await this.schedule(new Date(due * 1000), "processSlackBatch");
  }

  /** A durable alarm handles ten messages at a time, or a smaller batch after a quiet period. */
  async processSlackBatch(): Promise<void> {
    if (this.processingSlack) return;
    const rows = this.slackInbox();
    if (rows.length === 0) return;
    if (this.slackBatchDue(rows) > Date.now()) return this.scheduleSlackBatch();

    const attempts = rows[0]!.attempts + 1;
    this.processingSlack = true;
    try {
      await this.recordSlackBatch(rows, attempts >= SLACK_ATTEMPTS);
      this.sql`DELETE FROM slack_inbox WHERE seq <= ${rows.at(-1)!.seq}`;
    } catch (error) {
      console.warn("Slack batch extraction failed", error instanceof Error ? error.name : "Unknown error");
      if (attempts < SLACK_ATTEMPTS) {
        // The first row left: the head itself may have been a command, handled and removed.
        this.sql`UPDATE slack_inbox SET attempts = ${attempts}, retry_at = ${Date.now() + SLACK_RETRY_MS}
                 WHERE seq = (SELECT MIN(seq) FROM slack_inbox)`;
      } else {
        this.notice("The Guide couldn't extract updates from the latest Slack messages. The messages are saved in the activity feed.", "warning");
        this.sql`DELETE FROM slack_inbox WHERE seq <= ${rows.at(-1)!.seq}`;
      }
    } finally {
      this.processingSlack = false;
      await this.scheduleSlackBatch();
    }
  }

  private async recordSlackBatch(rows: SlackInboxRow[], lastAttempt: boolean): Promise<void> {
    const messages = rows
      .map(({ seq, message: stored }) => {
        const message = JSON.parse(stored) as SlackMessage;
        return { seq, message, sentAt: slackMicroseconds(message.ts ?? message.at) ?? 0n };
      })
      .sort((a, b) => a.sentAt < b.sentAt ? -1 : a.sentAt > b.sentAt ? 1 : a.seq - b.seq)
      .map(({ seq, message }) => {
        const decision = slackSuspectCommand(message, this.state.suspectedChanges);
        const pendingCommand = decision ? null : slackPendingCommand(message);
        const resolve = isSlackResolve(message);
        return { seq, message, decision, pendingCommand, resolve, command: Boolean(decision || pendingCommand || resolve) };
      });
    const hasOrdinary = messages.some(({ command }) => !command);
    let extraction: Awaited<ReturnType<typeof extractSlack>> | undefined;
    let extractionError: unknown;
    if (hasOrdinary) {
      try {
        extraction = await extractSlack(this.env, this.state, messages.map(({ message, command }) =>
          command ? { ...message, command: true } : message,
        ));
      } catch (error) {
        extractionError = error;
      }
    }

    const ordinary: { seq: number; index: number; message: SlackMessage; heard: SlackHeard }[] = [];
    // Commands after a message wait until it can be recorded or extraction gives up.
    for (const [index, { seq, message, decision, pendingCommand, resolve }] of messages.entries()) {
      if (resolve) continue;
      if (decision) {
        await this.decideFromSlack(seq, message, decision);
        this.sql`DELETE FROM slack_inbox WHERE seq = ${seq}`;
      } else if (pendingCommand) {
        const waiting = pendingInThread(this.state, message.threadTs, message.ts ?? message.at);
        await this.settleFromSlack(seq, message, pendingCommand === "confirm", waiting);
        this.sql`DELETE FROM slack_inbox WHERE seq = ${seq}`;
      } else if (extraction) {
        const heard = this.slackHeard(message);
        ordinary.push({ seq, index, message, heard });
        for (const change of extraction.changes) {
          if (change.message !== index) continue;
          try {
            await this.applySlackOperation(message, change.operation, heard);
          } catch {
            // A write may already have taken effect. Continue so this batch isn't retried.
            console.warn("Slack operation failed", change.operation.type);
          }
        }
      } else if (!lastAttempt) {
        throw extractionError;
      }
    }
    // Resolve last so the postmortem includes the facts and decisions leading up to resolution.
    for (const { seq, message } of messages.filter(({ resolve }) => resolve)) {
      const result = await this.slackTools(message, true).resolve_incident.execute({ at: null }, SLACK_TOOL_OPTIONS);
      if ("ok" in result) this.queueSlackReply(seq, message.threadTs, result.ok ? result.message : result.error);
      this.sql`DELETE FROM slack_inbox WHERE seq = ${seq}`;
    }
    if (!extraction) {
      if (hasOrdinary) throw extractionError;
      return;
    }

    // Reply after all writes so only holds still waiting are announced.
    const answers = new Map<number, string>();
    for (const reply of extraction.replies) {
      if (!answers.has(reply.message) && reply.text.trim()) answers.set(reply.message, reply.text.trim().slice(0, 1200));
    }
    const liveIds = new Set(livePending(this.state).map(({ id }) => id));
    for (const { seq, index, message, heard: { held, asked } } of ordinary) {
      const announced = held.filter(({ id }) => liveIds.has(id));
      const { mentioned, threadTs } = message;
      const { text, holdIds } = slackReply(mentioned ? answers.get(index) : undefined, announced, asked, mentioned);
      if (text) this.queueSlackReply(seq, threadTs, text, holdIds);
    }
  }

  /** What the judge made of one Slack message's changes (#57), for the reply in its thread. */
  private slackHeard(message: SlackMessage): SlackHeard {
    const judge = this.judgeFor({
      message: message.text,
      previousReply: "",
      ...(message.author ? { author: message.author } : {}),
      source: "slack",
    });
    const heard: SlackHeard = {
      held: [],
      asked: new Set(),
      judge: async (ask) => {
        const outcome = await judge(ask);
        if (outcome === "ask") heard.asked.add(ask.change);
        return outcome;
      },
    };
    return heard;
  }

  /** Commands pass no judge: the rules decide alone, as the command is the statement. */
  private slackTools(
    message: SlackMessage,
    mayResolve = false,
    suspectDecision = (change: SuspectedChange) => suspectDecisionStated(message.text, "", change, this.state.suspectedChanges),
    judge?: ToolContext["judge"],
  ) {
    const at = new Date(message.at);
    return recordTools(this.recordAt(message.at), {
      source: "slack",
      ...(message.author ? { author: message.author } : {}),
      now: () => (Number.isFinite(at.getTime()) ? at : new Date()),
      mayResolve,
      severitiesStated: severitiesStated(message.text, ""),
      severitiesNamed: severitiesNamed(message.text, ""),
      mayAssignRole: (role, person) => roleStated(role, person, message.text, "", message.author),
      suspectDecision,
      decidedSince: (change) => decidedAfter(change, message.at),
      statusesStated: statusesStated(message.text, ""),
      mayAddActionItem: actionItemStated(message.text, ""),
      impactStated: impactStated(message.text, ""),
      timeStated: (iso) => clockTimeStated(message.text, iso, this.state.timeZone ?? "UTC", Number.isFinite(at.getTime()) ? at : new Date()),
      ...(judge ? { judge, threadTs: message.threadTs } : {}),
    });
  }

  /**
   * `@Incident Guide confirm` (or `dismiss`) in a thread where a change is held (#57): settles the
   * holds from the latest announcement the command could refer to, and replies with the result.
   */
  private async settleFromSlack(seq: number, message: SlackMessage, confirm: boolean, waiting: PendingChange[]): Promise<void> {
    if (waiting.length === 0) {
      this.queueSlackReply(seq, message.threadTs, "Nothing in this thread is waiting for confirmation.");
      return;
    }
    const replies: string[] = [];
    for (const entry of waiting) {
      // An earlier one in this loop may have changed what this one rests on.
      const live = livePending(this.state).find((change) => change.id === entry.id);
      const result = live
        ? await this.settleHeld(live, confirm, "slack", message.author)
        : ({ ok: false, error: NOT_WAITING } as const);
      if (!result.ok) replies.push(`${entry.summary}: ${result.error}`);
      else replies.push(`${confirm ? "Confirmed" : "Dismissed"}: ${entry.summary}.`);
    }
    if (replies.length > 0) this.queueSlackReply(seq, message.threadTs, replies.join("\n"));
  }

  /**
   * `@Incident Guide confirm PR #48` (or `rule out`, `reopen`) in Slack (#17): the decision is the
   * command itself, so no model interprets it. Every channel hears about it from the
   * outbox; a ref the list doesn't have, a decision already made, or a newer one made since the
   * message gets a reply in the thread.
   */
  private async decideFromSlack(seq: number, message: SlackMessage, command: SlackSuspectCommand): Promise<void> {
    const status = DECISION_STATUS[command.decision];
    const match = findSuspect(this.state.suspectedChanges, command.change);
    const already = match.ok && match.change.status === status;
    if (match.ok && !already && decidedAfter(match.change, message.at)) {
      const { change } = match;
      const now = { confirmed: "confirmed as a cause", ruled_out: "ruled out", suspected: "put back on the list" }[change.status];
      const by = change.status !== "suspected" && change.decidedBy ? ` by ${change.decidedBy}` : "";
      this.queueSlackReply(seq, message.threadTs, `A newer decision stands: ${change.ref} was ${now}${by} after this message.`);
      return;
    }
    const result = await this.slackTools(message, false, () => status).mark_suspect.execute(
      { change: command.change, status },
      SLACK_TOOL_OPTIONS,
    );
    if (!("ok" in result)) return;
    if (!result.ok) this.queueSlackReply(seq, message.threadTs, result.error);
    else if (already) this.queueSlackReply(seq, message.threadTs, result.message);
    else this.notice(result.message);
  }

  private async applySlackOperation(message: SlackMessage, operation: SlackOperation, heard: SlackHeard): Promise<void> {
    const tools = this.slackTools(message, false, undefined, heard.judge);
    const held = (result: ToolResult | AsyncIterable<ToolResult>) => {
      if ("ok" in result && !result.ok && result.awaiting) heard.held.push(result.awaiting);
    };
    switch (operation.type) {
      case "timeline":
        await tools.add_timeline_event.execute({ ...operation, at: operation.at ?? message.at }, SLACK_TOOL_OPTIONS);
        break;
      case "status": {
        // Only a status the message states (#53), or one the judge finds in it (#57), checked
        // before it counts as the latest report, so one it doesn't state can't shadow a Jira change
        // made before it.
        const { status } = operation;
        let outcome: JudgeOutcome = "apply";
        if (status !== "investigating" && !statusesStated(message.text, "").includes(status)) {
          if (this.state.status === status) break;
          outcome = await heard.judge({ tool: "set_status", change: pendingSummary({ tool: "set_status", input: { status, at: null } }) });
          if (outcome === "ask") break;
        }
        // A later web, Jira or Slack change wins over a delayed extraction.
        const time = parseTime(operation.at, new Date(message.at));
        if (!time.ok || this.state.status === "resolved" || time.value < this.state.startedAt) break;
        const at = Date.parse(time.value);
        // A held change isn't a report until someone confirms it, but it mustn't undo a newer one.
        if (outcome === "confirm" ? !this.newerThanReports("status", at) : !this.noteCurrentFieldChange("status", at)) break;
        held(await tools.set_status.execute(operation, SLACK_TOOL_OPTIONS));
        break;
      }
      case "severity": {
        const { severity } = operation;
        let outcome: JudgeOutcome = "apply";
        const stated = severitiesStated(message.text, "");
        if (!(stated.kind === "level" && stated.level === severity)) {
          // An unclear message, or beside a stated level another level it names (a change's old
          // level), ends here with no judge, as in set_severity (#13). A person who mentioned the
          // Guide still hears that it wasn't recorded.
          if (stated.kind === "unclear" || (stated.kind === "level" && severitiesNamed(message.text, "").includes(severity))) {
            if (this.state.severity !== severity) heard.asked.add(pendingSummary({ tool: "set_severity", input: { severity } }));
            break;
          }
          if (this.state.severity === severity) break;
          outcome = await heard.judge({ tool: "set_severity", change: pendingSummary({ tool: "set_severity", input: { severity } }) });
          if (outcome === "ask") break;
        }
        const at = Date.parse(message.at);
        if (outcome === "confirm" ? !this.newerThanReports("severity", at) : !this.noteCurrentFieldChange("severity", at)) break;
        held(await tools.set_severity.execute(operation, SLACK_TOOL_OPTIONS));
        break;
      }
      case "role":
        await tools.assign_role.execute(operation, SLACK_TOOL_OPTIONS);
        break;
      case "action_item":
        held(await tools.add_action_item.execute(operation, SLACK_TOOL_OPTIONS));
        break;
      case "impact":
        await tools.set_impact.execute(operation, SLACK_TOOL_OPTIONS);
        break;
      case "service":
        await tools.set_service.execute(operation, SLACK_TOOL_OPTIONS);
        break;
      case "suspect": {
        // A decision made after the message, on the web or by a Slack command, wins over a
        // delayed extraction. The tool checks that the message states this decision.
        const match = findSuspect(this.state.suspectedChanges, operation.change);
        if (match.ok && decidedAfter(match.change, message.at)) break;
        held(await tools.mark_suspect.execute(operation, SLACK_TOOL_OPTIONS));
        break;
      }
    }
  }

  private queueSlackReply(seq: number, threadTs: string, text: string, holdIds: string[] = []): void {
    const at = Date.now();
    const message: ChatMessage = {
      id: `slack-guide-${seq}`,
      role: "assistant",
      parts: [{ type: "text", text }],
      metadata: { source: "guide" },
    };
    const saved = this.ctx.storage.transactionSync(() => {
      const item = this.activity.append({ at: new Date(at).toISOString(), type: "message", source: "guide", message });
      if (item) {
        const rowId = this.outbox.add("slack", { type: "channel_reply", text, threadTs }, at);
        if (holdIds.length > 0) {
          const heldAnnouncements = [...this.state.heldAnnouncements, { threadTs, holdIds, rowId }];
          super.setState(pruneHeldAnnouncements({ ...this.state, heldAnnouncements }));
        }
      }
      return item;
    });
    if (saved) {
      this.events.send(activityEvent(saved));
      void this.keepAliveWhile(() => this.deliverOutbox());
    }
  }

  private async applyField(event: Extract<InboundEvent, { kind: "field" }>): Promise<boolean> {
    const current = this.state;
    // The record wins: a resolved incident stays resolved, and an older change doesn't undo a newer one.
    if (current.status === "resolved" && event.field !== "assignee") return false;
    if (!this.noteCurrentFieldChange(event.field, Date.parse(event.at))) return false;
    const label = this.channels().find((channel) => channel.id === event.channel)?.label ?? event.channel;
    const author = displayName(event.author);
    const where = `in ${label}${author ? ` by ${author}` : ""}`;
    const entry = (text: string): TimelineEntry => ({
      at: event.at,
      kind: "status",
      text,
      source: event.source,
      ...(author ? { author } : {}),
    });
    const withEntry = (incident: Incident, text: string) => withTimelineEntry(incident, entry(text));

    let next: Incident;
    if (event.field === "status") {
      if (event.value === current.status) return false;
      next =
        event.value === "resolved"
          ? withEntry({ ...current, status: "resolved", resolvedAt: event.at }, `Incident resolved ${where}.`)
          : withEntry(
              {
                ...current,
                status: event.value,
                ...(event.value === "monitoring" && !current.mitigatedAt ? { mitigatedAt: event.at } : {}),
              },
              `Status changed from ${current.status} to ${event.value} ${where}.`,
            );
    } else if (event.field === "severity") {
      if (event.value === current.severity) return false;
      const text = current.severity
        ? `Severity changed from ${current.severity} to ${event.value} ${where}.`
        : `Severity set to ${event.value} ${where}.`;
      next = withEntry({ ...current, severity: event.value }, text);
    } else {
      const previous = current.jiraAssignee;
      const assignee = event.value;
      if (previous !== undefined && previous?.accountId === assignee?.accountId && previous?.name === assignee?.name) return false;
      const text = assignee ? `Jira assignee set to ${assignee.name} ${where}.` : `Jira assignee cleared ${where}.`;
      next = withEntry({ ...current, jiraAssignee: assignee }, text);
    }
    await this.commit(keepNewerHolds(current, next, event.at), event.channel);
    return true;
  }

  /**
   * Whether a change at `at` is still the newest word on the field: newer than the record's last
   * change and than any report, even one that only repeated the value. A held change (#57) isn't a
   * report until someone confirms it, so this doesn't note the time.
   */
  private newerThanReports(field: InboundField, at: number): boolean {
    if (!Number.isFinite(at)) return false;
    return at >= Math.max(lastChangeAt(this.state, field) ?? -Infinity, this.fieldTimes.latest(field) ?? -Infinity);
  }

  /** Both channels report when a field was observed, even when its value already matched. */
  private noteCurrentFieldChange(field: InboundField, at: number): boolean {
    if (!Number.isFinite(at)) return false;
    const reported = this.fieldTimes.note(field, at);
    return at >= Math.max(lastChangeAt(this.state, field) ?? -Infinity, reported ?? -Infinity);
  }

  /** The link step: what provisioning made goes into the record, and each channel hears about the others. */
  channelsLinked(links: Partial<Incident["links"]>): void {
    this.setState({ ...this.state, links: { ...this.state.links, ...links } });
    void this.keepAliveWhile(() => this.deliverOutbox());
  }

  // ---- Opening and Workflows ----

  private async open(workspace: string, timeZone: string, description: string, origin: string): Promise<void> {
    // Opening is when a person reported the problem: that is when it was detected. Its start
    // (startedAt) begins at the same moment and moves earlier when a detection says "since 7:40".
    const now = new Date().toISOString();
    this.setState({ ...this.state, workspace, timeZone, startedAt: now, detectedAt: now });
    await this.startOpening(workspace, description, origin);
    await this.schedule(this.demo() ? MINUTE : 5 * MINUTE, "commanderCheck");
  }

  private async retryOpening(request: Request): Promise<Response> {
    const { opening, workspace, title } = this.state;
    if (opening.status !== "failed") return plainText("Only a failed setup can be retried.", 409);
    const first = this.activity.firstWebMessage();
    const description = first?.parts.filter(isTextUIPart).map((part) => part.text).join("\n").trim() || title;
    if (!workspace || !description) return plainText("The original incident report is unavailable.", 409);

    await this.startOpening(workspace, description, new URL(request.url).origin);
    return Response.json(this.snapshot(this.state), { status: 202 });
  }

  private startOpening(workspace: string, description: string, origin: string): Promise<void> {
    const webUrl = new URL(`/incidents/${encodeURIComponent(this.name)}`, origin).href;
    return this.startJob(OPEN_WORKFLOW, { incidentId: this.name, workspace, description, webUrl });
  }

  /** Starts a Workflow for this incident and tracks it in the record, so every browser sees it. */
  private async startJob(workflow: keyof typeof JOBS, params: Record<string, unknown>): Promise<void> {
    const key = JOBS[workflow];
    const steps =
      workflow === OPEN_WORKFLOW
        ? openingSteps(this.channels().flatMap((channel) => (channel.provision ? [{ name: channel.id, label: channel.provision.label }] : [])))
        : POSTMORTEM_STEPS;
    // Our own id, recorded first, so progress that arrives before runWorkflow returns still matches.
    const workflowId = crypto.randomUUID();
    this.setJob(key, { status: "running", workflowId, steps: pendingSteps(steps), error: undefined });
    try {
      await this.runWorkflow(workflow, params, { id: workflowId, agentBinding: "IncidentAgent" });
      if (key === "postmortem") this.notice("Writing the postmortem. Its steps show under Postmortem in the record.");
    } catch (error) {
      console.error(`starting ${workflow} failed`, error);
      this.setJob(key, { ...this.state[key], status: "failed", error: "The Workflow couldn't be started." });
      this.notice("The Workflow couldn't be started. Try again in a moment.", "warning");
    }
  }

  async onWorkflowProgress(workflowName: string, workflowId: string, progress: unknown): Promise<void> {
    const key = this.jobFor(workflowName, workflowId);
    if (!key || !isStepProgress(progress)) return;
    const job = this.state[key];
    this.setJob(key, {
      ...job,
      steps: job.steps.map((step) =>
        step.name === progress.step
          ? { name: step.name, label: step.label, status: progress.status, ...(progress.detail ? { detail: progress.detail } : {}) }
          : step,
      ),
    });
  }

  async onWorkflowComplete(workflowName: string, workflowId: string): Promise<void> {
    const key = this.jobFor(workflowName, workflowId);
    if (key) this.setJob(key, { ...this.state[key], status: "done" });
  }

  async onWorkflowError(workflowName: string, workflowId: string, rawError: string): Promise<void> {
    const key = this.jobFor(workflowName, workflowId);
    if (!key) return;
    const error = describeWorkflowError(rawError);
    const job = this.state[key];
    this.setJob(key, {
      ...job,
      status: "failed",
      error,
      steps: job.steps.map((step) =>
        step.status === "running" || (step.status === "failed" && step.detail === rawError)
          ? { ...step, status: "failed", detail: error }
          : step,
      ),
    });
    const what = key === "postmortem" ? "Writing the postmortem" : "Setting up the incident";
    this.notice(`${what} failed: ${error}`, "warning");
  }

  /**
   * Asks the Workflows engine how each running job really stands, and settles the record when a
   * run finished or failed without its callback arriving. Returns what the engine said.
   */
  private async reconcileJobs(): Promise<Record<JobKey, InstanceStatus["status"] | null>> {
    const report: Record<JobKey, InstanceStatus["status"] | null> = { opening: null, postmortem: null };
    for (const [workflow, key] of Object.entries(JOBS) as [keyof typeof JOBS, JobKey][]) {
      const job = this.state[key];
      if (!job.workflowId) continue;
      const { status, error } = await this.getWorkflowStatus(workflow, job.workflowId);
      report[key] = status;
      if (job.status !== "running") continue;
      if (status === "complete") await this.onWorkflowComplete(workflow, job.workflowId);
      if (status === "errored" || status === "terminated") {
        await this.onWorkflowError(workflow, job.workflowId, error?.message ?? `The run was ${status}.`);
      }
    }
    return report;
  }

  private jobFor(workflowName: string, workflowId: string): JobKey | null {
    const key = JOBS[workflowName as keyof typeof JOBS];
    if (!key) return null;
    // Ignore a run this record no longer tracks, such as a postmortem that was restarted.
    return this.state[key].workflowId === workflowId ? key : null;
  }

  private setJob(key: JobKey, job: Job): void {
    this.setState({ ...this.state, [key]: { ...this.state[key], ...job } });
  }

  // ---- Deletion (RPC from the Worker) ----

  /**
   * Stops everything this incident has running, so that destroy() can wipe it: Workflow runs,
   * reminders, and open browser streams, which are told the incident is gone. Returns the
   * workspace, or null if `workspace` doesn't match it: only the browser workspace that opened an
   * incident can delete it.
   */
  async prepareForDeletion(workspace: string | null): Promise<{ allowed: boolean; workspace?: string }> {
    const owner = this.state.workspace;
    if (owner && workspace !== owner) return { allowed: false };
    for (const key of Object.values(JOBS)) {
      const job = this.state[key];
      if (job.status === "running" && job.workflowId) {
        await this.terminateWorkflow(job.workflowId).catch((error) => console.warn("terminating a run failed", error));
      }
    }
    await this.cancelReminders();
    this.events.send({ event: "deleted", data: { id: this.name } });
    return { allowed: true, ...(owner ? { workspace: owner } : {}) };
  }

  // ---- Called by the Workflows (RPC) ----

  /** The record as it is now. */
  recordForWorkflow(): Incident {
    return this.state;
  }

  incidentRegistered(input: { number: number; title: string }): void {
    const first = this.state.number === 0;
    this.setState({ ...this.state, number: input.number, title: this.state.title || input.title });
    if (first) this.notice(`Opened INC-${input.number}: ${this.state.title}.`);
  }

  similarIncidentsFound(similar: SimilarIncident[]): void {
    const known = new Set(this.state.similarIncidents.map((past) => past.id));
    // Keep earlier matches and add new ones: a later search with more detail shouldn't drop them.
    const merged = [...this.state.similarIncidents, ...similar.filter((past) => !known.has(past.id))].slice(0, 5);
    this.setState({ ...this.state, similarIncidents: merged });
    const added = similar.filter((past) => !known.has(past.id));
    if (added.length === 0) return;
    const lines = added.slice(0, 3).map((match) => {
      const open = match.openActionItems.length;
      return `- **INC-${match.number}** ${match.title}${open ? ` (${open} open action item${open === 1 ? "" : "s"})` : ""}`;
    });
    this.notice(`This looks like incidents the team has had before:\n${lines.join("\n")}`);
  }

  /**
   * The opening's `changes` step (#17). The Workflow starts before the first chat turn has
   * recorded the service or a corrected start, so this waits for that turn (and any Slack batch),
   * up to 30 seconds, then looks once. The scan runs here, not in the Workflow: a Workflow step on
   * Workers Free gets 10 ms of CPU, and the agent's single-flight scan keeps this from racing the
   * scan the service change books.
   */
  async changesForOpening(): Promise<{ found: number; detail: string; skipped: boolean }> {
    const until = Date.now() + OPENING_SCAN_WAIT_MS;
    // A metrics check still running (one a new service booked) finishes first: its onset is the anchor.
    while ((this.replying || this.processingSlack || this.metricsRun) && Date.now() < until) {
      await sleep(OPENING_SCAN_POLL_MS);
    }
    const scan = await this.runChangeScan();
    if (scan.status !== "done") return { found: 0, detail: scan.detail, skipped: true };
    return { found: this.state.suspectedChanges.filter((change) => !change.outdated).length, detail: scan.detail, skipped: false };
  }

  /**
   * The opening's `signals` step (#19), like `changes`: waits up to 30 seconds for the first turn
   * (and any Slack batch), which may record the service and a corrected start, then makes one
   * check. The check runs here, not in the Workflow, for the same reasons as the change scan.
   */
  async signalsForOpening(): Promise<{ found: number; detail: string; skipped: boolean }> {
    const until = Date.now() + OPENING_SCAN_WAIT_MS;
    while ((this.replying || this.processingSlack) && Date.now() < until) {
      await sleep(OPENING_SCAN_POLL_MS);
    }
    const check = await this.runMetricsCheck("opening");
    if (!check || check.status !== "done") {
      return { found: 0, detail: check?.detail || "The Cloudflare metrics weren't read", skipped: true };
    }
    const found = this.state.signals.filter((signal) => signal.worker === check.worker).length;
    return { found, detail: metricsStepDetail(check, this.state.timeZone), skipped: false };
  }

  postmortemReady(input: { markdown: string; actionItems: ActionItem[] }): void {
    // Keep action items and their Jira keys recorded while the Workflow drafted from its snapshot.
    const actionItems = new Map([...input.actionItems, ...this.state.actionItems].map((item) => [item.id, item]));
    this.setState({
      ...this.state,
      actionItems: [...actionItems.values()],
      postmortem: { ...this.state.postmortem, markdown: input.markdown },
    });
    this.notice("The postmortem draft is ready, under Postmortem in the record.");
  }

  // ---- Reminders (the agent's scheduler) ----

  /**
   * Scheduled for the moment the next status update falls due. Raises the alert, which stays up
   * (one bar at the top of the page, no feed notices) until an update is posted, severity drops
   * or the incident resolves; commit() books the next due time when one of those happens.
   */
  async statusUpdateDue(payload: { due: string }): Promise<void> {
    const current = this.state;
    // A newer schedule replaced this one: an update went out, or severity changed.
    if (current.status === "resolved" || current.nextUpdateDue !== payload.due) return;
    if (!this.updateCadence(current) || current.alerts.statusUpdateDueSince) return;
    this.setState({ ...current, alerts: { ...current.alerts, statusUpdateDueSince: payload.due } });
  }

  /** Scheduled once, a few minutes after opening: raises an alert if nobody is running the incident. */
  async commanderCheck(): Promise<void> {
    const current = this.state;
    if (current.status === "resolved" || current.roles.commander || current.alerts.noCommanderSince) return;
    this.setState({ ...current, alerts: { ...current.alerts, noCommanderSince: new Date().toISOString() } });
  }

  // ---- Record changes ----

  /**
   * Writes a change from the chat or a channel, then does what the change requires: reminders, the
   * postmortem. `origin` is the channel it came from, if any (see setState).
   */
  private async commit(next: Incident, origin?: string): Promise<void> {
    const previous = this.state;
    // Held changes whose target has changed since are dropped (#57): confirming one would undo it.
    const pending = livePending(next);
    let updated = pending === next.pendingChanges ? next : { ...next, pendingChanges: pending };
    if (previous.pendingChanges.some(({ id }) => !pending.some((change) => change.id === id))) {
      updated = pruneHeldAnnouncements(updated);
    }

    if (updated.status === "resolved") {
      updated = { ...updated, nextUpdateDue: undefined, alerts: {} };
      this.setState(updated, origin);
      if (previous.status !== "resolved") {
        await this.cancelReminders();
        await this.startJob(POSTMORTEM_WORKFLOW, { incidentId: this.name });
      }
      return;
    }

    let alerts = { ...updated.alerts };
    if (updated.roles.commander) delete alerts.noCommanderSince;

    // Status updates: SEV1 and SEV2 only. A posted update (a `comms` timeline entry) clears an
    // overdue one and books the next; going up a severity can bring the due time forward.
    const cadence = this.updateCadence(updated);
    const updatePosted = countComms(updated) > countComms(previous);
    let nextUpdateDue = updated.nextUpdateDue;
    if (!cadence) {
      nextUpdateDue = undefined;
      delete alerts.statusUpdateDueSince;
    } else if (updatePosted || !nextUpdateDue) {
      nextUpdateDue = this.dueIn(cadence);
      delete alerts.statusUpdateDueSince;
    } else if (updated.severity !== previous.severity && !alerts.statusUpdateDueSince) {
      const sooner = this.dueIn(cadence);
      if (sooner < nextUpdateDue) nextUpdateDue = sooner;
    }
    const schedule = nextUpdateDue && nextUpdateDue !== previous.nextUpdateDue ? nextUpdateDue : null;
    updated = { ...updated, nextUpdateDue, alerts };

    this.setState(updated, origin);
    if (schedule) await this.schedule(new Date(schedule), "statusUpdateDue", { due: schedule });

    // Knowing the service (or a better description of the impact) can turn up past incidents the
    // first message didn't. Not awaited: the search shouldn't hold up the reply.
    if (updated.service !== previous.service || updated.impact !== previous.impact) {
      void this.refreshSimilar().catch((error) => console.warn("similar-incident search failed", error));
    }
  }

  /** Asks the workspace for past incidents like this one, now that the record knows more. */
  private async refreshSimilar(): Promise<void> {
    const { workspace, number } = this.state;
    // Until the opening Workflow has registered the incident, its `similar` step covers this.
    if (!workspace || number === 0) return;
    const record = this.state;
    const text = [
      record.title,
      record.impact,
      ...record.timeline.filter((entry) => entry.kind === "detection" || entry.kind === "finding").map((entry) => entry.text),
    ]
      .filter(Boolean)
      .join(". ");
    const team = await getAgentByName(this.env.TeamAgent, workspace);
    const found = await team.findSimilar({ id: this.name, text, ...(record.service ? { service: record.service } : {}) });
    const known = new Set(this.state.similarIncidents.map((past) => past.id));
    if (found.length > 0 && found.some((past) => !known.has(past.id))) this.similarIncidentsFound(found);
  }

  /** Seconds between status updates: 30 minutes for SEV1, 60 for SEV2, 1 in demo mode. */
  private updateCadence(incident: Incident): number | null {
    if (incident.severity !== "SEV1" && incident.severity !== "SEV2") return null;
    if (this.demo()) return MINUTE;
    return incident.severity === "SEV1" ? 30 * MINUTE : 60 * MINUTE;
  }

  private dueIn(seconds: number): string {
    return new Date(Date.now() + seconds * 1000).toISOString();
  }

  /**
   * Cancels the reminders, any booked look for recent changes and the metrics watch's next check:
   * on resolve, and before deletion.
   */
  private async cancelReminders(): Promise<void> {
    for (const schedule of this.getSchedules()) {
      if (CANCELLED_ON_RESOLVE.has(schedule.callback)) await this.cancelSchedule(schedule.id);
    }
  }

  private demo(): boolean {
    return this.env.DEMO_MODE === "true";
  }

  private snapshot(state: Incident): IncidentSnapshot {
    const {
      workspace: _workspace,
      responderRequests: _mentions,
      acknowledgedRoleRequests: _acknowledged,
      heldAnnouncements: _heldAnnouncements,
      ...record
    } = state;
    const responders = requestedResponders(state);
    return {
      agent: "IncidentAgent",
      id: this.name,
      state: record,
      channels: this.channelHealth(state),
      ...(responders.length > 0 ? { requestedResponders: responders } : {}),
    };
  }

  // ---- Activity feed ----

  /** Saves an item to the feed and sends it to every open browser. */
  private addActivity(item: NewActivity): ActivityItem | null {
    const saved = this.activity.append(item);
    if (saved) this.events.send(activityEvent(saved));
    return saved;
  }

  /** A line from the Guide in the feed that isn't a chat reply: reminders, milestones, failures. */
  private notice(text: string, tone: "info" | "warning" = "info"): void {
    this.addActivity({ at: new Date().toISOString(), type: "notice", source: "guide", tone, text });
  }
}

/** A Workflow's failure in words for the page; the raw error stays in the logs. */
function describeWorkflowError(error: string): string {
  if (/daily free allocation|neurons/i.test(error)) {
    return "this Cloudflare account has used up its free daily Workers AI allowance. It resets at midnight UTC.";
  }
  if (/Failed after \d+ attempts/i.test(error)) return "Workers AI kept failing, even after retries.";
  return error.length > 200 ? `${error.slice(0, 199)}…` : error;
}

/** A booked look for recent changes: whether it was asked for, and since when it has waited (ms). */
type ChangeScanPayload = { force: boolean; since: number };

/**
 * A failed look for recent changes, for the record. GitHubError and CloudflareError messages never
 * hold a token or a response body; a plan that reads only Cloudflare fails with the latter.
 */
function describeScanError(error: unknown): string {
  if (error instanceof GitHubError || error instanceof CloudflareError) return error.message.replace(/\.$/, "");
  return "The check for recent changes failed; ask the Guide to check again";
}

/** Why a metrics check was booked (#19). "asked" is query_metrics: the feed hears how it went. */
const METRICS_REASONS = ["opening", "changed", "watch", "asked", "restart"] as const;
type MetricsReason = (typeof METRICS_REASONS)[number];
/** A booked metrics check: why, and since when it has waited (ms). */
type MetricsCheckPayload = { reason: MetricsReason; since: number };

const CANCELLED_ON_RESOLVE = new Set(["statusUpdateDue", "commanderCheck", "changeScanDue", "metricsCheckDue"]);

/**
 * The start and reported start once the last metrics' onset is dropped (another Worker's, or no
 * Worker at all). A start that onset moved goes back to the reported one, and reportedStart is
 * cleared, so the start, the change scan's anchor and the postmortem stop using a different
 * service's onset, and a later onset can move the start (and set reportedStart) again. A start
 * a person set stays.
 */
function startWithoutOnset(incident: Incident): { startedAt: string; reportedStart?: string } {
  const last = incident.metrics;
  if (last?.onset && last.reportedStart && incident.startedAt === last.onset) return { startedAt: last.reportedStart };
  return { startedAt: incident.startedAt, ...(last?.reportedStart ? { reportedStart: last.reportedStart } : {}) };
}

/**
 * The record without a Worker's findings, once its onset is dropped (the service changed): its
 * signals, and the timeline findings they wrote (the same minute, with text the signal's summary
 * starts with: the summary less its advice), so the record, the prompts and the postmortem don't
 * keep one service's onset for another. A later read of that Worker posts them again.
 */
function withoutWorkerFindings(incident: Incident, worker: string | undefined): Pick<Incident, "signals" | "timeline"> {
  const dropped = worker ? incident.signals.filter((signal) => signal.worker === worker) : [];
  if (!dropped.length) return { signals: incident.signals, timeline: incident.timeline };
  const wrote = (entry: TimelineEntry) =>
    entry.source === "cloudflare" && entry.kind === "finding" &&
    dropped.some((signal) => signal.at === entry.at && signal.summary.startsWith(entry.text));
  return {
    signals: incident.signals.filter((signal) => signal.worker !== worker),
    timeline: incident.timeline.filter((entry) => !wrote(entry)),
  };
}

/**
 * The record once its last metrics no longer apply (the service, or the Worker it maps to,
 * changed): the check is skipped with `detail`, and the last Worker's onset, versions, phase,
 * impact and findings go (withoutWorkerFindings), with a start that onset moved back at the
 * reported one (startWithoutOnset). The count of checks and the simulated fault's anchor stay.
 */
function withoutWorkerMetrics(incident: Incident, detail: string): Incident {
  const last = incident.metrics;
  const { startedAt, reportedStart } = startWithoutOnset(incident);
  const metrics: MetricsCheck = {
    status: "skipped",
    at: new Date().toISOString(),
    detail,
    checks: last?.checks ?? 0,
    ...(reportedStart ? { reportedStart } : {}),
    ...(last?.simulatedFaultAt ? { simulatedFaultAt: last.simulatedFaultAt } : {}),
  };
  return { ...incident, ...withoutWorkerFindings(incident, last?.worker), startedAt, metrics, impactMetrics: undefined };
}

/**
 * What a read depends on beyond its inputs: the status and the stated mitigation decide whether
 * it looks for a rollback (and, simulated, where the rollback falls).
 */
function metricsRepeatKey(target: CloudflareTarget, incident: Incident): string {
  return JSON.stringify([metricsInputs(target, incident), incident.status, incident.mitigatedAt ?? null]);
}

/** A failed metrics check, for the record. CloudflareError messages never hold the token or a response body. */
function describeMetricsError(error: unknown): string {
  if (error instanceof CloudflareError) return `Couldn't read the Cloudflare metrics: ${error.message.replace(/\.$/, "")}`;
  return "Couldn't read the Cloudflare metrics; ask the Guide to check again";
}

/** The opening's `signals` step in a line, from what the check found. */
function metricsStepDetail(metrics: MetricsCheck, timeZone?: string): string {
  const worker = `${metrics.worker ?? "the Worker"}${metrics.simulated ? " (simulated)" : ""}`;
  switch (metrics.phase) {
    case "elevated":
      return metrics.onset ? `Errors on ${worker} rose at ${clock(metrics.onset, timeZone)}` : `Errors on ${worker} are elevated`;
    case "recovered":
      return metrics.recoveredAt ? `Errors on ${worker} are back at baseline since ${clock(metrics.recoveredAt, timeZone)}` : `Errors on ${worker} recovered`;
    case "already_elevated":
      return `Errors on ${worker} were already elevated at the start of the read`;
    case "rising":
      return metrics.risingSince ? `Errors on ${worker} rising since ${clock(metrics.risingSince, timeZone)}; confirming` : `Errors on ${worker} rising; confirming`;
    case undefined:
      return `Reading ${worker}; the reported minutes aren't in yet`;
    default:
      return `No sustained error spike on ${worker}`;
  }
}

/** A finding's identity, as channel delivery (signal_found) and the reducer key it. */
function signalKey(signal: Signal): string {
  return JSON.stringify([signal.kind, signal.at, signal.worker]);
}

function cap(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** find_recent_changes' answer from a recent scan: the listed changes by ref, within MAX_CHANGES_ANSWER. */
function changesAnswer(list: readonly SuspectedChange[], detail: string): string {
  const shown = orderForDisplay(list).filter((change) => !change.outdated);
  if (shown.length === 0) return `Checked in the last 2 minutes: ${detail}.`.slice(0, MAX_CHANGES_ANSWER);
  const head = "Checked in the last 2 minutes. Changes worth a look (leads to check, not causes): ";
  const tail = ". They're listed under Changes worth a look.";
  const items = shown.map((change) => {
    const title = change.title.length > 80 ? `${change.title.slice(0, 79)}…` : change.title;
    return `${change.ref} "${title}" (${STATUS_LABELS[change.status].toLowerCase()})`;
  });
  let body = "";
  let count = 0;
  for (const item of items) {
    const next = body ? `${body}; ${item}` : item;
    // Room for "; and 10 more".
    if (head.length + next.length + tail.length + 14 > MAX_CHANGES_ANSWER) break;
    body = next;
    count += 1;
  }
  const more = items.length - count;
  return `${head}${body || "see the record"}${more > 0 ? `; and ${more} more` : ""}${tail}`.slice(0, MAX_CHANGES_ANSWER);
}

/** A channel's feed badge: its own name when the feed knows it. */
function asSource(channel: string): Source {
  return (SOURCES as readonly string[]).includes(channel) ? (channel as Source) : "guide";
}

function isSlackResolve(message: SlackMessage): boolean {
  return message.mentioned && /^resolve(?: (?:this|the) incident)?[.!]?$/i.test(message.text);
}

/**
 * `@Incident Guide confirm` or `dismiss`, alone, in the thread of a change held for confirmation
 * (#57). With a ref after it, `confirm` is the command on a change worth a look instead.
 */
function slackPendingCommand(message: SlackMessage): "confirm" | "dismiss" | null {
  if (!message.mentioned) return null;
  const match = /^(confirm|dismiss)(?: (?:it|this|that))?[.!]?$/i.exec(message.text.trim());
  return match ? (match[1]!.toLowerCase() as "confirm" | "dismiss") : null;
}

/** One Slack message's judge (#57), and what it held or refused, for the reply in its thread. */
type SlackHeard = {
  judge: (ask: JudgeAsk) => Promise<JudgeOutcome>;
  /** Changes held for confirmation, which may be replaced later in the batch. */
  held: { id: string; summary: string }[];
  /** Changes the judge, or the severity rules without it, found the message doesn't state. */
  asked: Set<string>;
};

/** Runs a held change's own tool (#57), with the input it was held with. */
async function runHeld(tools: ReturnType<typeof recordTools>, entry: PendingChange): Promise<ToolResult> {
  const options = { toolCallId: `pending-${entry.id}`, messages: [], context: {} };
  const result =
    entry.tool === "set_severity"
      ? await tools.set_severity.execute(entry.input, options)
      : entry.tool === "set_status"
        ? await tools.set_status.execute(entry.input, options)
        : entry.tool === "add_action_item"
          ? await tools.add_action_item.execute(entry.input, options)
          : entry.tool === "mark_suspect"
            ? await tools.mark_suspect.execute({ change: entry.input.url, status: entry.input.status }, options)
            : await tools.resolve_incident.execute(entry.input, options);
  return "ok" in result ? result : { ok: false, error: "The change couldn't be made." };
}

type SlackSuspectCommand = { decision: SuspectDecision; change: string };

const SLACK_SUSPECT_COMMAND = /^(confirm|rule\s+out|reopen)\s+(.{1,80}?)(?:\s+as\s+(?:a|the)\s+cause)?[.!]?$/i;

/** What a command can name: a ref ("PR #48", "#48", "commit 3f9a2c1", "v1.8.0"), maybe after its repository. */
const SLACK_COMMAND_REF =
  /^(?:[\w.-]+\/[\w.-]+\s+)?(?:(?:pr|pull request|pull)\s*#?\s*\d+|#?\d+|(?:(?:commit|deploy|sha)\s+)?[0-9a-f]{7,40}|(?:release|tag)\s+\S+|v\d+(?:\.\d+)+)$/i;

/**
 * `@Incident Guide confirm PR #48`, `rule out commit 3f9a2c1` or `reopen PR #48` (#17), handled
 * like the resolve command, without extraction. It must name a listed change, or at least look
 * like a ref ("confirm PR 99" gets a reply listing the refs); anything else ("confirm checkout is
 * back") is an ordinary message.
 */
function slackSuspectCommand(message: SlackMessage, listed: readonly SuspectedChange[]): SlackSuspectCommand | null {
  if (!message.mentioned) return null;
  const match = SLACK_SUSPECT_COMMAND.exec(message.text.trim());
  if (!match) return null;
  const verb = match[1]!.toLowerCase();
  const change = match[2]!.trim();
  if (!SLACK_COMMAND_REF.test(change) && !findSuspect(listed, change).ok) return null;
  return { decision: verb === "confirm" ? "confirm" : verb === "reopen" ? "reopen" : "rule_out", change };
}

/** When the record last changed a field, from its timeline (ms), so an older change from a channel loses. */
type InboundField = Extract<InboundEvent, { kind: "field" }>["field"];

const FIELD_CHANGE_TEXT: Record<InboundField, RegExp> = {
  status: /^(Status changed|Incident resolved)/,
  severity: /^Severity/,
  assignee: /^Jira assignee/,
};

function lastChangeAt(incident: Incident, field: InboundField): number | undefined {
  const pattern = FIELD_CHANGE_TEXT[field];
  const times = incident.timeline
    .filter((entry) => entry.kind === "status" && pattern.test(entry.text))
    .map((entry) => Date.parse(entry.at))
    .filter((time) => Number.isFinite(time));
  return times.length > 0 ? Math.max(...times) : undefined;
}

function withTimelineEntry(incident: Incident, entry: TimelineEntry): Incident {
  const timeline = [...incident.timeline, entry].sort((a, b) => a.at.localeCompare(b.at));
  return { ...incident, timeline };
}

function activityEvent(item: ActivityItem): ServerEvent {
  return { event: "activity", data: item, id: item.seq };
}

/** Shows the model who wrote each message, e.g. "[Priya] I'm IC", so roles go to the right person. */
function withAuthorPrefix(message: ChatMessage): ChatMessage {
  const author = message.metadata?.author;
  if (message.role !== "user" || !author) return message;
  const first = message.parts.findIndex(isTextUIPart);
  if (first < 0) return message;
  return {
    ...message,
    parts: message.parts.map((part, index) =>
      index === first && isTextUIPart(part) ? { ...part, text: `[${author}] ${part.text}` } : part,
    ),
  };
}

function isToolInputError(error: unknown): boolean {
  return InvalidToolInputError.isInstance(error) || NoSuchToolError.isInstance(error);
}

async function drain(stream: ReadableStream<unknown>): Promise<void> {
  const reader = stream.getReader();
  try {
    while (!(await reader.read()).done) {
      // Reading is the point: it lets the reply run to the end.
    }
  } catch (error) {
    console.warn("chat reply stream failed", error);
  } finally {
    reader.releaseLock();
  }
}

function countComms(incident: Incident): number {
  return incident.timeline.filter((entry) => entry.kind === "comms").length;
}

function isStepProgress(value: unknown): value is StepProgress {
  if (typeof value !== "object" || value === null) return false;
  const { step, status } = value as Record<string, unknown>;
  return typeof step === "string" && ["running", "done", "skipped", "failed"].includes(status as string);
}

/** An unguessable id the browser keeps; there is no sign-in (see "Scope" in docs/DESIGN.md). */
function safeWorkspace(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : "default";
}

/** The part of the path after /agents/incident-agent/:id, without slashes: "", "chat" or "events". */
function subPath(request: Request): string {
  return new URL(request.url).pathname.split("/").slice(4).filter(Boolean).join("/");
}

async function readJson(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return { ok: false, status: 413, error: "The conversation is too long to send." };
  const text = await request.text();
  if (text.length > maxBytes) return { ok: false, status: 413, error: "The conversation is too long to send." };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: "The chat request wasn't valid JSON." };
  }
}

function plainText(message: string, status: number): Response {
  return new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

function methodNotAllowed(allow: string): Response {
  return new Response("Method not allowed", { status: 405, headers: { allow } });
}
