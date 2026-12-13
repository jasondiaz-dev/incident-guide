import type { Incident, Signal, Status } from "../../shared/incident";
import { changeLanded, escapeMarkdown, httpsUrl } from "../../shared/suspects";
import type { Breakdown, ImpactResult, MissingPart, OnsetFound, OnsetResult, RawSignalsRead } from "./types";

export type SummaryContext = {
  worker: string;
  timeZone?: string;
  source: "metrics" | "logs";
  simulated: boolean;
};

const count = new Intl.NumberFormat("en-US", { maximumFractionDigits: 20 });

/** A positive rate below a tenth of a percent still shows as nonzero. */
export function percent(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return "0.0%";
  return rate < 0.001 ? "<0.1%" : `${(rate * 100).toFixed(1)}%`;
}

/** Use the same local time and zone abbreviation as the change findings. */
export function clock(iso: string, timeZone?: string): string {
  return changeLanded({ kind: "deploy", at: iso }, timeZone).split(" ").slice(2).join(" ");
}

function sourceLabel(context: Pick<SummaryContext, "source" | "simulated">): string {
  const source = context.source === "logs" ? "Workers Logs" : "Workers metrics";
  return context.simulated ? `${source}, simulated` : source;
}

function windowText({ from, to }: { from: string; to: string }, timeZone?: string): string {
  return `${clock(from, timeZone)} to ${clock(to, timeZone)}`;
}

function share(rate: number): string {
  return percent(rate).replace(/\.0%$/, "%");
}

/** The measured impact in one sentence, as the findings, query_metrics and the postmortem's analysis give it. */
export function impactText(impact: ImpactResult): string {
  return `${count.format(impact.failedRequests)} of ${count.format(impact.requests)} requests failed (${impact.percentAffected.toFixed(1)}%) over ${impact.minutes} min.`;
}

function times(n: number): string {
  return n === 1 ? "once" : `${count.format(n)} times`;
}

/**
 * Where the failures are, in whole sentences. While errors are elevated the window stays open
 * ("Elevated since 13:34 PST (read through 13:46 PST)"): its end is only where the read stopped.
 * A closed range needs the recovery. Both start at the onset (`since`), not at the breakdown's
 * window, which can start well before it (the whole read, when only Workers Logs saw the 5xx) and
 * runs to the end of the read, past a recovery the same read found. The path and version shares
 * are over the breakdown's window, so when it differs from the failures' the text gives it too:
 * healthy minutes after a rollback lower a path's share, and failures before the onset count.
 */
function scopeText(breakdown: Breakdown, since: string, timeZone?: string, recoveredAt?: string): string {
  const parts: string[] = [];
  const path = breakdown.paths.reduce<Breakdown["paths"][number] | undefined>(
    (top, row) => row.failed > (top?.failed ?? 0) ? row : top, undefined,
  );
  if (path && path.requests > 0) {
    const total = breakdown.paths.reduce((sum, row) => sum + row.failed, 0);
    parts.push(`Failing path: ${path.path}, ${share(path.failed / path.requests)} of its requests (${share(path.failed / total)} of failures).`);
  }
  const version = breakdown.versions.reduce<Breakdown["versions"][number] | undefined>(
    (top, row) => row.failed > (top?.failed ?? 0) ? row : top, undefined,
  );
  if (version) {
    const total = breakdown.versions.reduce((sum, row) => sum + row.failed, 0);
    parts.push(`Version ${version.id.slice(0, 7)} carries ${share(version.failed / total)} of failures.`);
  }

  const summary: string[] = [];
  if (parts.length) {
    const window = recoveredAt
      ? `Failures from ${clock(since, timeZone)} to ${clock(recoveredAt, timeZone)}.`
      : `Elevated since ${clock(since, timeZone)} (read through ${clock(breakdown.to, timeZone)}).`;
    const sameWindow = Date.parse(breakdown.from) === Date.parse(since) && Date.parse(breakdown.to) === Date.parse(recoveredAt ?? breakdown.to);
    summary.push(window, ...(sameWindow ? [] : [`The breakdown covers ${windowText(breakdown, timeZone)}.`]), ...parts);
  }
  // Redacted and capped here, but not escaped: each destination escapes for itself (Slack's
  // escapeSlack, the feed's signalNotice, React), so an entity stored here would show literally.
  const exceptions = breakdown.exceptions.slice(0, 3).map((sample) => `“${redactLogText(sample.message)}”, ${times(sample.count)}`);
  if (exceptions.length) {
    summary.push(`Top exception${exceptions.length > 1 ? "s" : ""} (from Workers Logs): ${exceptions.join("; ")}.`);
  }
  if (breakdown.missing.length) summary.push(`Unavailable: ${missingText(breakdown.missing)}.`);
  return summary.join(" ");
}

