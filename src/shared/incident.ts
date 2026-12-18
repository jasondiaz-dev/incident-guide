/**
 * The incident record: the IncidentAgent's state, and what the web app shows.
 * Shared by the Worker and the client. See "Data model" in docs/DESIGN.md.
 */
import type { UIMessage } from "ai";
import type { PendingChange } from "./pending";

export const MAX_MESSAGE_CHARS = 4000;

export const SOURCES = ["web", "slack", "jira", "github", "cloudflare", "guide"] as const;
export type Source = (typeof SOURCES)[number];

export const SEVERITIES = ["SEV1", "SEV2", "SEV3"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** What each severity level means. The chat prompt and set_severity's description quote this one rubric. */
export const SEVERITY_RUBRIC: Readonly<Record<Severity, string>> = {
  SEV1: "most customers affected or data at risk",
  SEV2: "a key feature broken for many customers",
  SEV3: "limited impact or a workaround exists",
};

/** The rubric on one line, with no final period: "SEV1: ...; SEV2: ...; SEV3: ...". */
export const SEVERITY_RUBRIC_LINE: string = SEVERITIES.map((level) => `${level}: ${SEVERITY_RUBRIC[level]}`).join("; ");

export const STATUSES = ["investigating", "identified", "monitoring", "resolved"] as const;
export type Status = (typeof STATUSES)[number];

export const ROLES = ["commander", "comms", "ops"] as const;
export type Role = (typeof ROLES)[number];

export const TIMELINE_KINDS = ["detection", "finding", "action", "comms", "status", "comment"] as const;
export type TimelineKind = (typeof TIMELINE_KINDS)[number];

export type TimelineEntry = {
  at: string;
  kind: TimelineKind;
  text: string;
  source: Source;
  author?: string;
};

/** What a Cloudflare metrics finding says (#19). One signal per finding; see src/worker/signals. */
export const SIGNAL_KINDS = ["onset", "already_elevated", "no_spike", "recovery", "relapse", "steady"] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];

/** A link shown with a signal, e.g. { label: "Logs", url: "https://dash.cloudflare.com/..." }. */
export type SignalLink = { label: string; url: string };

/**
 * A finding from the Cloudflare metrics, written by code with its numbers (#19). Kept newest last,
 * at most 20; a new one is posted once to the feed and the channels (signal_found).
 */
export type Signal = {
  /** The minute it is about, e.g. the onset or the recovery (ISO). */
  at: string;
  /** What was measured, e.g. "error rate". */
  metric: string;
  /** The measured value at `at`, e.g. the error rate as a fraction (0.182). */
  value: number;
  /** The baseline it is compared with, in the same unit. */
  baseline: number;
  /** One or two sentences with the numbers, absolute times and the Worker's name. */
  summary: string;
  /** The Worker's metrics page (best effort), or the fixture file when simulated. */
  dashboardUrl: string;
  kind: SignalKind;
  /** More places to look, such as Logs and Deployments; https only. */
  links?: SignalLink[];
  /** The Worker's script name, e.g. "acme-checkout". */
  worker?: string;
  /** From the recorded stand-in, not a real account. */
  simulated?: true;
};

/**
 * The live state of the metrics watch (#19): the last check, and what the error rate is doing.
 * Code changes the status never: a recovery only suggests Monitoring or Resolved.
 */
export type MetricsCheck = {
  status: "running" | "done" | "skipped" | "failed";
  at: string;
  /** One line for the record panel's status line. */
  detail: string;
  /** What the check looked at (source, Worker, window), so a repeat is skipped or a finding isn't posted twice. */
  inputs?: string;
  worker?: string;
  simulated?: true;
  /** Where the per-minute series came from: GraphQL Workers analytics, or Workers Logs as the fallback. */
  source?: "metrics" | "logs";
  /**
   * "rising": errors rose in the last minutes read, too few to call it an onset yet. Unset when the
   * read hasn't yet reached RUN_MIN minutes past the reported start, so there is nothing to call.
   */
  phase?: "none" | "rising" | "elevated" | "recovered" | "already_elevated";
  /** While the phase is rising: the first elevated minute. */
  risingSince?: string;
  /** The first minute of the first run of elevated minutes (ISO). */
  onset?: string;
  /** Failed requests over requests before the onset, as a fraction. */
  baselineRate?: number;
  /** The baseline's median requests a minute, for the recovery's traffic floor. */
  baselineRequestsPerMin?: number;
  peakRate?: number;
  peakAt?: string;
  currentRate?: number;
  /** The first minute of the run of minutes back at baseline. People's mitigatedAt is separate. */
  recoveredAt?: string;
  /** When the "steady" finding suggested Resolved: once per recovery, and a relapse withdraws it. */
  steadySuggestedAt?: string;
  relapses?: number;
  /** The start as reported, kept the first time the onset moved startedAt earlier. */
  reportedStart?: string;
  /**
   * The simulated fault's start, anchored once: set when the first simulated check starts (from
   * simulatedFaultAt in src/worker/signals/simulated.ts) and kept by every later read, so moving
   * startedAt to the onset doesn't move the fault.
   */
  simulatedFaultAt?: string;
  /** The paths with the most failed requests, at most 3. */
  topPaths?: { path: string; requests: number; failed: number }[];
  /** Requests and failures by Worker version, at most 5; read by the change ranking's version factor. */
  versions?: { id: string; number?: number; requests: number; failed: number }[];
  /** Checks made for this incident; the watch stops at a cap. */
  checks: number;
  /**
   * The count of checks when the move to monitoring restarted a watch that had reached its cap: the
   * cap then counts from here, so the watch can see the recovery hold.
   */
  capFrom?: number;
};

