/**
 * One look for recent changes worth a look (#17, #19): list each mapped repository's changes and
 * the Worker's Cloudflare deployments and configuration changes in the window before the start,
 * fold a Cloudflare deployment into the GitHub change it shipped, rank them in code (with the
 * metrics' split of failures by Worker version), read the files of the best few to rank again,
 * and ask the model for a one-line reason for changes the record doesn't have yet. The
 * IncidentAgent runs it and merges what it finds into the record (mergeSuspects in
 * src/shared/suspects.ts).
 */
import type { Incident, SuspectedChange } from "../../shared/incident";
import { writeChangeReasons } from "../llm/change-reasons";
import { cloudflareClient } from "../signals/cloudflare-api";
import { dashboardLinks } from "../signals/links";
import { simulatedCloudflare, simulatedFaultAt } from "../signals/simulated";
import { CloudflareError } from "../signals/types";
import { cloudflareChanges } from "./cloudflare";
import { commitUrlOf, confidenceOf, suggestedFixOf } from "./confidence";
import type { ScanPlan } from "./config";
import { simulatedGitHub } from "./fixture";
import { cutShort, githubSource, MAX_CALLS, SCAN_DEADLINE_MS } from "./github";
import { AFTER_GRACE_MIN, anchorName, cloudflareScopes, linkWorkerDeploys, metricsFor, MIN_SCORE, PRE_LIMIT, PRE_MIN, rankChanges, scanAnchor, scopeOf, TOP } from "./score";
import { GitHubError, type ChangeCandidate, type ChangeFiles, type ChangeList, type ChangeSource } from "./types";

/**
 * Cloudflare requests one scan may make: deployments, versions, the last deployment before the
 * window (#63), up to 2 audit-log pages, and up to 2 version details in what that leaves.
 */
export const CLOUDFLARE_MAX_CALLS = 6;

export type ScanResult = {
  /** The changes worth a look, best first, as the record stores them. */
  found: SuspectedChange[];
  /**
   * False when the scan ran out of GitHub or Cloudflare calls or time, a list filled its page, or
   * one of the two sources couldn't be read, so a missing change may just be unread.
   */
  complete: boolean;
  /** How many changes were looked at, each counted once after the fold. */
  checked: number;
  /**
   * The sources read, for the notice: "acme/checkout (simulated) and acme-checkout (simulated
   * Cloudflare)". A change can carry both (a Worker deploy folded into its PR), so it is per scan.
   */
  where: string;
  /** One line for the record's status line, e.g. "2 changes worth a look in acme/checkout; top PR #48". */
  detail: string;
};

export type ScanDeps = {
  /** Epoch milliseconds; the end of the window. */
  now: number;
  /** Urls the record already lists: they keep their stored reason, so the model isn't asked again. */
  known: ReadonlySet<string>;
  sourceFor: (plan: ScanPlan, anchorMs: number, now: number) => ChangeSource;
  /** The Worker's Cloudflare changes under the plan, or null when the plan reads none. */
  cloudflareFor: (plan: ScanPlan, incident: Incident, now: number) => ChangeSource | null;
  writeReasons: (env: Env, incident: Incident, changes: readonly ChangeCandidate[]) => Promise<string[]>;
};

/** Real GitHub within the scan's budget, or the recorded history anchored at the start. */
export function defaultSource(plan: ScanPlan, anchorMs: number, now: number): ChangeSource {
  if (plan.source === "github" && plan.token) {
    return githubSource(plan.token, { maxCalls: MAX_CALLS, deadline: now + SCAN_DEADLINE_MS });
  }
  return simulatedGitHub(anchorMs);
}

/**
 * The real account within the scan's own budget of CLOUDFLARE_MAX_CALLS, or the recorded stand-in
 * placed at the simulated fault (anchored once in metrics.simulatedFaultAt), with the rollback at
 * a stated mitigation later than the fault. Null when the plan reads no Cloudflare.
 */