/** How a finding names what couldn't be read. */
const MISSING_LABELS: Record<MissingPart, string> = {
  versions: "Worker versions",
  locations: "locations",
  statuses: "status breakdown",
  latency: "CPU time",
  "wall time": "wall time",
  paths: "request paths",
  exceptions: "exception messages",
};

function missingText(missing: readonly string[]): string {
  const labels = missing.map((part) => Object.hasOwn(MISSING_LABELS, part) ? MISSING_LABELS[part as MissingPart] : part);
  return [...new Set(labels)].join(", ");
}

export function onsetSummary(
  context: SummaryContext,
  { onset, breakdown, startMoved, statedStart, recoveredAt }: {
    onset: OnsetFound;
    breakdown: Breakdown;
    startMoved?: { from: string; to: string };
    statedStart?: string;
    /** Set when the same read also found the recovery. */
    recoveredAt?: string;
  },
): string {
  const { worker, timeZone } = context;
  const summary = [
    `Errors on ${worker} rose from ${percent(onset.baselineRate)} to ${percent(onset.rate)} at ${clock(onset.at, timeZone)} (${sourceLabel(context)}).`,
    scopeText(breakdown, onset.at, timeZone, recoveredAt),
  ];
  if (startMoved) {
    summary.push(`Start time moved from ${clock(startMoved.from, timeZone)} to ${clock(startMoved.to, timeZone)}.`);
  } else if (statedStart) {
    const seconds = Math.floor((Date.parse(onset.at) - Date.parse(statedStart)) / 1000);
    const gap = seconds >= 60 ? `${Math.floor(seconds / 60)} min` : `${seconds} s`;
    summary.push(`The reported start of ${clock(statedStart, timeZone)} is ${gap} earlier.`);
  }
  return summary.filter(Boolean).join(" ");
}

/**
 * The recovery finding, as the timeline (and so the postmortem) keeps it. What to do about the
 * status is recoveryAdvice: only the finding's posts carry it, since it holds only for a while.
 */
export function recoverySummary(
  context: SummaryContext,
  { recoveredAt, baselineRate, peakRate, peakAt, impact, rollback }: {
    recoveredAt: string;
    baselineRate: number;
    peakRate?: number;
    peakAt?: string;
    impact?: ImpactResult;
    rollback?: RawSignalsRead["rollback"];
  },
): string {
  const { worker, timeZone } = context;
  const peak = peakRate === undefined || !peakAt ? "" : `, after a peak of ${percent(peakRate)} at ${clock(peakAt, timeZone)}`;
  const summary = [
    `Errors on ${worker} are back at baseline (${percent(baselineRate)}) since ${clock(recoveredAt, timeZone)}${peak} (${sourceLabel(context)}).`,
    impact ? impactText(impact) : "Impact totals are unavailable.",
  ];
  if (rollback && Date.parse(rollback.at) <= Date.parse(recoveredAt)) {
    summary.push(`A rollback deployment at ${clock(rollback.at, timeZone)} put version ${rollback.versionNumber ?? rollback.versionId.slice(0, 7)} back.`);
  }
  return summary.join(" ");
}

/** What a recovery's posts suggest for the status at the time; "" when there is nothing to suggest. */
export function recoveryAdvice(status: Status): string {
  if (status === "monitoring") return "Resolve once you're sure it holds.";
  if (status === "investigating" || status === "identified") {
    return "If a fix or rollback is in place, say so and the status moves to Monitoring.";
  }
  return "";
}

