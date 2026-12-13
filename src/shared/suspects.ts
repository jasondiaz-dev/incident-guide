/**
 * Changes worth a look (#17). A scan finds recent changes and merges them into the record; a
 * person confirms one as a cause, rules it out, or puts it back on the list. Code never decides
 * that a change was the cause. Shared by the Worker, which changes the record, and the web app,
 * which lists them. See "Recent changes" in docs/DESIGN.md.
 */
import type { Incident, SuspectConfidence, SuspectedChange, SuspectStatus } from "./incident";
import { displayName } from "./roles";

/** Entries the record keeps; past this, changes a later scan no longer found are dropped. */
export const MAX_SUSPECTS = 10;
/** New entries one scan may add. */
export const MAX_NEW_PER_SCAN = 3;

export const SUSPECT_DECISIONS = ["confirm", "rule_out", "reopen"] as const;
export type SuspectDecision = (typeof SUSPECT_DECISIONS)[number];

/** The status each decision sets. */
export const DECISION_STATUS: Record<SuspectDecision, SuspectStatus> = {
  confirm: "confirmed",
  rule_out: "ruled_out",
  reopen: "suspected",
};

/** The decision that sets each status: what mark_suspect's status means. */
export const STATUS_DECISION: Record<SuspectStatus, SuspectDecision> = {
  confirmed: "confirm",
  ruled_out: "rule_out",
  suspected: "reopen",
};

export const STATUS_LABELS: Record<SuspectStatus, string> = {
  suspected: "Worth a look",
  confirmed: "Confirmed cause",
  ruled_out: "Ruled out",
};

export const CONFIDENCE_LABELS: Record<SuspectConfidence, string> = {
  high: "High confidence",
  medium: "Medium confidence",
  low: "Low confidence",
};

export type LeadDetails = { confidence?: SuspectConfidence; evidence?: string; commitUrl?: string; suggestedFix?: string };

/**
 * What a lead shows beyond its title (#63). The level and evidence belong to a current lead (still
 * suspected, not outdated); a person's decision replaces them. A fix shows on a confirmed lead
 * whatever its level, on a current one only at High or Medium, and never on a ruled-out or
 * outdated one. The commit link is left out when it is the title's own link, and only https shows.
 */
export function leadDetails(change: SuspectedChange): LeadDetails {
  const current = change.status === "suspected" && !change.outdated;
  const details: LeadDetails = {};
  if (current && change.confidence) details.confidence = change.confidence;
  if (current && change.confidence && change.evidence) details.evidence = change.evidence;
  const link = change.commitUrl && change.commitUrl !== change.url ? httpsUrl(change.commitUrl) : undefined;
  if (link) details.commitUrl = link;
  const fixShown = change.status === "confirmed" || (current && (change.confidence === "high" || change.confidence === "medium"));
  if (fixShown && change.suggestedFix) details.suggestedFix = change.suggestedFix;
  return details;
}

/** The badge's words: "Earlier check", the level for a current lead that has one, else the status. */
export function suspectBadge(change: SuspectedChange): string {
  if (change.status === "suspected" && change.outdated) return "Earlier check";
  const { confidence } = leadDetails(change);
  return confidence ? CONFIDENCE_LABELS[confidence] : STATUS_LABELS[change.status];
}

/** "High confidence: <evidence>", the bare label, or "" for a lead with no level to show. */
export function confidenceText(change: SuspectedChange): string {
  const { confidence, evidence } = leadDetails(change);
  if (!confidence) return "";
  return evidence ? `${CONFIDENCE_LABELS[confidence]}: ${evidence}` : CONFIDENCE_LABELS[confidence];
}

