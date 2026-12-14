import { CloudflareError } from "../signals/types";
import type {
  AuditEntry,
  AuditLogResponse,
  CloudflareClient,
  DashboardLinks,
  Deployment,
  DeploymentsResponse,
  ResultInfo,
  VersionDetail,
  VersionsResponse,
  WorkerVersion,
} from "../signals/types";
import { ACCOUNT_SCOPES, auditPath, deploySettings, notAChange, shortIds } from "./audit-rules.mjs";
import type { ChangeCandidate, ChangeList, ChangeSource } from "./types";

const WORKER_PAGE = 100;
const AUDIT_PAGE = 500;
/** The read calls one list makes at most: the scan gives the client the same budget (CLOUDFLARE_MAX_CALLS). */
const MAX_CALLS = 6;
const MAX_DETAILS = 2;
const MAX_AUDIT_CHANGES = 20;
const MAX_TEXT = 120;
const SAFE_ID = /^[a-z0-9_-]+$/i;
const WORKER_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SHA = /(?<![0-9a-f])[0-9a-f]{7,40}(?![0-9a-f])/i;
const SHAS = new RegExp(SHA.source, "gi");
const WORKER_URI = /\/workers\/(?:scripts|services)\/([^/]+)/;
const AUDIT_ACTIONS = new Set(["create", "update", "delete"]);

/** What the pure helpers need to build candidates. */
export type CloudflareChangeContext = {
  worker: string;
  links: DashboardLinks;
  simulated: boolean;
};

/** Changes from one Worker and its account, using at most six read calls. */
export function cloudflareChanges(
  client: CloudflareClient,
  target: { worker: string; service: string },
  links: DashboardLinks,
) {
  const context: CloudflareChangeContext = { worker: target.worker, links, simulated: client.simulated };
  const script = `/workers/scripts/${target.worker}`;

  return {
    kind: "cloudflare",
    label: client.simulated ? "Cloudflare (simulated)" : "Cloudflare",

    async list(worker, since, until): Promise<ChangeList> {
      if (worker !== target.worker || !WORKER_NAME.test(worker) ||
          !Number.isFinite(since) || !Number.isFinite(until) || since > until) {
        return { candidates: [], partial: false };
      }
      const start = new Date(since).toISOString();
      const end = new Date(until).toISOString();
      const within = (time: string | undefined) => {
        const at = Date.parse(time ?? "");
        return at >= since && at <= until;
      };
      // The version details get the calls the audit log leaves (readDeployments).
      const auditRead = readAudit(client, start, end, within);
      const [workerChanges, audit] = await Promise.all([
        readDeployments(client, script, start, end, within, context, auditRead.then(({ calls }) => calls, () => 0)),
        auditRead,
      ]);
      return {
        candidates: [...workerChanges.candidates, ...auditCandidates(audit.entries, context, workerChanges.deployments)],
        partial: workerChanges.partial || audit.partial,
        ...(audit.notes ? { notes: audit.notes } : {}),
      };
    },

    async files(_worker: string, _change: ChangeCandidate) {
      return null;
    },
  } satisfies ChangeSource;
}