/**
 * The impact computed from the Cloudflare metrics over [onset, recoveredAt ?? resolvedAt ?? end),
 * as code counted it. The model quotes these numbers and never computes others.
 */
export type ImpactMetrics = {
  failedRequests: number;
  /** failedRequests ÷ requests × 100, rounded to 1 decimal. */
  percentAffected: number;
  /** Whole minutes in the window. */
  minutes: number;
  requests: number;
  from: string;
  to: string;
  source: "metrics" | "logs";
  worker: string;
  simulated?: true;
  /** Either source said its numbers were sampled, so they are estimates. */
  sampled?: true;
  /**
   * Only part of the window could be read (the call budget, the deadline, the data's retention),
   * so the count stops at `to`, before the window's planned end.
   */
  partial?: true;
};

export const SUSPECT_STATUSES = ["suspected", "confirmed", "ruled_out"] as const;
export type SuspectStatus = (typeof SUSPECT_STATUSES)[number];

/** How surely a change worth a look is the cause (#63), computed in code and shown as words, never a number. */
export type SuspectConfidence = "high" | "medium" | "low";

/**
 * A recent change worth a look (#17). Identified by its url; people and the Guide name it by its
 * `ref`. A person decides whether it was a cause (see src/shared/suspects.ts).
 */
export type SuspectedChange = {
  source: "github" | "cloudflare";
  /** The repository, e.g. "acme/checkout". */
  where: string;
  kind: "pr" | "commit" | "release" | "deploy" | "config";
  /** How people name it, computed by code: "PR #48", "commit 3f9a2c1", "v1.8.0" or "deploy 3f9a2c1". */
  ref: string;
  title: string;
  url: string;
  /** When it landed: the production deploy when there was one, otherwise the merge, commit or release. */
  at: string;
  /** Code's ranking score, 0 to 1. Never shown: it would read as a probability. */
  score: number;
  /** One line on why it's worth a look; never claims it was the cause. */
  reason: string;
  status: SuspectStatus;
  /** Who confirmed or ruled it out, when they gave a name. */
  decidedBy?: string;
  /** When a person last decided on it: confirmed it, ruled it out or put it back on the list. */
  decidedAt?: string;
  /** Found in the recorded stand-in history, not a real repository. */
  simulated?: true;
  /** A later complete scan no longer found it (the start moved, say): shown muted, left out of prompts. */
  outdated?: true;
  /**
   * Other urls the same change goes by: a Cloudflare deployment's, once folded into the GitHub
   * change it shipped (#19). A scan that finds it under either url finds this entry, and a
   * decision or a lookup by either url names it (src/shared/suspects.ts).
   */
  aliases?: string[];
  /** How surely it is the cause (#63); unset on records from before #63. Only a person's decision settles it. */
  confidence?: SuspectConfidence;
  /** One line of what the level rests on, computed in code. */
  evidence?: string;
  /** The change's GitHub link: its own, or the commit link of a Cloudflare deploy when its repository is certain. */
  commitUrl?: string;
  /** What to do about it, computed in code: "Revert PR #48", or a rollback to the version live before it. */
  suggestedFix?: string;
};

/** The last look for recent changes, for the record panel's status line. */
export type ChangeScan = {
  status: "running" | "done" | "skipped" | "failed";
  at: string;
  detail: string;
  /** What the scan looked at (source, service, start, window, repositories), so a repeat is skipped. */
  inputs?: string;
  /** The repositories checked; never the token. */
  repositories?: string[];
  /** GitHub's part was the recorded stand-in. */
  githubSimulated?: true;
  /** Cloudflare's part (the Worker's deployments and audit log) was the recorded stand-in (#19). */
  cloudflareSimulated?: true;
  /** Records from before githubSimulated: GitHub's stand-in. */
  simulated?: true;
};

export type ActionItem = {
  id: string;
  text: string;
  owner?: string;
  done: boolean;
  jiraKey?: string;
};