export function defaultCloudflare(plan: ScanPlan, incident: Incident, now: number): ChangeSource | null {
  const target = plan.cloudflare;
  if (!target) return null;
  const links = dashboardLinks(target);
  const worker = { worker: target.worker, service: target.service };
  if (target.source === "cloudflare") {
    return cloudflareChanges(cloudflareClient(target, { maxCalls: CLOUDFLARE_MAX_CALLS, deadline: now + SCAN_DEADLINE_MS }), worker, links);
  }
  const faultAt = simulatedFaultAt(incident);
  const rollbackAt = incident.mitigatedAt && Date.parse(incident.mitigatedAt) > Date.parse(faultAt) ? incident.mitigatedAt : undefined;
  return cloudflareChanges(simulatedCloudflare({ faultAt, ...(rollbackAt ? { rollbackAt } : {}), now }), worker, links);
}

/** What one source's list gave, or why it couldn't be read. */
type Listed = ChangeList | { failed: unknown };

/**
 * The changes worth a look for `incident` under `plan`. Running out of GitHub calls or time, or a
 * Cloudflare list cut short, gives a partial result. When one source fails and the other was
 * read, the scan is partial and its detail says which couldn't be read; only when every source
 * failed does it throw (GitHub's error first, a GitHubError, else Cloudflare's) for the caller to
 * report.
 */