/** What a commit link is called: "GitHub PR #48", "GitHub commit 9c4e7b2" or "GitHub link". */
export function commitLinkText(url: string): string {
  const pr = /\/pull\/(\d+)(?:[/?#]|$)/.exec(url);
  if (pr) return `GitHub PR #${pr[1]}`;
  const commit = /\/commit\/([0-9a-f]{7,40})(?:[/?#]|$)/i.exec(url);
  if (commit) return `GitHub commit ${commit[1]!.slice(0, 7).toLowerCase()}`;
  return "GitHub link";
}

/** A change's url and the other urls it goes by (aliases). */
export function suspectUrls(change: Pick<SuspectedChange, "url" | "aliases">): string[] {
  return [change.url, ...(change.aliases ?? [])];
}

/**
 * What a scan found, merged into the record's list. Matched by url, or by an alias (a Cloudflare
 * deployment's url, once folded into the GitHub change it shipped, #19):
 * - A change found again keeps its status, who decided it and its reason (when it has one), and
 *   takes the scan's score, time, title, ref, repository, kind and simulated mark. It is no
 *   longer outdated.
 * - A deployment listed on its own (GitHub couldn't be read) that the scan found folded into its
 *   PR becomes that PR: it takes the PR's url and source, keeps its own url as an alias, and
 *   keeps the decision, so the same change is never news twice. When the PR is listed already,
 *   the deployment entry is left as it is.
 * - A change the record lists under an alias (the deployment of a listed PR, found on its own
 *   because GitHub couldn't be read) counts as found again and is left as it is.
 * - After a complete scan, a `suspected` change it didn't find is marked outdated. A decided
 *   change is never marked, nor one a person put back on the list, and a partial scan marks
 *   nothing.
 * - New changes are added as `suspected`, at most MAX_NEW_PER_SCAN, in the order found.
 * - Past MAX_SUSPECTS, the lowest-scored outdated `suspected` changes are dropped; nothing else is
 *   ever removed, so a change never comes back as news.
 * Returns the very same list when nothing changed, and the changes added.
 */
export function mergeSuspects(
  current: SuspectedChange[],
  found: readonly SuspectedChange[],
  { complete }: { complete: boolean },
): { list: SuspectedChange[]; added: SuspectedChange[] } {
  const byUrl = new Map<string, SuspectedChange>();
  for (const change of found) if (!byUrl.has(change.url)) byUrl.set(change.url, change);
  const byAlias = new Map<string, SuspectedChange>();
  for (const change of byUrl.values()) for (const alias of change.aliases ?? []) if (!byAlias.has(alias)) byAlias.set(alias, change);
  const listed = new Set(current.map((entry) => entry.url));
  /** The found changes a stored entry has taken on under an alias, so only one entry does. */
  const adopted = new Set<SuspectedChange>();

  let changed = false;
  const kept = current.map((entry) => {
    let next = entry;
    const again = byUrl.get(entry.url);
    const folded = again ? undefined : byAlias.get(entry.url);
    if (again) {
      next = refreshed(entry, again);
    } else if (folded && !listed.has(folded.url) && !adopted.has(folded)) {
      adopted.add(folded);
      next = refreshed({ ...entry, source: folded.source, url: folded.url, aliases: [...(entry.aliases ?? []), entry.url] }, folded);
    } else if (folded || (entry.aliases ?? []).some((alias) => byUrl.has(alias))) {
      // Found under another url, so not outdated; the entry stays as it is, except that an alias
      // found directly gives it that scan's confidence, evidence, commit link and fix (#63).
      const viaAlias = folded ? undefined : (entry.aliases ?? []).map((alias) => byUrl.get(alias)).find(Boolean);
      const { outdated: _outdated, ...rest } = entry;
      const base = entry.outdated ? rest : entry;
      next = viaAlias ? withLeadFields(base, viaAlias) : base;
    } else if (complete && entry.status === "suspected" && !entry.outdated && !entry.decidedAt) {
      next = { ...entry, outdated: true as const };
    }
    if (next !== entry) changed = true;
    return next;
  });

  const known = new Set(current.flatMap(suspectUrls));
  const added = [...byUrl.values()]
    .filter((change) => !suspectUrls(change).some((url) => known.has(url)))
    .slice(0, MAX_NEW_PER_SCAN)
    .map(newEntry);
  if (!changed && added.length === 0) return { list: current, added };
  return { list: trimmed([...kept, ...added]), added };
}

/** A stored change updated from a scan that found it again; the same object when nothing differs. */
function refreshed(entry: SuspectedChange, again: SuspectedChange): SuspectedChange {
  const {
    outdated: _outdated,
    simulated: _simulated,
    aliases: _aliases,
    ...rest
  } = withoutLeadFields(entry);
  const aliases = [...new Set([...(entry.aliases ?? []), ...(again.aliases ?? [])])].filter((url) => url !== entry.url);
  const next: SuspectedChange = {
    ...rest,
    where: again.where,
    kind: again.kind,
    ref: again.ref,
    title: again.title,
    at: again.at,
    score: again.score,
    reason: entry.reason || again.reason,
    ...leadFields(again),
    ...(again.simulated ? { simulated: true as const } : {}),
    ...(aliases.length ? { aliases } : {}),
  };
  return sameFields(entry, next) ? entry : next;
}

/** The #63 fields a change gives: its confidence level, evidence, commit link and suggested fix. */
function leadFields(change: SuspectedChange): Partial<SuspectedChange> {
  return {
    ...(change.confidence ? { confidence: change.confidence } : {}),
    ...(change.evidence ? { evidence: change.evidence } : {}),
    ...(change.commitUrl ? { commitUrl: change.commitUrl } : {}),
    ...(change.suggestedFix ? { suggestedFix: change.suggestedFix } : {}),
  };
}

function withoutLeadFields(entry: SuspectedChange): SuspectedChange {
  const { confidence: _c, evidence: _e, commitUrl: _u, suggestedFix: _f, ...rest } = entry;
  return rest;
}

/** The entry with the #63 fields of a scan's change, dropping any it no longer gives; the same object when nothing differs. */
function withLeadFields(entry: SuspectedChange, again: SuspectedChange): SuspectedChange {
  const next: SuspectedChange = { ...withoutLeadFields(entry), ...leadFields(again) };
  return sameFields(entry, next) ? entry : next;
}

/** A change as first added: under suspicion, undecided. */
function newEntry(change: SuspectedChange): SuspectedChange {
  const { decidedBy: _by, decidedAt: _at, outdated: _outdated, ...rest } = change;
  return { ...rest, status: "suspected" };
}

function sameFields(a: SuspectedChange, b: SuspectedChange): boolean {
  const keys = Object.keys(a) as (keyof SuspectedChange)[];
  const same = (x: unknown, y: unknown) =>
    x === y || (Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.every((item, i) => item === y[i]));
  return keys.length === Object.keys(b).length && keys.every((key) => same(a[key], b[key]));
}

function trimmed(list: SuspectedChange[]): SuspectedChange[] {
  const excess = list.length - MAX_SUSPECTS;
  if (excess <= 0) return list;
  const drop = new Set(
    list
      .filter((change) => change.status === "suspected" && change.outdated)
      .sort((a, b) => a.score - b.score || compareText(a.url, b.url))
      .slice(0, excess)
      .map((change) => change.url),
  );
  return drop.size === 0 ? list : list.filter((change) => !drop.has(change.url));
}

export type SuspectDecisionResult =
  | { ok: true; incident: Incident; message: string; changed: boolean }
  | { ok: false; error: string; status: 404 | 409 };

/**
 * A person confirms a change as a cause, rules it out, or puts it back on the list. Anyone may:
 * the design asks only that a person decides, not a particular one. `author` is their "Posting
 * as" name; with none, the change records no decider and the message says "Someone". Putting a
 * change back clears who decided it but keeps when, so a delayed Slack extraction or command
 * from before can't override it, and a later scan doesn't mark it outdated.
 */
export function decideSuspect(
  incident: Incident,
  url: string,
  decision: SuspectDecision,
  author: string | undefined,
  at: string,
): SuspectDecisionResult {
  if (incident.status === "resolved") {
    return { ok: false, status: 409, error: "The incident is resolved, so its changes can't be confirmed or ruled out any more." };
  }
  const index = suspectIndex(incident.suspectedChanges, url);
  if (index < 0) return { ok: false, status: 404, error: "That change isn't in the list of changes worth a look." };

  const change = incident.suspectedChanges[index];
  const status = DECISION_STATUS[decision];
  if (change.status === status) {
    const already = { confirm: "confirmed as a cause", rule_out: "ruled out", reopen: "on the list" }[decision];
    return { ok: true, incident, changed: false, message: `${sentenceStart(change.ref)} is already ${already}.` };
  }

  const name = displayName(author);
  const { decidedBy: _by, decidedAt: _at, outdated: _outdated, ...rest } = change;
  const next: SuspectedChange =
    decision === "reopen" ? { ...rest, status, decidedAt: at } : { ...rest, status, decidedAt: at, ...(name ? { decidedBy: name } : {}) };
  const suspectedChanges = incident.suspectedChanges.map((entry, i) => (i === index ? next : entry));
  const who = name ?? "Someone";
  const message = {
    confirm: `${who} confirmed ${change.ref} as a cause.`,
    rule_out: `${who} ruled out ${change.ref}.`,
    reopen: `${who} put ${change.ref} back on the list.`,
  }[decision];
  return { ok: true, incident: { ...incident, suspectedChanges }, changed: true, message };
}

/**
 * The listed change with this url, or else the one that goes by it as an alias (a deployment
 * folded into its PR, named by a button or link from before the fold); -1 when none.
 */
export function suspectIndex(list: readonly SuspectedChange[], url: string): number {
  const index = list.findIndex((change) => change.url === url);
  return index >= 0 ? index : list.findIndex((change) => change.aliases?.includes(url));
}

/**
 * Whether a person decided on the change (put it back on the list included) after `at`, an ISO
 * time: then a statement made at `at` is older than that decision and loses to it.
 */
export function decidedAfter(change: Pick<SuspectedChange, "decidedAt">, at: string): boolean {
  const decided = Date.parse(change.decidedAt ?? "");
  return Number.isFinite(decided) && decided > Date.parse(at);
}

/** What landing means for each kind of change. */
export const LANDED_VERB: Record<SuspectedChange["kind"], string> = {
  deploy: "deployed",
  pr: "merged",
  commit: "committed",
  release: "released",
  config: "changed",
};

/**
 * When a change landed, as Slack and Jira show it: "deployed 2026-12-05 14:03 PST", in the
 * incident's time zone (UTC when it has none or an unknown one). Absolute, so it stays right when
 * the start moves. Empty when the time is unreadable.
 */
export function changeLanded(change: Pick<SuspectedChange, "kind" | "at">, timeZone: string | undefined): string {
  const at = new Date(change.at);
  if (!Number.isFinite(at.getTime())) return "";
  let zone = timeZone || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    zone = "UTC";
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return `${LANDED_VERB[change.kind]} ${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")} ${part("timeZoneName")}`;
}

/**
 * What a decision says about a change, for the channels: "confirmed as a cause by Sam", "ruled out
 * by Sam", "under suspicion again". The decider is left out when the change has none. Never says
 * "the cause": a person confirmed it as a cause.
 */
export function suspectVerdict(change: Pick<SuspectedChange, "status" | "decidedBy">): string {
  if (change.status === "suspected") return "under suspicion again";
  const verdict = change.status === "confirmed" ? "confirmed as a cause" : "ruled out";
  return change.decidedBy ? `${verdict} by ${change.decidedBy}` : verdict;
}

/** The url when it is a plain https link, else undefined: only those are linked in channels. */
export function httpsUrl(url: string): string | undefined {
  try {
    return new URL(url).protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

/** "commit 3f9a2c1" at the start of a sentence; "PR #48" and tags stay as they are. */
function sentenceStart(ref: string): string {
  return /^(commit|deploy) /.test(ref) ? ref[0].toUpperCase() + ref.slice(1) : ref;
}

export type SuspectMatch = { ok: true; change: SuspectedChange } | { ok: false; error: string };

/**
 * The listed change someone named, as people write it in chat or Slack. Tried in order: its
 * exact url, or another url it goes by (aliases); its ref ("PR #48", "pr 48", "#48", "48", "commit 3f9a2c1"); a SHA prefix of 7 or more
 * characters; a release tag. "acme/checkout PR #48" narrows to one repository, and a listed
 * Worker's name to its changes ("acme-checkout rollback 41a0000"). No match, or
 * more than one, is an error that lists the refs to choose from.
 */
export function findSuspect(list: readonly SuspectedChange[], text: string): SuspectMatch {
  const wanted = text.trim();
  if (list.length === 0) return { ok: false, error: "There are no changes worth a look yet." };
  const byUrl = list.filter((change) => change.url === wanted);
  if (byUrl.length === 1) return { ok: true, change: byUrl[0] };
  const byAlias = byUrl.length === 0 ? list.filter((change) => change.aliases?.includes(wanted)) : [];
  if (byAlias.length === 1) return { ok: true, change: byAlias[0] };

  // "acme/checkout PR #48", or a listed `where` with no slash: a Worker ("acme-checkout deploy
  // 41a0000", as the prompt names Cloudflare changes) or "Cloudflare account".
  const lower = wanted.toLowerCase();
  const listedWhere = list
    .map((change) => change.where)
    .filter((where) => where && lower.startsWith(`${where.toLowerCase()} `))
    .sort((a, b) => b.length - a.length)[0];
  const qualified = /^([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\s+(\S.*)$/.exec(wanted)?.slice(1) ??
    (listedWhere ? [listedWhere, wanted.slice(listedWhere.length)] : undefined);
  const inRepo = qualified ? list.filter((change) => change.where.toLowerCase() === qualified[0]!.toLowerCase()) : [];
  const pool = inRepo.length > 0 ? inRepo : list;
  const term = inRepo.length > 0 && qualified ? qualified[1]!.trim() : wanted;

  const pr = /^(?:(?:pr|pull request|pull)\s*)?#?\s*(\d+)$/i.exec(term)?.[1];
  const sha = /^(?:(?:commit|deploy|sha)\s+)?([0-9a-f]{7,40})$/i.exec(term)?.[1]?.toLowerCase();
  const tag = term.replace(/^(?:release|tag)\s+/i, "").replace(/^v(?=\d)/i, "").toLowerCase();
  const matchers: ((change: SuspectedChange) => boolean)[] = [
    (change) => refKey(change.ref) === refKey(term),
    (change) => pr !== undefined && prNumber(change) === Number(pr),
    (change) => {
      const own = changeSha(change);
      return sha !== undefined && own !== undefined && (own.startsWith(sha) || sha.startsWith(own));
    },
    (change) => change.kind === "release" && change.ref.replace(/^v(?=\d)/i, "").toLowerCase() === tag,
  ];
  for (const matches of matchers) {
    const found = pool.filter(matches);
    if (found.length === 1) return { ok: true, change: found[0] };
    if (found.length > 1) {
      return {
        ok: false,
        error: `"${quoted(term)}" matches more than one change: ${refList(found)}. Name the repository too, e.g. "${found[0].where} ${found[0].ref}".`,
      };
    }
  }
  return { ok: false, error: `No change worth a look matches "${quoted(wanted)}". The list has ${refList(list)}.` };
}

/** A ref without case or spacing: "PR #48", "pr#48" and "pr  # 48" are the same. */
function refKey(ref: string): string {
  return ref.toLowerCase().replace(/\s*#\s*/g, " #").replace(/\s+/g, " ").trim();
}

/** The pull request a change is, or was deployed from: 48 for "PR #48". */
export function prNumber(change: SuspectedChange): number | undefined {
  const number = /^PR #(\d+)$/.exec(change.ref)?.[1] ?? /\/pull\/(\d+)(?:$|[/?#])/.exec(change.url)?.[1];
  return number === undefined ? undefined : Number(number);
}

/** The change's SHA: the full one from a commit link when it has one, else the short one in its ref. */
export function changeSha(change: SuspectedChange): string | undefined {
  return (
    /\/commit\/([0-9a-f]{7,40})(?:$|[/?#])/i.exec(change.url)?.[1] ??
    /^(?:commit|deploy) ([0-9a-f]{7,40})$/i.exec(change.ref)?.[1]
  )?.toLowerCase();
}

/** The refs, each with its repository when another listed change has the same ref. */
function refList(changes: readonly SuspectedChange[]): string {
  const counts = new Map<string, number>();
  for (const change of changes) counts.set(refKey(change.ref), (counts.get(refKey(change.ref)) ?? 0) + 1);
  return changes.map((change) => ((counts.get(refKey(change.ref)) ?? 0) > 1 ? `${change.where} ${change.ref}` : change.ref)).join(", ");
}

function quoted(text: string): string {
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

/**
 * When a change landed relative to the start, in whole minutes: "2 min before the start",
 * "3 h 10 min before the start", "5 min after the start". Computed when shown, so it follows the
 * start when it moves. Empty when either time is unreadable.
 */
export function changeTiming(at: string, startedAt: string): string {
  const landed = Date.parse(at);
  const start = Date.parse(startedAt);
  if (!Number.isFinite(landed) || !Number.isFinite(start)) return "";
  const minutes = Math.round((start - landed) / 60_000);
  if (minutes === 0) return "at the start";
  return `${durationText(Math.abs(minutes))} ${minutes > 0 ? "before" : "after"} the start`;
}

/** Whole minutes as people say them: "45 min", "3 h", "3 h 10 min". */
export function durationText(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours === 0 ? `${rest} min` : rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/**
 * The order the page and the prompt list changes in: confirmed causes, then changes worth a look
 * by score, then ruled-out ones, then ones a later scan no longer found. A new array.
 */
export function orderForDisplay(list: readonly SuspectedChange[]): SuspectedChange[] {
  const group = (change: SuspectedChange) =>
    change.status === "confirmed" ? 0 : change.status === "ruled_out" ? 2 : change.outdated ? 3 : 1;
  return [...list].sort((a, b) => group(a) - group(b) || b.score - a.score || compareText(a.url, b.url));
}

/** Text safe inside Markdown, such as a GitHub title in a link: its special characters escaped. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\[\]()*_`<>|]/g, "\\$&");
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