/** One step of a Workflow run, as the web app shows it. */
export type JobStep = {
  name: string;
  label: string;
  status: "pending" | "running" | "done" | "skipped" | "failed";
  detail?: string;
};

/** A Workflow run the agent started, and where it has got to. */
export type Job = {
  status: "none" | "running" | "done" | "failed";
  workflowId?: string;
  steps: JobStep[];
  error?: string;
};

export type SimilarIncident = {
  id: string;
  number: number;
  title: string;
  resolvedAt?: string;
  summary?: string;
  openActionItems: string[];
};

/**
 * What needs someone's attention right now, shown as one bar at the top of the incident page.
 * Each is set while it applies and cleared the moment it doesn't; nothing is posted to the feed.
 */
export type Alerts = {
  /** A status update is due: when it fell due. Cleared when one is posted, severity drops, or it resolves. */
  statusUpdateDueSince?: string;
  /** Nobody is incident commander: since when the Guide started asking. Cleared once someone is. */
  noCommanderSince?: string;
};

/** A role waiting for the person named to confirm it. */
export type ProposedRole = { person: string; at: string };

export type JiraAssignee = { accountId: string; name: string };

export type Incident = {
  id: string;
  /** The TeamAgent this incident belongs to; set when it opens. */
  workspace?: string;
  /** IANA time zone of the person who opened it, for times in the postmortem. */
  timeZone?: string;
  /** Per-workspace sequence: INC-42, #inc-42-... (0 until the TeamAgent assigns one). */
  number: number;
  title: string;
  /** Drives the GitHub and Cloudflare lookups. */
  service?: string;
  severity: Severity | null;
  status: Status;
  /** ISO time; moved to the metric onset when that is earlier (metrics.reportedStart keeps the stated one). */
  startedAt: string;
  /** When a person or alert first noticed. */
  detectedAt?: string;
  /**
   * When a fix or rollback took effect, as people stated it (status first moved to monitoring).
   * The metric recovery is separate: metrics.recoveredAt.
   */
  mitigatedAt?: string;
  resolvedAt?: string;
  /** Who holds each role. Since #37, a holder is only recorded once they confirm it themselves. */
  roles: Partial<Record<Role, string>>;
  /** The Jira ticket's assignee, once observed. Null means Jira left the ticket unassigned. */
  jiraAssignee?: JiraAssignee | null;
  /** Someone the Guide was told holds a role, waiting for them to confirm it (see src/shared/roles.ts). */
  proposedRoles: Partial<Record<Role, ProposedRole>>;
  /** People who rejected a role, so the Guide doesn't propose them for it again. */
  declinedRoles: Partial<Record<Role, string[]>>;
  /** Changes the judge thinks were probably stated, waiting for a person to confirm them (#57; src/shared/pending.ts). */
  pendingChanges: PendingChange[];
  /** Slack replies announcing holds (#57). A reply counts from its posted timestamp. */
  heldAnnouncements: { threadTs: string; holdIds: string[]; rowId: number; postedTs?: string }[];
  /** People mentioned in web chat who have yet to open the incident. */
  responderRequests?: string[];
  /** Role proposals whose recipients opened the incident, but have yet to accept or decline. */
  acknowledgedRoleRequests?: Partial<Record<Role, ProposedRole>>;
  /** In words. */
  impact?: string;
  /** Computed from Cloudflare data. */
  impactMetrics?: ImpactMetrics;
  links: { slackChannelId?: string; slackUrl?: string; jiraKey?: string; jiraUrl?: string };
  timeline: TimelineEntry[];
  signals: Signal[];
  /** The metrics watch (#19); unset until the first check. */
  metrics?: MetricsCheck;
  suspectedChanges: SuspectedChange[];
  /** The last look for recent changes; unset until the first one. */
  changeScan?: ChangeScan;
  actionItems: ActionItem[];
  similarIncidents: SimilarIncident[];
  /** When the next status update is due (SEV1 and SEV2 only). */
  nextUpdateDue?: string;
  alerts: Alerts;
  /** IncidentOpenWorkflow: provisioning across systems. */
  opening: Job;
  /** PostmortemWorkflow, and the draft it produced. */
  postmortem: Job & { markdown?: string };
};

/**
 * A service's short name as the record keeps it: "Checkout API" becomes "checkout-api". Null when
 * it isn't a short name of letters, digits, dots and dashes. The GitHub repository map's keys go
 * through it too, so they match what set_service stored.
 */
export function normalizeService(raw: string): string | null {
  const name = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return /^[a-z0-9][a-z0-9.-]{0,62}$/.test(name) ? name : null;
}

/**
 * IncidentOpenWorkflow's steps, in order: registering the incident, then one step per channel
 * that provisions something (named by the channel, e.g. "jira" and "slack", from the channel
 * registry in src/worker/channels), then linking them and the first looks.
 */