async function readDeployments(
  client: CloudflareClient,
  script: string,
  since: string,
  until: string,
  within: (time: string | undefined) => boolean,
  context: CloudflareChangeContext,
  /** How many calls the audit log's read made, once it is done. */
  auditCalls: Promise<number>,
): Promise<ChangeList & { deployments: Deployment[] }> {
  const [deployPage, versionPage] = await Promise.all([
    client.get<DeploymentsResponse>(`${script}/deployments`, { since, until, per_page: WORKER_PAGE }),
    client.get<VersionsResponse>(`${script}/versions`, { per_page: WORKER_PAGE }),
  ]);
  const deployItems = deployPage.result?.deployments;
  const versionItems = versionPage.result?.items;
  const deployments = orderedDeployments(deployItems ?? []);
  const versions = new Map((versionItems ?? []).filter((item) => item?.id).map((item) => [item.id, item]));
  let partial = !deployItems || pageMayContinue(deployItems.length, WORKER_PAGE, deployPage.result_info);
  const versionsCut = !versionItems || pageMayContinue(versionItems.length, WORKER_PAGE, versionPage.result_info);

  // `since` leaves out the deployment the window's first one replaced. Read it, once, whenever the
  // window holds a deployment (#63): the first one, often the bad one, can be rolled back to it,
  // and a first one that may itself be a rollback is named against it.
  let detailBudget = MAX_DETAILS;
  let prior: Deployment | undefined;
  const first = deployments[0];
  const firstMayRollBack = first !== undefined && within(first.created_on) && mayRollBack(first, versions);
  if (first && within(first.created_on)) {
    try {
      const before = await client.get<DeploymentsResponse>(`${script}/deployments`, {
        until: new Date(Date.parse(since) - 1).toISOString(),
        per_page: WORKER_PAGE,
      });
      // The newest one, whichever order the API lists them in.
      prior = orderedDeployments(before.result?.deployments ?? [])
        .filter((deployment) => Date.parse(deployment.created_on) < Date.parse(first.created_on))
        .at(-1);
      if (prior) deployments.unshift(prior);
    } catch (error) {
      // Losing it only leaves the first deployment without a rollback, unless the first may itself
      // be a rollback: then it counts as it did before #63, since that one can't be named.
      if (firstMayRollBack) {
        if (stopped(error)) partial = true;
        else if (!unavailable(error)) throw error;
      }
    }
    // Six calls in all: the deployments, the versions and this read, then the audit log's pages,
    // and version details in what is left, up to MAX_DETAILS.
    detailBudget = Math.min(MAX_DETAILS, MAX_CALLS - 3 - (await auditCalls));
  }

  // Spend detail calls on the newest candidates missing a message or a tag. A rollback needs
  // none: its title names only the version, and its old version's SHA isn't folded.
  const detailIds = new Set<string>();
  for (let index = deployments.length - 1; index >= 0 && detailIds.size < detailBudget; index--) {
    const deployment = deployments[index]!;
    const previous = deployments[index - 1];
    if (!within(deployment.created_on) || (previous && rolledBack(previous, deployment, versions))) continue;
    const selected = selectedVersion(previous, deployment, versions);
    if (!selected || !safeId(selected.version_id)) continue;
    const fields = annotations(deployment, versions.get(selected.version_id));
    if (!fields.message || !fields.tag) detailIds.add(selected.version_id);
  }
  const details = await Promise.allSettled([...detailIds].map((id) =>
    client.get<VersionDetail>(`${script}/versions/${id}`),
  ));
  for (const detail of details) {
    if (detail.status === "fulfilled") {
      const version = detail.value.result;
      if (version?.id) {
        const listed = versions.get(version.id);
        versions.set(version.id, { ...listed, ...version, annotations: { ...listed?.annotations, ...version.annotations } });
      }
      continue;
    }
    const error: unknown = detail.reason;
    if (stopped(error)) partial = true;
    else if (!unavailable(error)) throw error;
  }
  // A long-lived Worker always fills the versions page; that matters only when a deployment
  // compared here (one in the window, or the one before it) names a version the page lacks. The
  // one read from before the window is compared only when the first may be a rollback: as a
  // rollback target alone, its version's SHA is a detail it can go without.
  const compared = deployments.filter((deployment, index) => (deployment !== prior || firstMayRollBack) &&
    (within(deployment.created_on) || within(deployments[index + 1]?.created_on)));
  if (versionsCut && compared.some((deployment) =>
    (deployment.versions ?? []).some((item) => item?.version_id && !versions.has(item.version_id)))) partial = true;
  const candidates = deploymentCandidates(deployments, [...versions.values()], context).filter(({ at }) => within(at));
  return { candidates, partial, deployments };
}

/** A full cutover to a version older than one that already existed may roll back what came before. */
function mayRollBack(deployment: Deployment, versions: ReadonlyMap<string, WorkerVersion>): boolean {
  const target = deployment.versions?.[0];
  if (deployment.versions?.length !== 1 || !target?.version_id || target.percentage !== 100) return false;
  const number = versionNumber(versions.get(target.version_id));
  const at = Date.parse(deployment.created_on);
  return number !== undefined && [...versions.values()].some((version) =>
    (versionNumber(version) ?? 0) > number && !(Date.parse(version.metadata?.created_on ?? "") >= at));
}

/** The audit entries read in the window, before they become candidates, and the calls it made. */
type AuditRead = { entries: AuditEntry[]; partial: boolean; notes?: string[]; calls: number };