export function relapseSummary(
  context: SummaryContext,
  { at, rate, baselineRate, recoveredAt }: { at: string; rate: number; baselineRate: number; recoveredAt: string },
): string {
  return `Errors on ${context.worker} rose again to ${percent(rate)} at ${clock(at, context.timeZone)} after recovering at ${clock(recoveredAt, context.timeZone)}. Baseline was ${percent(baselineRate)} (${sourceLabel(context)}).`;
}

export function noSpikeSummary(
  context: SummaryContext,
  result: Extract<OnsetResult, { kind: "no_spike" }>,
  window: { from: string; to: string },
): string {
  const baseline = result.baselineRate === null ? "Baseline unavailable" : `Baseline ${percent(result.baselineRate)}`;
  return `No sustained error spike on ${context.worker} from ${windowText(window, context.timeZone)} (${sourceLabel(context)}). ${baseline}. Highest minute was ${percent(result.peakRate)} at ${clock(result.peakAt, context.timeZone)}.`;
}

export function alreadyElevatedSummary(context: SummaryContext, result: Extract<OnsetResult, { kind: "already_elevated" }>): string {
  return `Errors on ${context.worker} were already elevated at ${clock(result.at, context.timeZone)}, the earliest minute read (${sourceLabel(context)}). ${percent(result.rate)} of requests failed across the first 10 active minutes.`;
}

export function steadySummary(
  context: SummaryContext,
  { recoveredAt, minutes, currentRate, baselineRate, impact }: {
    recoveredAt: string;
    minutes: number;
    currentRate: number;
    baselineRate: number;
    impact?: ImpactResult;
  },
): string {
  const summary = [
    `Errors on ${context.worker} have held near baseline for ${minutes} min since ${clock(recoveredAt, context.timeZone)} (${sourceLabel(context)}). Latest rate ${percent(currentRate)}, baseline ${percent(baselineRate)}.`,
  ];
  if (impact) summary.push(impactText(impact));
  summary.push("Resolve once you're sure it holds.");
  return summary.join(" ");
}

/** U+2060 WORD JOINER: invisible, and unlike a zero-width space it adds no line break. */
const WORD_JOINER = "\u2060";

/**
 * Untrusted text (request paths and exception messages from Workers Logs) with an invisible word
 * joiner inside every "http(s)://", "www." and "@", so nothing that finds links in plain text
 * (remark-gfm in the feed, Slack) makes one of it. The text reads the same.
 */
export function unlinkable(text: string): string {
  return text.replace(/https?:(?=\/\/)|www(?=\.)|@/gi, `$&${WORD_JOINER}`);
}

/**
 * A summary as one line of Markdown text that can't become a link or markup. remark-gfm finds bare
 * URLs and emails in the text after character references are decoded, so `&` is escaped (no
 * entity is decoded) and unlinkable breaks the patterns themselves; `~` is escaped so nothing
 * turns into strikethrough. The feed and the simulated Slack and Jira posts all use it.
 */
export function signalMarkdown(text: string): string {
  return unlinkable(escapeMarkdown(text.replace(/\s+/g, " ")).replace(/[&~]/g, "\\$&"));
}

/** A Markdown link to an https url, its label escaped and both parentheses of the url encoded. */
export function markdownLink(label: string, url: string): string {
  const destination = new URL(url).href.replace(/[()]/g, (char) => char === "(" ? "%28" : "%29");
  return `[${escapeMarkdown(label)}](${destination})`;
}

/** Only HTTPS destinations can become links in the feed. */
export function signalNotice(signal: Signal): string {
  const links = [{ label: "Metrics", url: signal.dashboardUrl }, ...(signal.links ?? [])].flatMap(({ label, url }) => {
    if (!httpsUrl(url)) return [];
    return [markdownLink(label + (signal.simulated ? " (simulated)" : ""), url)];
  });
  const summary = signalMarkdown(signal.summary);
  return links.length ? `${summary}\n\n${links.join(" · ")}` : summary;
}

