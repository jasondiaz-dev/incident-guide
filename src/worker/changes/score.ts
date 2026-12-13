/**
 * Grouping a repository's raw changes into candidates, and ranking them by how likely they are to
 * be worth a look for an incident. Code computes every score: the model only writes the one-line
 * reason. The score is never shown; it would read as a probability (see "Recent changes" in
 * docs/DESIGN.md).
 *
 * score = proximity × kind × service scope × content × version, rounded to 2 places:
 * - proximity halves every HALF_LIFE_MIN minutes before the start. A change that landed up to
 *   AFTER_GRACE_MIN minutes after a reported start still counts a little, since reported starts
 *   are approximate; later ones, such as fixes, get nothing.
 * - kind: a production deploy weighs most, then a release or a Cloudflare configuration change,
 *   a PR and a lone commit.
 * - service scope: a change outside the service's folder in a shared repo weighs little. A
 *   Cloudflare change on the service's Worker is in scope; an account or zone change that names
 *   no Worker (CLOUDFLARE_ACCOUNT_REPO) is unsure, like a shared repository's.
 * - content: a change that only touches docs or tests weighs little.
 * - version (#19): a change that put a Worker version live weighs half when the metrics show
 *   another version carrying the failures (versionFactor).
 * A file list cut short (filesIncomplete) can show that a change touches the service's folder or
 * a non-docs file, but never that it doesn't: the files left unread could say otherwise.
 */
import type { Incident, MetricsCheck } from "../../shared/incident";
import type { ChangeCandidate, ChangeKind, RawChanges, RepoScope } from "./types";

export const HALF_LIFE_MIN = 90;
export const AFTER_GRACE_MIN = 15;
export const AFTER_FACTOR = 0.4;
/**
 * A start is known to the minute: the metric onset is the start of the first failing minute, and a
 * reported start is read to the minute. So a change that landed less than this long after the
 * anchor landed within its minute, which is at the start, not after it. Without it, a bad deploy
 * 20 seconds into the onset minute scores AFTER_FACTOR and can rank below an older commit.
 */
export const ANCHOR_MINUTE = 1;
export const KIND_WEIGHT: Record<ChangeKind, number> = { deploy: 1, release: 0.9, config: 0.9, pr: 0.8, commit: 0.7 };
/** A path-scoped repo's change whose files all fall outside the service's path. */
export const OUTSIDE_PATH_FACTOR = 0.25;
/** A shared or path-scoped repo's change whose files aren't known, or are cut short with none in the path. */
export const UNSURE_SCOPE_FACTOR = 0.6;
export const DOCS_FACTOR = 0.3;
/** A change whose Worker version isn't the one failing, when the metrics say which one is. */
export const VERSION_MISMATCH_FACTOR = 0.5;
/** A version carrying this share of the failed requests or more is the failing one... */
export const VERSION_FAILED_SHARE = 0.5;
/** ...and so is one failing at this many times the other versions' rate or more. */
export const VERSION_RATE_RATIO = 2;
/**
 * Where a Cloudflare account or zone change that names no Worker is filed (DNS, WAF, rulesets,
 * routes). It may not be the service's, so it ranks as a shared repository's change would.
 */
export const CLOUDFLARE_ACCOUNT_REPO = "Cloudflare account";
/** The first pass, before files are fetched: the changes worth fetching files for. */
export const PRE_MIN = 0.1;
export const PRE_LIMIT = 5;
/** The second pass, with files: the changes kept. */
export const MIN_SCORE = 0.25;
export const TOP = 3;

const DOCS_OR_TESTS = /(^|\/)(docs?|tests?|__tests__)\/|\.(md|mdx|txt|rst)$|\.(test|spec)\.[jt]sx?$|^LICENSE/i;

/**
 * When the incident started, for scoring and the change window: the metric onset once the
 * Cloudflare metrics found one (#19), otherwise the record's start. Once the onset is known, a
 * person moving the start no longer moves the change window.
 */
export function scanAnchor(incident: Pick<Incident, "startedAt" | "metrics">): number {
  const onset = incident.metrics?.onset ? Date.parse(incident.metrics.onset) : Number.NaN;
  return Number.isFinite(onset) ? onset : Date.parse(incident.startedAt);
}

/** Which of the two scanAnchor uses: the metric onset when it is readable, else the record's start. */
export function anchorName(incident: Pick<Incident, "metrics">): "onset" | "start" {
  return Number.isFinite(incident.metrics?.onset ? Date.parse(incident.metrics.onset) : Number.NaN) ? "onset" : "start";
}

/**
 * The metrics, when they describe `worker` (#19); undefined for another Worker's (the service
 * changed since), whose onset and version split say nothing about this one. Metrics that name no
 * Worker count as this one's.
 */