async function readAudit(
  client: CloudflareClient,
  since: string,
  before: string,
  within: (time: string | undefined) => boolean,
): Promise<AuditRead> {
  // Views are dropped below anyway; asking Cloudflare to leave them out keeps reads from filling
  // the two pages. An API that refuses the filter (a 400) is asked once more without it.
  let filtered = true;
  let calls = 0;
  const read = (cursor?: string) => {
    calls++;
    return client.get<AuditLogResponse>("/logs/audit", {
      since, before, limit: AUDIT_PAGE, direction: "desc",
      ...(filtered ? { "action_type.not": "view" } : {}),
      ...(cursor ? { cursor } : {}),
    });
  };
  const entries = new Map<string, AuditEntry>();
  const kept = () => [...entries.values()];
  let cursor: string | undefined;
  let partial = false;
  for (let page = 0; page < 2; page++) {
    let response: AuditLogResponse;
    try {
      try {
        response = await read(cursor);
      } catch (error) {
        if (page > 0 || !filtered || !(error instanceof CloudflareError && error.status === 400)) throw error;
        filtered = false;
        response = await read(cursor);
      }
    } catch (error) {
      // A token without Audit Logs Read gets a 403 every time: that is a note, not a limit, so the
      // scan isn't partial for it. Losing a later page does cut the list short.
      if (unavailable(error)) {
        return { entries: kept(), partial: page > 0, notes: ["Cloudflare audit log unavailable."], calls };
      }
      if (stopped(error)) {
        return { entries: kept(), partial: true, notes: ["Cloudflare audit log read cut short."], calls };
      }
      throw error;
    }
    const items = response.result;
    if (!items) return { entries: kept(), partial: true, notes: ["Cloudflare audit log response was incomplete."], calls };
    for (const item of items) if (within(item?.action?.time)) entries.set(item.id, item);
    cursor = response.result_info?.cursor;
    // Only the last page read says whether more may follow: a full first page whose cursor led
    // to a last one lost nothing.
    partial = Boolean(cursor) || pageMayContinue(items.length, AUDIT_PAGE, response.result_info);
    if (!cursor) break;
  }
  return { entries: kept(), partial, calls };
}

function pageMayContinue(count: number, size: number, info?: ResultInfo): boolean {
  return count >= (info?.per_page || size) ||
    (info?.total_pages ?? 0) > (info?.page ?? 1) ||
    (info?.total_count ?? 0) > count;
}

function unavailable(error: unknown): boolean {
  return error instanceof CloudflareError &&
    (error.kind === "forbidden" || error.kind === "not_found" || error.status === 403 || error.status === 404);
}

function stopped(error: unknown): boolean {
  return error instanceof CloudflareError && (error.kind === "budget" || error.kind === "timeout");
}

/** Deployments as candidates, compared in order of creation. */
export function deploymentCandidates(
  deployments: readonly Deployment[],
  versions: readonly WorkerVersion[],
  context: CloudflareChangeContext,
): ChangeCandidate[] {
  const byId = new Map(versions.filter((item) => item?.id).map((version) => [version.id, version]));
  const { worker, links, simulated } = context;
  return orderedDeployments(deployments).flatMap((deployment, index, ordered) => {
    const previous = ordered[index - 1];
    const selected = selectedVersion(previous, deployment, byId);
    if (!selected || !safeId(deployment.id) || !safeId(selected.version_id)) return [];
    const id = selected.version_id;
    const version = byId.get(id);
    const number = versionNumber(version);
    const short = id.slice(0, 7);
    const { message, sha } = annotations(deployment, version);
    const share = selected.percentage;
    const traffic = Number.isFinite(share) && share > 0 && share < 100 ? ` to ${share}% of traffic` : "";
    // A rollback puts an older version back, so it shares that version with the deployment that
    // first shipped it: its ref says what it was, so people can name either one in chat.
    const rollback = previous !== undefined && rolledBack(previous, deployment, byId);
    // Rolling a rollback "back" would put the newer version it replaced live again, and a
    // deployment a later one already rolled back or replaced has nothing left to roll back.
    const rollbackTo = rollback || !stillLive(deployment, id, ordered.at(-1)) ? undefined : versionLiveBefore(previous, id, byId, worker);
    const title = rollback
      ? `Rolled back ${worker} to version ${number}`
      : `Deployed version ${number ?? short} of ${worker}${traffic}${message ? `: ${cap(message)}` : ""}`;
    return [{
      repo: worker,
      kind: "deploy",
      ref: `${rollback ? "rollback" : "deploy"} ${short}`,
      title,
      description: cap(cleanText(version?.metadata?.source) || cleanText(deployment.source)),
      url: `${links.deployments}#${deployment.id}`,
      at: deployment.created_on,
      deployedAt: deployment.created_on,
      workerVersion: id,
      ...(number !== undefined ? { versionNumber: number } : {}),
      ...(sha ? { sha: sha.toLowerCase() } : {}),
      ...(rollbackTo ? { rollbackTo } : {}),
      files: null,
      origin: "cloudflare",
      ...(simulated ? { simulated: true } : {}),
    }];
  });
}