/** The most recent measured rates and times for query_metrics. */
export function metricsAnswer(incident: Incident): string {
  const { metrics, timeZone } = incident;
  if (!metrics) return "Cloudflare metrics haven't been checked yet.";
  if (!metrics.worker || !metrics.source) return metrics.detail;
  const context = { source: metrics.source, simulated: !!metrics.simulated };
  const phase = {
    none: "No sustained spike found",
    rising: "Errors rising, too few minutes yet to call it an onset",
    elevated: "Errors elevated",
    recovered: "Errors recovered",
    already_elevated: "Errors already elevated at the start of the read",
  };
  const result = [`${metrics.worker} (${sourceLabel(context)}), checked at ${clock(metrics.at, timeZone)}.`];
  if (metrics.phase && metrics.currentRate !== undefined) result.push(`${phase[metrics.phase]}.`);
  const rates = [
    metrics.currentRate === undefined ? undefined : `latest ${percent(metrics.currentRate)}`,
    metrics.baselineRate === undefined ? undefined : `baseline ${percent(metrics.baselineRate)}`,
    metrics.peakRate === undefined ? undefined : `peak ${percent(metrics.peakRate)}${metrics.peakAt ? ` at ${clock(metrics.peakAt, timeZone)}` : ""}`,
  ].filter(Boolean);
  if (rates.length) result.push(`Error rate: ${rates.join(", ")}.`);
  if (metrics.onset) result.push(`Onset at ${clock(metrics.onset, timeZone)}.`);
  if (metrics.recoveredAt) result.push(`Recovery at ${clock(metrics.recoveredAt, timeZone)}.`);
  const impact = incident.impactMetrics;
  if (impact?.worker === metrics.worker) result.push(impactText(impact));
  if (metrics.detail) result.push(metrics.detail);
  return result.join(" ");
}

/** Validate IPv6 candidates with the platform URL parser, including IPv4-mapped forms. */
function redactIpv6(text: string): string {
  return text.replace(/[\da-f:.]+(?:%[\w.-]+)?/gi, (candidate) => {
    if (!candidate.includes(":")) return candidate;
    const address = candidate.replace(/^\.+|\.+$/g, "").split("%", 1)[0];
    const hosts = [
      address,
      address.replace(/^:(?!:)|(?<!:):$/g, ""),
      // Node prints a connection error's address as `${address}:${port}`, without brackets.
      address.replace(/:\d{1,5}$/, ""),
      // A hex word glued on with a colon, e.g. "cafebabe1:2001:db8::1".
      address.replace(/^[\da-f.]*:(?!:)/i, ""),
    ];
    for (const host of hosts) {
      try {
        new URL(`http://[${host}]/`);
        return "[redacted]";
      } catch {
        // The candidate may be punctuation or a clock time.
      }
    }
    return candidate;
  });
}

/**
 * Remove identifying log text (exception messages) before storing or showing it, best effort:
 * emails (also percent-encoded), IP addresses, UUIDs, JWTs, bearer tokens and Stripe-style keys,
 * long opaque tokens with a digit, card numbers and runs of 6 or more digits. An email's local part
 * stops at "/", so a path keeps its segments before the address. Request paths use safePath.
 */
export function redactLogText(text: string): string {
  const redacted = "[redacted]";
  return redactIpv6(text.replace(/[\p{L}\p{N}_.!#$%&'*+=?^`{|}~-]+(?:@|%40)[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+/gu, redacted))
    .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, redacted)
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, redacted)
    .replace(/\b(?:Bearer\s+|(?:sk|pk|rk)_(?:live|test)_)[\w.-]+/gi, redacted)
    .replace(/(?<![\w-])(?=[\w-]*\d)[\w-]{20,}/g, redacted)
    .replace(/\b\d(?:[ -]?\d){12,18}\b/g, redacted)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, redacted)
    .replace(/\d{6,}/g, redacted)
    .replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim()
    .slice(0, 120);
}