export function metricsFor(incident: Pick<Incident, "metrics">, worker: string | undefined): MetricsCheck | undefined {
  const { metrics } = incident;
  return worker && metrics && (!metrics.worker || metrics.worker === worker) ? metrics : undefined;
}

/** The ranking scopes of a Worker's Cloudflare changes: its own in scope, the account's unsure. */
export function cloudflareScopes(worker: string): RepoScope[] {
  return [
    { repo: worker, shared: false },
    { repo: CLOUDFLARE_ACCOUNT_REPO, shared: true },
  ];
}

/**
 * One repository's changes as candidates, a change counted once:
 * - A merge commit (2 or more parents), a PR's merge commit, and a squash commit ending "(#n)"
 *   for a listed PR are dropped: the PR stands for them.
 * - A production deployment of a PR's or commit's SHA makes that change a "deploy" at the
 *   earliest such deployment, keeping its link and ref.
 * - Any other deployment is a change of its own, "deploy abc1234", linked to its commit.
 * Links are built here from the repo, unless the raw change carries its own (the recorded history).
 */
export function groupCandidates(raw: RawChanges, repo: string): ChangeCandidate[] {
  const base = `https://github.com/${repo}`;
  const pulls: ChangeCandidate[] = raw.pulls.map((pull) => ({
    repo,
    kind: "pr",
    ref: `PR #${pull.number}`,
    title: pull.title,
    description: pull.description,
    url: pull.url ?? `${base}/pull/${pull.number}`,
    at: pull.mergedAt,
    ...(pull.mergeCommitSha ? { sha: pull.mergeCommitSha.toLowerCase() } : {}),
    prNumber: pull.number,
    files: null,
  }));
  const numbers = new Set(raw.pulls.map((pull) => pull.number));
  const commits: ChangeCandidate[] = raw.commits
    .filter((commit) => {
      if (commit.parents >= 2) return false;
      if (pulls.some((pull) => pull.sha !== undefined && sameSha(pull.sha, commit.sha))) return false;
      const squashed = /\(#(\d+)\)\s*$/.exec(commit.title)?.[1];
      return squashed === undefined || !numbers.has(Number(squashed));
    })
    .map((commit) => ({
      repo,
      kind: "commit",
      ref: `commit ${shortSha(commit.sha)}`,
      title: commit.title,
      description: commit.description,
      url: commit.url ?? `${base}/commit/${commit.sha}`,
      at: commit.at,
      sha: commit.sha.toLowerCase(),
      files: null,
    }));
  const releases: ChangeCandidate[] = raw.releases.map((release) => ({
    repo,
    kind: "release",
    ref: release.tag,
    title: release.name || release.tag,
    description: release.description,
    url: release.url ?? `${base}/releases/tag/${encodeURIComponent(release.tag)}`,
    at: release.publishedAt,
    files: null,
  }));

  const shipped = [...pulls, ...commits];
  const standalone = new Map<string, ChangeCandidate>();
  for (const deployment of raw.deployments) {
    if (!Number.isFinite(Date.parse(deployment.succeededAt))) continue;
    const target = shipped.find((change) => change.sha !== undefined && sameSha(change.sha, deployment.sha));
    if (target) {
      if (target.deployedAt === undefined || earlier(deployment.succeededAt, target.deployedAt)) {
        target.kind = "deploy";
        target.deployedAt = deployment.succeededAt;
        target.environment = deployment.environment;
      }
      continue;
    }
    const sha = deployment.sha.toLowerCase();
    const seen = standalone.get(sha);
    if (seen && !earlier(deployment.succeededAt, seen.at)) continue;
    standalone.set(sha, {
      repo,
      kind: "deploy",
      ref: `deploy ${shortSha(sha)}`,
      title: `Deploy of ${shortSha(sha)} to ${deployment.environment}`,
      description: "",
      url: deployment.url ?? `${base}/commit/${sha}`,
      at: deployment.succeededAt,
      sha,
      deployedAt: deployment.succeededAt,
      environment: deployment.environment,
      files: null,
    });
  }

  const byUrl = new Map<string, ChangeCandidate>();
  for (const change of [...shipped, ...releases, ...standalone.values()]) {
    if (!byUrl.has(change.url)) byUrl.set(change.url, change);
  }
  return [...byUrl.values()];
}

/**
 * GitHub's changes with the Worker's Cloudflare deployments folded in (#19). A Cloudflare
 * deployment whose SHA (from its tag or message) names a GitHub PR or commit is that change's
 * deploy: the GitHub change becomes a "deploy" at the earlier of the two deploy times and carries
 * the Worker version (and the version live before it, rollbackTo, #63), both from its earliest
 * deployment, so the version factor applies to it. Its url stays the key, so people's
 * decisions on it carry over, and the deployment's url becomes one of its aliases, so a decision
 * made while GitHub couldn't be read (the deployment listed on its own) carries over too. Any
 * other Cloudflare change stands on its own, and so does a
 * rollback: putting an old version back isn't a deploy of the old commit's change.
 * The inputs aren't changed.
 */
export function linkWorkerDeploys(github: readonly ChangeCandidate[], cloudflare: readonly ChangeCandidate[]): ChangeCandidate[] {
  const linked = github.map((change) => ({ ...change }));
  /** When the deployment that set a change's Worker version went out, so the earliest one wins. */
  const versionAt = new Map<ChangeCandidate, number>();
  const rest: ChangeCandidate[] = [];
  for (const deploy of cloudflare) {
    const sha = deploy.kind === "deploy" && !isRollbackChange(deploy) ? deploy.sha : undefined;
    const matches = sha ? linked.filter((change) => change.sha !== undefined && sameSha(change.sha, sha)) : [];
    const target = matches.find((change) => change.prNumber !== undefined) ?? matches[0];
    const at = deploy.deployedAt ?? deploy.at;
    const ms = Date.parse(at);
    if (!target || !Number.isFinite(ms)) {
      rest.push(deploy);
      continue;
    }
    target.kind = "deploy";
    // The deployment's own url goes along, so a scan that couldn't read GitHub (and so listed the
    // deployment on its own) and one that could find the same entry (mergeSuspects).
    if (!target.aliases?.includes(deploy.url)) target.aliases = [...(target.aliases ?? []), deploy.url];
    if (target.deployedAt === undefined || earlier(at, target.deployedAt)) target.deployedAt = at;
    const seen = versionAt.get(target);
    if (deploy.workerVersion !== undefined && (seen === undefined || ms < seen)) {
      versionAt.set(target, ms);
      target.workerVersion = deploy.workerVersion;
      if (deploy.versionNumber !== undefined) target.versionNumber = deploy.versionNumber;
      else delete target.versionNumber;
      if (deploy.rollbackTo) target.rollbackTo = { ...deploy.rollbackTo };
      else delete target.rollbackTo;
    }
  }
  return [...linked, ...rest];
}

/** A Cloudflare deployment that put an older version back ("Rolled back acme-checkout to version 41"). */
export function isRollbackChange(change: Pick<ChangeCandidate, "origin" | "kind" | "title">): boolean {
  return change.origin === "cloudflare" && change.kind === "deploy" && /^Rolled back\b/.test(change.title);
}

/** Two SHAs name the same commit: equal, or one a prefix (7 or more characters) of the other. */
function sameSha(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x));
}