/**
 * The version rolling a deployment back would put live (#63): the one the deployment before it had
 * live on its own, at 100%, when it isn't this deployment's. None when that deployment split
 * traffic between versions, or there was none. Its SHA is from its tag or message.
 */
function versionLiveBefore(
  previous: Deployment | undefined,
  selectedId: string,
  byId: ReadonlyMap<string, WorkerVersion>,
  worker: string,
): ChangeCandidate["rollbackTo"] {
  const live = previous?.versions?.length === 1 ? previous.versions[0] : undefined;
  if (!previous || !live || live.percentage !== 100 || !safeId(live.version_id) || live.version_id === selectedId) return undefined;
  const { sha } = annotations(previous, byId.get(live.version_id));
  return { worker, versionId: live.version_id, ...(sha ? { sha: sha.toLowerCase() } : {}) };
}

/**
 * The deployment's version still runs (#63): the deployment is the newest read, or the newest still
 * gives that version some traffic (a rollout stepped up or promoted, or a rollback to it).
 * Deployments after the window's end aren't read, so a later rollback or fix isn't seen.
 */
function stillLive(deployment: Deployment, versionId: string, newest: Deployment | undefined): boolean {
  return newest === deployment || (newest?.versions ?? []).some((item) => item?.version_id === versionId && item.percentage > 0);
}

function orderedDeployments(deployments: readonly Deployment[]): Deployment[] {
  return deployments.filter((deployment) => Number.isFinite(Date.parse(deployment?.created_on ?? "")))
    .sort((a, b) => Date.parse(a.created_on) - Date.parse(b.created_on));
}

function versionNumber(version: WorkerVersion | undefined): number | undefined {
  return version && Number.isFinite(version.number) ? version.number : undefined;
}

function safeId(id: unknown): id is string {
  return typeof id === "string" && SAFE_ID.test(id);
}

/** Prefer a version new to the split, then the newest known version. */
function selectedVersion(
  previous: Deployment | undefined,
  deployment: Deployment,
  versions: ReadonlyMap<string, WorkerVersion>,
): Deployment["versions"][number] | undefined {
  const active = (deployment.versions ?? []).filter((version) => version?.version_id);
  const prior = new Set(previous?.versions?.map((version) => version?.version_id));
  const added = active.filter((version) => !prior.has(version.version_id));
  const choices = added.length > 0 ? added : active;
  return choices.sort((a, b) =>
    (versionNumber(versions.get(b.version_id)) ?? 0) - (versionNumber(versions.get(a.version_id)) ?? 0) ||
    (b.percentage ?? 0) - (a.percentage ?? 0),
  )[0];
}

function annotations(deployment: Deployment, version: WorkerVersion | undefined) {
  const versionTag = cleanText(version?.annotations?.["workers/tag"]);
  const deployTag = cleanText(deployment.annotations?.["workers/tag"]);
  const versionMessage = cleanText(version?.annotations?.["workers/message"]);
  const deployMessage = cleanText(deployment.annotations?.["workers/message"]);
  return {
    message: deployMessage || versionMessage,
    tag: versionTag || deployTag,
    sha: versionTag.match(SHA)?.[0] ?? deployTag.match(SHA)?.[0] ?? messageSha(deployMessage) ?? messageSha(versionMessage),
  };
}

/**
 * The first SHA in a message that isn't only digits: "Release 20261213" names no commit (#63). A
 * tag's SHA is trusted whatever its digits, since tags carry the commit's hash.
 */