export async function findChanges(
  env: Env,
  incident: Incident,
  plan: ScanPlan,
  deps: Partial<ScanDeps> = {},
): Promise<ScanResult> {
  const {
    now = Date.now(),
    known = new Set<string>(),
    sourceFor = defaultSource,
    cloudflareFor = defaultCloudflare,
    writeReasons = writeChangeReasons,
  } = deps;
  const anchor = scanAnchor(incident);
  if (!Number.isFinite(anchor)) {
    return { found: [], complete: false, checked: 0, where: "", detail: "The incident's start time isn't readable, so no changes were checked" };
  }
  const githubSimulated = plan.simulated || plan.source === "simulated";
  const cloudflareSimulated = plan.simulated || plan.cloudflare?.source === "simulated";
  const since = anchor - plan.windowHours * 3_600_000;
  // A change that landed later than the grace after the start scores nothing, so the window ends
  // there: a rollback or a fix deployed since can't take the place of the deploy before the start.
  const until = Math.min(now, anchor + AFTER_GRACE_MIN * 60_000);

  const repos = plan.scopes.map((scope) => scope.repo);
  const github = plan.source === "none" ? null : sourceFor(plan, anchor, now);
  const worker = plan.cloudflare?.worker;
  let cloudflare: ChangeSource | null = null;
  let cloudflareBroken: Listed | null = null;
  if (worker) {
    try {
      cloudflare = cloudflareFor(plan, incident, now);
    } catch (error) {
      cloudflareBroken = { failed: error };
    }
  }

  const [fromGitHub, fromCloudflare] = await Promise.all([
    github ? listGitHub(github, repos, since, until) : null,
    cloudflare && worker ? listCloudflare(cloudflare, worker, since, until) : cloudflareBroken,
  ]);
  const githubRead = fromGitHub && !("failed" in fromGitHub) ? fromGitHub : null;
  const cloudflareRead = fromCloudflare && !("failed" in fromCloudflare) ? fromCloudflare : null;
  const githubFailed = fromGitHub && "failed" in fromGitHub ? fromGitHub : null;
  const cloudflareFailed = fromCloudflare && "failed" in fromCloudflare ? fromCloudflare : null;
  if (!githubRead && !cloudflareRead) {
    if (githubFailed) throw githubFailed.failed;
    if (cloudflareFailed) throw cloudflareFailed.failed;
  }
  if (cloudflareFailed) console.warn("reading Cloudflare changes failed; the scan is partial", failureLog(cloudflareFailed.failed));
  if (githubFailed) console.warn("reading GitHub changes failed; the scan is partial", failureLog(githubFailed.failed));

  const fromWorker = (cloudflareRead?.candidates ?? []).map(
    (change): ChangeCandidate => ({ ...change, origin: "cloudflare", ...(cloudflareSimulated ? { simulated: true as const } : {}) }),
  );
  const candidates = linkWorkerDeploys(githubRead?.candidates ?? [], fromWorker);

  // First pass without files; then the best few with their files, which can lower a change to
  // docs or outside the service's folder, or raise one in a shared repository. Cloudflare
  // changes have no files, so their first score is their last: they take none of the PRE_LIMIT
  // file reads (a few config changes would crowd out a PR in a shared repository that its files
  // would raise above them), and are ranked with the read changes at the end. The version split
  // is used only when it is this Worker's.
  const versions = metricsFor(incident, worker)?.versions;
  const context = { anchorMs: anchor, scopes: [...plan.scopes, ...(worker ? cloudflareScopes(worker) : [])], versions };
  const fixed = candidates.filter((change) => change.origin === "cloudflare");
  const first = rankChanges(candidates.filter((change) => change.origin !== "cloudflare"), context, { min: PRE_MIN, limit: PRE_LIMIT });
  const enriched = await Promise.all(
    first.map(async ({ change }): Promise<ChangeCandidate> => {
      const read = await readFiles(github, change);
      return { ...change, files: read?.names ?? null, ...(read && !read.complete ? { filesIncomplete: true as const } : {}) };
    }),
  );
  const top = rankChanges([...enriched, ...fixed], context, { min: MIN_SCORE, limit: TOP });

  // A change the record lists under another url (a deployment folded into its PR) is known too.
  const fresh = top.filter(({ change }) => ![change.url, ...(change.aliases ?? [])].some((url) => known.has(url))).map(({ change }) => change);
  const reasons = fresh.length > 0 ? await writeReasons(env, incident, fresh) : [];
  const reasonOf = new Map(fresh.map((change, index) => [change.url, reasons[index] ?? ""]));

  const anchorKind = anchorName(incident);
  const found = top.map(({ change, score }): SuspectedChange => {
    const scope = scopeOf(context.scopes, change.repo);
    const { confidence, evidence } = confidenceOf(change, { anchorMs: anchor, anchor: anchorKind, scope, versions });
    const commitUrl = commitUrlOf(change, plan.linkRepos ?? []);
    const suggestedFix = suggestedFixOf(change, { scope, commitUrl });
    const source = change.origin ?? "github";
    const simulated = change.simulated || (source === "cloudflare" ? cloudflareSimulated : githubSimulated);
    return {
      source,
      where: change.repo,
      kind: change.kind,
      ref: change.ref,
      title: change.title,
      url: change.url,
      at: change.deployedAt ?? change.at,
      score,
      // A known change gets "", and mergeSuspects keeps the reason the record already has.
      reason: reasonOf.get(change.url) ?? "",
      status: "suspected",
      ...(simulated ? { simulated: true as const } : {}),
      ...(change.aliases?.length ? { aliases: [...change.aliases] } : {}),
      confidence,
      evidence,
      ...(commitUrl ? { commitUrl } : {}),
      ...(suggestedFix ? { suggestedFix } : {}),
    };
  });

  const where = whereText(githubRead ? repos : [], githubSimulated, cloudflareRead && worker ? { worker, simulated: cloudflareSimulated } : null);
  const summary =
    found.length === 0
      ? `Nothing worth a look in the ${plan.windowHours} h before the start (${candidates.length} checked)`
      : found.length === 1
        ? `1 change worth a look in ${where}: ${found[0]!.ref}`
        : `${found.length} changes worth a look in ${where}; top ${found[0]!.ref}`;
  const limits = [githubRead?.partial ? "GitHub" : "", cloudflareRead?.partial ? "Cloudflare" : ""].filter(Boolean);
  const cut = limits.length > 0 ? ` (partial: ${joinAnd(limits)} limit${limits.length > 1 ? "s" : ""} reached)` : "";
  const unread = githubFailed
    ? `; GitHub changes couldn't be read: ${failureText(githubFailed.failed)}`
    : cloudflareFailed
      ? `; Cloudflare changes couldn't be read: ${failureText(cloudflareFailed.failed)}`
      : "";
  // What Cloudflare's list read around, e.g. an audit log the token can't read: not a limit, so
  // the scan isn't partial for it, but the detail says so.
  const notes = [...new Set(cloudflareRead?.notes ?? [])].map((note) => `; ${note.replace(/\.$/, "")}`).join("");
  return {
    found,
    complete: limits.length === 0 && !githubFailed && !cloudflareFailed,
    checked: candidates.length,
    where,
    detail: `${summary}${cut}${unread}${notes}`,
  };
}