export function openingSteps(channels: readonly { name: string; label: string }[]): { name: string; label: string }[] {
  return [
    { name: "record", label: "Register the incident" },
    ...channels,
    { name: "link", label: "Link the channels and the web view" },
    { name: "signals", label: "First look at the Cloudflare metrics" },
    { name: "changes", label: "Recent changes in GitHub and Cloudflare" },
    { name: "similar", label: "Similar past incidents" },
  ];
}

/** PostmortemWorkflow's steps, in order. */
export const POSTMORTEM_STEPS = [
  { name: "snapshot", label: "Freeze the record" },
  { name: "timeline", label: "Timeline and response times" },
  { name: "analysis", label: "Impact and causes" },
  { name: "actions", label: "Action items" },
  { name: "assemble", label: "Assemble the document" },
  { name: "publish", label: "Publish" },
] as const;

export type PostmortemStepName = (typeof POSTMORTEM_STEPS)[number]["name"];

export function pendingSteps(steps: readonly { name: string; label: string }[]): JobStep[] {
  return steps.map(({ name, label }) => ({ name, label, status: "pending" }));
}

export function blankIncident(id: string, now: Date = new Date()): Incident {
  return {
    id,
    number: 0,
    title: "",
    severity: null,
    status: "investigating",
    startedAt: now.toISOString(),
    roles: {},
    proposedRoles: {},
    declinedRoles: {},
    pendingChanges: [],
    heldAnnouncements: [],
    links: {},
    timeline: [],
    signals: [],
    suspectedChanges: [],
    actionItems: [],
    similarIncidents: [],
    alerts: {},
    opening: { status: "none", steps: [] },
    postmortem: { status: "none", steps: [] },
  };
}

/**
 * A stored record brought up to the current shape: fields added since it was saved get their
 * defaults, and fields that were removed are dropped.
 */
export function upgradeIncident(stored: Incident): Incident {
  const { reminder: _removed, ...rest } = stored as Incident & { reminder?: unknown };
  return {
    ...blankIncident(stored.id, new Date(stored.startedAt)),
    ...rest,
    alerts: stored.alerts ?? {},
    pendingChanges: stored.pendingChanges ?? [],
    heldAnnouncements: stored.heldAnnouncements ?? [],
  };
}

/** Who wrote a chat message; carried in the message's metadata. */
export type MessageMeta = { author?: string; source?: Source };

/** A chat message as the AI SDK's chat hook holds it. */
export type ChatMessage = UIMessage<MessageMeta>;

/**
 * One entry in an incident's activity feed: chat from the web (and later Slack), the Guide's
 * replies, and notices such as reminders. `seq` orders the feed and is the SSE event id.
 */
export type ActivityItem =
  | { seq: number; at: string; type: "message"; source: Source; author?: string; message: ChatMessage }
  | {
      seq: number;
      at: string;
      type: "notice";
      source: Source;
      tone: "info" | "warning";
      text: string;
      /** Posted by a simulated channel (#14): what Slack or Jira would have received. */
      simulated?: boolean;
    };

/** Progress a Workflow reports to its agent. */
export type StepProgress = {
  step: string;
  status: "running" | "done" | "skipped" | "failed";
  detail?: string;
};

/**
 * Live updates on GET /agents/incident-agent/:id/events:
 * - `record`: the whole record, on connect and after every change (no SSE id).
 * - `activity`: one ActivityItem, with its `seq` as the SSE id. On connect, the stream replays
 *   the items after `Last-Event-ID` (or `?after=`), or the latest ones for a new page.
 */
export type RecordEvent = IncidentSnapshot;
export type ActivityEvent = ActivityItem;

/**
 * How one of the incident's channels (Slack, Jira, ...) is keeping up (#14). The page shows
 * "Jira out of sync" with a Retry button when one is parked.
 */
export type ChannelHealth = {
  id: string;
  label: string;
  /** A stand-in for a channel that isn't connected: its posts show in the activity feed. */
  simulated: boolean;
  /** Updates not delivered yet. */
  waiting: number;
  /** Delivery stopped after repeated failures, until someone presses Retry. */
  parked: boolean;
  lastError?: string;
};

/** The requesting browser's membership result for one incident channel. */
export type PortalMembership = {
  id: string;
  label: string;
  status: "pending" | "joined" | "account_not_found" | "failed";
};

/** What GET /agents/incident-agent/:id returns. */
export type IncidentSnapshot = {
  agent: "IncidentAgent";
  id: string;
  state: Omit<Incident, "workspace" | "responderRequests" | "acknowledgedRoleRequests" | "heldAnnouncements">;
  channels: ChannelHealth[];
  requestedResponders?: string[];
};