function messageSha(message: string): string | undefined {
  return message.match(SHAS)?.find((run) => !/^\d+$/.test(run));
}

/**
 * Audit entries as config candidates, newest first, with at most 20 kept. `deployments` are this
 * Worker's: the settings, subdomain and schedules writes `wrangler deploy` sends right after one are part of it.
 */
export function auditCandidates(
  entries: readonly AuditEntry[],
  context: CloudflareChangeContext,
  deployments: readonly Deployment[] = [],
): ChangeCandidate[] {
  const { worker, links, simulated } = context;
  const deployed = deployments.map((deployment) => Date.parse(deployment?.created_on ?? "")).filter(Number.isFinite);
  const seen = new Set<string>();
  const kept = entries.flatMap((entry) => {
    const action = entry?.action;
    const at = Date.parse(action?.time ?? "");
    if (!action || !AUDIT_ACTIONS.has(action.type) || action.result !== "success" ||
        !safeId(entry.id) || seen.has(entry.id) || !Number.isFinite(at) || notAChange(entry)) return [];
    const uri = auditPath(entry.raw?.uri);
    const named = auditWorker(entry, uri);
    if (named && named !== worker) return [];
    const scope = cleanText(entry.resource?.scope).toLowerCase();
    if (!named && scope && !ACCOUNT_SCOPES.includes(scope)) return [];
    if (deploySettings(entry, deployed)) return [];
    seen.add(entry.id);
    return [{ entry, named, at }];
  }).sort((a, b) => b.at - a.at).slice(0, MAX_AUDIT_CHANGES);
  // Named by the end of the id: audit ids are UUIDv7, whose start is a timestamp.
  const refs = shortIds(kept.map(({ entry }) => entry.id));
  return kept.map(({ entry, named }, index): ChangeCandidate => {
    const { action } = entry;
    const type = cleanText(entry.resource?.type);
    return {
      repo: named ? worker : "Cloudflare account",
      kind: "config",
      ref: `config ${refs[index]}`,
      title: cap(cleanText(action.description) || `${action.type} ${type || "configuration"}`),
      description: "",
      url: `${links.auditLog}#${entry.id}`,
      at: action.time,
      files: null,
      origin: "cloudflare",
      ...(simulated ? { simulated: true } : {}),
    };
  });
}

/** A Worker name comes from the script or service path, or the ID of a Worker resource. */
function auditWorker(entry: AuditEntry, uri: string): string | undefined {
  const fromPath = WORKER_URI.exec(uri)?.[1];
  if (fromPath) {
    try {
      return decodeURIComponent(fromPath);
    } catch {
      return fromPath;
    }
  }
  const type = cleanText(entry.resource?.type).toLowerCase();
  const id = entry.resource?.id;
  const product = cleanText(entry.resource?.product).toLowerCase();
  if (id && WORKER_NAME.test(id) &&
      (/^workers?(?:[_ -](?:script|service|settings|secrets?))?$/.test(type) ||
        (/^workers?$/.test(product) && /^(?:script|service|settings)$/.test(type)))) return id;
  return undefined;
}

/** A full cutover to an older version is a rollback, including from a split deployment. */
export function isRollback(prev: Deployment, next: Deployment, versions: readonly WorkerVersion[]): boolean {
  return rolledBack(prev, next, new Map(versions.filter((item) => item?.id).map((version) => [version.id, version])));
}

function rolledBack(prev: Deployment, next: Deployment, versions: ReadonlyMap<string, WorkerVersion>): boolean {
  const target = next.versions?.[0];
  if (next.versions?.length !== 1 || !target?.version_id || target.percentage !== 100) return false;
  const number = versionNumber(versions.get(target.version_id));
  return number !== undefined && (prev.versions ?? []).some((version) =>
    (versionNumber(versions.get(version?.version_id)) ?? 0) > number,
  );
}

/** Strip addresses before extracting a SHA, clipping text or returning a candidate. */
function cleanText(value: unknown): string {
  return typeof value === "string"
    ? value.replace(/[^\s<>()\[\],;:"@]+@[^\s<>()\[\],;:"@]+/g, "[redacted]")
      .replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
    : "";
}

function cap(value: string): string {
  return value.length <= MAX_TEXT ? value : `${value.slice(0, MAX_TEXT - 1).trimEnd()}…`;
}