function shortSha(sha: string): string {
  return sha.slice(0, 7).toLowerCase();
}

function earlier(a: string, b: string): boolean {
  return Date.parse(a) < Date.parse(b);
}

/** Minutes from when the change landed (its deploy, when it had one) to the anchor; negative after it. */
export function minutesBefore(change: ChangeCandidate, anchorMs: number): number {
  return (anchorMs - Date.parse(change.deployedAt ?? change.at)) / 60_000;
}

export function proximity(minutes: number): number {
  if (!Number.isFinite(minutes)) return 0;
  if (minutes > -ANCHOR_MINUTE) return 0.5 ** (Math.max(minutes, 0) / HALF_LIFE_MIN);
  return -minutes <= AFTER_GRACE_MIN ? AFTER_FACTOR : 0;
}

/**
 * How surely the change is the service's: by the repo's mapping and the files it touched. For a
 * path-scoped repo, any listed file under the path gives 1; no file there gives OUTSIDE_PATH_FACTOR
 * only when the list is complete, and UNSURE_SCOPE_FACTOR when it was cut short. A shared repo
 * without a path is unsure whatever the files say.
 */
export function scopeFactor(change: ChangeCandidate, scope: RepoScope | undefined): number {
  const path = scope?.path?.replace(/^\.\//, "").replace(/\/+$/, "");
  const files = change.files && change.files.length > 0 ? change.files : null;
  if (path) {
    if (!files) return UNSURE_SCOPE_FACTOR;
    if (files.some((file) => file === path || file.startsWith(`${path}/`))) return 1;
    return change.filesIncomplete ? UNSURE_SCOPE_FACTOR : OUTSIDE_PATH_FACTOR;
  }
  return scope?.shared ? UNSURE_SCOPE_FACTOR : 1;
}

/**
 * Low for a change whose every file is docs or tests; 1 when the files aren't known or were cut
 * short, since unread files may not be docs.
 */
export function contentFactor(files: string[] | null, incomplete = false): number {
  return !incomplete && files && files.length > 0 && files.every((file) => DOCS_OR_TESTS.test(file)) ? DOCS_FACTOR : 1;
}

/** Requests and failures by Worker version, as the metrics check stores them (metrics.versions). */
export type VersionShare = NonNullable<MetricsCheck["versions"]>[number];

/**
 * How surely the Worker version a change put live is the one failing, from the metrics' split of
 * requests and failures by version. 1 when the change put no version live, when there is no
 * version data or no failure in it, or when its version isn't in the data; 1 when its version
 * carries VERSION_FAILED_SHARE of the failures or more, or fails at VERSION_RATE_RATIO times the
 * other versions' rate or more; otherwise VERSION_MISMATCH_FACTOR.
 */
export function versionFactor(change: Pick<ChangeCandidate, "workerVersion">, versions?: readonly VersionShare[]): number {
  return versionMatch(change, versions).kind === "other" ? VERSION_MISMATCH_FACTOR : 1;
}

/** How a change's Worker version relates to the failures (#63): the facts versionFactor and the confidence evidence share. */
export type VersionMatch =
  | { kind: "carries"; id: string; share: number }
  | { kind: "faster"; id: string; share: number; ratio: number }
  | { kind: "other" }
  | { kind: "no-data" }
  | { kind: "no-version" }
  | { kind: "not-in-data" };

/**
 * The first that holds: no-data (no versions, an empty list, or no failure in them); no-version
 * (the change put none live); not-in-data; carries (its share of the failures is
 * VERSION_FAILED_SHARE or more); faster (it fails at VERSION_RATE_RATIO times the other versions'
 * rate or more; the ratio is Infinity when they have no failing rate); other.
 */
export function versionMatch(change: Pick<ChangeCandidate, "workerVersion">, versions?: readonly VersionShare[]): VersionMatch {
  if (!versions || versions.length === 0) return { kind: "no-data" };
  const total = count(versions, "failed");
  if (total <= 0) return { kind: "no-data" };
  const id = change.workerVersion?.toLowerCase();
  if (!id) return { kind: "no-version" };
  const own = versions.filter((version) => version.id.toLowerCase() === id);
  if (own.length === 0) return { kind: "not-in-data" };
  const failed = count(own, "failed");
  const share = failed / total;
  if (share >= VERSION_FAILED_SHARE) return { kind: "carries", id, share };
  const requests = count(own, "requests");
  const otherRequests = count(versions, "requests") - requests;
  const ownRate = requests > 0 ? failed / requests : 0;
  const otherRate = otherRequests > 0 ? (total - failed) / otherRequests : 0;
  if (ownRate > 0 && ownRate >= VERSION_RATE_RATIO * otherRate) {
    return { kind: "faster", id, share, ratio: otherRate > 0 ? ownRate / otherRate : Infinity };
  }
  return { kind: "other" };
}

/** A field summed over versions, a missing or negative count read as 0. */
function count(versions: readonly VersionShare[], field: "requests" | "failed"): number {
  return versions.reduce((total, version) => total + (Number.isFinite(version[field]) && version[field] > 0 ? version[field] : 0), 0);
}

export function scoreChange(
  change: ChangeCandidate,
  { anchorMs, scope, versions }: { anchorMs: number; scope?: RepoScope; versions?: readonly VersionShare[] },
): number {
  const score =
    proximity(minutesBefore(change, anchorMs)) *
    KIND_WEIGHT[change.kind] *
    scopeFactor(change, scope) *
    contentFactor(change.files, change.filesIncomplete === true) *
    versionFactor(change, versions);
  return Math.round(score * 100) / 100;
}

/** The ranking scope of a repository, matched regardless of case. */
export function scopeOf(scopes: readonly RepoScope[], repo: string): RepoScope | undefined {
  return scopes.find((scope) => scope.repo.toLowerCase() === repo.toLowerCase());
}

export type RankedChange = { change: ChangeCandidate; score: number };

/**
 * The candidates scoring `min` or more, best first, at most `limit`. Ties go to the change that
 * landed nearer the start, then by url, so the same input always gives the same list.
 */
export function rankChanges(
  candidates: readonly ChangeCandidate[],
  { anchorMs, scopes, versions }: { anchorMs: number; scopes: readonly RepoScope[]; versions?: readonly VersionShare[] },
  { min, limit }: { min: number; limit: number },
): RankedChange[] {
  const nearness = (change: ChangeCandidate) => {
    const minutes = Math.abs(minutesBefore(change, anchorMs));
    return Number.isFinite(minutes) ? minutes : Infinity;
  };
  return candidates
    .map((change) => ({ change, score: scoreChange(change, { anchorMs, scope: scopeOf(scopes, change.repo), versions }) }))
    .filter(({ score }) => score >= min)
    .sort(
      (a, b) =>
        b.score - a.score ||
        nearness(a.change) - nearness(b.change) ||
        (a.change.url < b.change.url ? -1 : a.change.url > b.change.url ? 1 : 0),
    )
    .slice(0, limit);
}