/**
 * Every mapped repository's list. Running out of calls or time on some repositories leaves the
 * rest, marked partial; any other failure, or every repository running out, fails GitHub's part.
 */
async function listGitHub(source: ChangeSource, repos: readonly string[], since: number, until: number): Promise<Listed> {
  const listed = await Promise.allSettled(repos.map((repo) => Promise.resolve().then(() => source.list(repo, since, until))));
  const failed = listed.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
  const other = failed.findIndex((error) => !cutShort(error));
  if (other >= 0) return { failed: failed[other] };
  if (failed.length > 0 && failed.length === listed.length) return { failed: failed[0] };
  return {
    candidates: listed.flatMap((result) => (result.status === "fulfilled" ? result.value.candidates : [])),
    partial: failed.length > 0 || listed.some((result) => result.status === "fulfilled" && result.value.partial),
  };
}

/** The Worker's Cloudflare changes; any failure fails Cloudflare's part. */
async function listCloudflare(source: ChangeSource, worker: string, since: number, until: number): Promise<Listed> {
  try {
    const { candidates, partial, notes } = await source.list(worker, since, until);
    return { candidates, partial, ...(notes?.length ? { notes } : {}) };
  } catch (error) {
    return { failed: error };
  }
}

/** A change's files from its own source; null when there is none or it can't read them. */
async function readFiles(source: ChangeSource | null, change: ChangeCandidate): Promise<ChangeFiles | null> {
  if (!source) return null;
  try {
    return await source.files(change.repo, change);
  } catch {
    return null;
  }
}

/** A failed source for the detail: GitHub's and Cloudflare's messages are written for people. */
function failureText(error: unknown): string {
  if (error instanceof GitHubError || error instanceof CloudflareError) return error.message.replace(/\.$/, "");
  return "an unexpected error";
}

function failureLog(error: unknown): string {
  if (error instanceof GitHubError || error instanceof CloudflareError) return `${error.kind}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

/**
 * Where a scan under `plan` looks, for details and notices: "acme/checkout (simulated) and
 * acme-checkout (simulated Cloudflare)", or "acme/checkout and acme-checkout (Cloudflare)".
 */
export function scanWhere(plan: ScanPlan): string {
  const simulated = plan.simulated || plan.cloudflare?.source === "simulated";
  return whereText(
    plan.source === "none" ? [] : plan.scopes.map((scope) => scope.repo),
    plan.simulated || plan.source === "simulated",
    plan.cloudflare ? { worker: plan.cloudflare.worker, simulated } : null,
  );
}

function whereText(repos: readonly string[], githubSimulated: boolean, cloudflare: { worker: string; simulated: boolean } | null): string {
  const items = [...repos];
  if (githubSimulated && items.length > 0) items[items.length - 1] = `${items[items.length - 1]} (simulated)`;
  if (cloudflare) items.push(`${cloudflare.worker} (${cloudflare.simulated ? "simulated Cloudflare" : "Cloudflare"})`);
  return joinAnd(items);
}

/** "a", "a and b", "a, b and c". */
export function joinAnd(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
