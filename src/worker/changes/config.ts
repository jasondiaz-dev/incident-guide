/**
 * GitHub settings (#17), and whether an incident's changes come from real GitHub, the recorded
 * stand-in, or nowhere. Real GitHub follows the channels' rule (#14): only CHANNELS_WORKSPACE's
 * incidents read the repositories, so public visitors never make the Guide read a private repo,
 * and every other workspace gets the stand-in when SIMULATED_CHANNELS lists "github".
 *
 * Cloudflare's changes (#19: the Worker's deployments and the account's audit log) come with the
 * metrics: the plan reads the Worker metricsPlan picks (src/worker/signals/config.ts), real or
 * simulated, so the changes and the metrics always describe the same Worker.
 */
import { normalizeService, type Incident } from "../../shared/incident";
import { channelSettings, simulates } from "../channels/config";
import { metricsPlan } from "../signals/config";
import type { CloudflareTarget } from "../signals/types";
import { metricsFor, scanAnchor } from "./score";
import { SIMULATED_REPOSITORY, SIMULATED_SERVICE } from "./fixture";
import type { RepoScope } from "./types";

/**
 * Read by casting env, like the channel secrets (see .dev.vars.example). The token and the
 * repositories apply only to CHANNELS_WORKSPACE's incidents. Set locally in .dev.vars, and in
 * production with `npx wrangler secret put`.
 */
export type ChangeSettings = {
  /** A fine-grained, read-only token (github_pat_...) for the mapped repositories. */
  GITHUB_TOKEN?: string;
  /** Which repositories each service lives in: "checkout=acme/checkout; payments=acme/platform:services/payments". */
  GITHUB_REPOSITORIES?: string;
  /**
   * How far back from the start to look, in hours: 1 to 168, default 24. For every workspace, the
   * simulated history included.
   */
  CHANGE_WINDOW_HOURS?: string | number;
};

export function changeSettings(env: Env): ChangeSettings {
  return env as unknown as ChangeSettings;
}

/** Repositories per service: enough for a monorepo plus the service's own, within a scan's budget. */
export const MAX_REPOS_PER_SERVICE = 2;
export const DEFAULT_WINDOW_HOURS = 24;
export const MAX_WINDOW_HOURS = 168;

/** "owner/repo" as GitHub allows them; the GitHub client checks it again before any request. */
export const REPO_NAME = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

/**
 * GITHUB_REPOSITORIES as a map from service to repositories. Entries are separated by ";" or new
 * lines, each "service=owner/repo[:path][,owner/repo[:path]]". Service names are normalized the
 * way set_service stores them, so "Checkout API" is "checkout-api". A bad entry, repository or
 * path is dropped with a warning that names it; at most MAX_REPOS_PER_SERVICE repositories per
 * service are kept. A repository mapped to more than one service is marked shared.
 */
export function parseRepositories(text: string | undefined): Map<string, RepoScope[]> {
  const map = new Map<string, RepoScope[]>();
  for (const raw of (text ?? "").split(/[;\n]/)) {
    const entry = raw.trim();
    if (!entry) continue;
    const equals = entry.indexOf("=");
    const service = equals > 0 ? normalizeService(entry.slice(0, equals)) : null;
    if (!service) {
      warn(`GITHUB_REPOSITORIES: dropped "${entry}"; write it as service=owner/repo.`);
      continue;
    }
    const scopes = map.get(service) ?? [];
    for (const spec of entry.slice(equals + 1).split(",").map((part) => part.trim()).filter(Boolean)) {
      const scope = parseScope(spec);
      if (!scope) {
        warn(`GITHUB_REPOSITORIES: dropped "${spec}" for ${service}; write it as owner/repo or owner/repo:path/in/repo.`);
      } else if (scopes.some((known) => known.repo.toLowerCase() === scope.repo.toLowerCase())) {
        warn(`GITHUB_REPOSITORIES: dropped "${spec}" for ${service}; that repository is already mapped to it.`);
      } else if (scopes.length >= MAX_REPOS_PER_SERVICE) {
        warn(`GITHUB_REPOSITORIES: dropped "${spec}" for ${service}; a service maps to at most ${MAX_REPOS_PER_SERVICE} repositories.`);
      } else {
        scopes.push(scope);
      }
    }
    if (scopes.length > 0) map.set(service, scopes);
    else if (!map.has(service)) warn(`GITHUB_REPOSITORIES: dropped "${entry}"; it names no repository.`);
  }

  const services = new Map<string, number>();
  for (const scopes of map.values()) {
    for (const { repo } of scopes) services.set(repo.toLowerCase(), (services.get(repo.toLowerCase()) ?? 0) + 1);
  }
  for (const scopes of map.values()) {
    for (const scope of scopes) scope.shared = (services.get(scope.repo.toLowerCase()) ?? 0) > 1;
  }
  return map;
}

/** "owner/repo" or "owner/repo:path/in/repo"; null when either part isn't valid. */
function parseScope(spec: string): RepoScope | null {
  const colon = spec.indexOf(":");
  const repo = colon < 0 ? spec : spec.slice(0, colon);
  if (!REPO_NAME.test(repo)) return null;
  if (colon < 0) return { repo, shared: false };
  const path = spec.slice(colon + 1).trim().replace(/\/+$/, "");
  const valid =
    path !== "" &&
    !path.startsWith("/") &&
    !/[\\\u0000-\u001f]/.test(path) &&
    !path.split("/").some((part) => part === ".." || part === "");
  return valid ? { repo, path, shared: false } : null;
}

/** A warning that never prints a token, even one pasted into the wrong setting. */
function warn(message: string): void {
  console.warn(message.replace(/\b(?:github_pat_|gh[opsur]_)[A-Za-z0-9_]+/g, "[token]").slice(0, 300));
}

/** CHANGE_WINDOW_HOURS as whole hours from 1 to 168; 24 when unset or not a number. */
export function windowHours(env: Env): number {
  const raw = changeSettings(env).CHANGE_WINDOW_HOURS;
  const hours = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(hours)) return DEFAULT_WINDOW_HOURS;
  return Math.min(MAX_WINDOW_HOURS, Math.max(1, Math.round(hours)));
}

/** Where an incident's changes come from, and what to read there. */
export type ScanPlan = {
  /** GitHub's part: real, the recorded stand-in, or "none" when only Cloudflare is read. */
  source: "github" | "simulated" | "none";
  /** Only for real GitHub. */
  token?: string;
  service: string;
  /** The repositories to read; empty when `source` is "none". */
  scopes: RepoScope[];
  windowHours: number;
  /** Every source the plan reads is a stand-in; each change also says whether it is simulated. */
  simulated: boolean;
  /** The Worker whose deployments and account audit log are read (#19), when Cloudflare is. */
  cloudflare?: CloudflareTarget;
  /** Why GitHub isn't read, when only Cloudflare is (`source` "none"); the skip text GitHub alone would give. */
  githubSkip?: string;
  /**
   * The repositories mapped to the service, for commit links: set only when Cloudflare is read
   * live (a deployment's commit is then real), with or without a GitHub token. Never a stand-in.
   */
  linkRepos?: string[];
};

/** A plan, or why there is nothing to scan (shown as the scan's detail). */
export type ChangePlan = ScanPlan | { skip: string };

/**
 * GitHub's part and Cloudflare's, skipped only when neither has anything to read (with GitHub's
 * skip text). GitHub: real GitHub needs GITHUB_TOKEN, an incident in CHANNELS_WORKSPACE and its
 * service mapped in GITHUB_REPOSITORIES; otherwise the recorded stand-in, when SIMULATED_CHANNELS
 * lists "github", which covers only checkout; otherwise GitHub isn't connected. Cloudflare: the
 * Worker metricsPlan picks for the metrics, real or simulated.
 */
export function changePlan(env: Env, incident: Pick<Incident, "service" | "workspace">): ChangePlan {
  if (!incident.service) return { skip: "Waiting for the affected service" };
  const service = normalizeService(incident.service) ?? incident.service;
  let mapped: Map<string, RepoScope[]> | undefined;
  const mappedRepositories = () => (mapped ??= parseRepositories(changeSettings(env).GITHUB_REPOSITORIES));
  const github = githubPlan(env, incident, service, mappedRepositories);
  const cloudflare = cloudflareTarget(env, incident);
  if (!cloudflare) return github;
  const repos = cloudflare.source === "cloudflare" ? (mappedRepositories().get(service) ?? []).map((scope) => scope.repo) : [];
  const linkRepos = repos.length > 0 ? { linkRepos: repos } : {};
  if ("skip" in github) {
    return {
      source: "none",
      service,
      scopes: [],
      windowHours: windowHours(env),
      simulated: cloudflare.source === "simulated",
      cloudflare,
      githubSkip: github.skip,
      ...linkRepos,
    };
  }
  return { ...github, simulated: github.simulated && cloudflare.source === "simulated", cloudflare, ...linkRepos };
}

let planFailureWarned = false;

/**
 * The Worker to read Cloudflare changes from, or null when Cloudflare is skipped. A metricsPlan
 * that throws skips Cloudflare too (warned once per isolate), so it can never break GitHub's part.
 */
function cloudflareTarget(env: Env, incident: Pick<Incident, "service" | "workspace">): CloudflareTarget | null {
  try {
    const plan = metricsPlan(env, incident);
    return "skip" in plan ? null : plan;
  } catch (error) {
    if (!planFailureWarned) {
      planFailureWarned = true;
      const message = error instanceof Error ? error.message : String(error);
      // Long runs of token-like characters are cut, in case a setting's value reached the message.
      console.warn("Cloudflare changes are skipped: planning them failed:", message.replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]").slice(0, 200));
    }
    return null;
  }
}

/** GitHub's part of the plan (#17), or why GitHub is skipped. */
function githubPlan(
  env: Env,
  incident: Pick<Incident, "workspace">,
  service: string,
  mapped: () => Map<string, RepoScope[]>,
): ScanPlan | { skip: string } {
  const { GITHUB_TOKEN } = changeSettings(env);
  const { CHANNELS_WORKSPACE } = channelSettings(env);
  const token = GITHUB_TOKEN?.trim();
  if (token && CHANNELS_WORKSPACE && incident.workspace === CHANNELS_WORKSPACE) {
    if (!token.startsWith("github_pat_")) {
      console.warn("GITHUB_TOKEN isn't a fine-grained token, so GitHub changes are skipped. Use a read-only fine-grained token.");
      return { skip: "GITHUB_TOKEN must be a fine-grained, read-only token" };
    }
    const scopes = mapped().get(service);
    if (!scopes) return { skip: `No repository is mapped to ${service}` };
    return { source: "github", token, service, scopes, windowHours: windowHours(env), simulated: false };
  }
  if (simulates(env, "github")) {
    if (service !== SIMULATED_SERVICE) {
      return { skip: `No repository is mapped to ${service} (simulated GitHub covers ${SIMULATED_SERVICE})` };
    }
    return {
      source: "simulated",
      service,
      scopes: [{ repo: SIMULATED_REPOSITORY, shared: false }],
      windowHours: windowHours(env),
      simulated: true,
    };
  }
  return { skip: "GitHub isn't connected" };
}

/**
 * What a scan with this plan looks at: the source, service, start (to the minute: the metric
 * onset once known, see scanAnchor), window and repositories, and the Cloudflare source and Worker
 * when Cloudflare is read. A scan whose inputs match the last one's has nothing new to find.
 */
export function scanInputs(plan: ScanPlan, incident: Pick<Incident, "startedAt" | "metrics">): string {
  const anchor = scanAnchor(incident);
  return JSON.stringify([
    plan.source,
    plan.service,
    Number.isFinite(anchor) ? new Date(anchor).toISOString().slice(0, 16) : "",
    plan.windowHours,
    plan.scopes.map(({ repo, path }) => (path ? `${repo}:${path}` : repo)),
    ...(plan.cloudflare ? [cloudflareInputs(plan.cloudflare, incident)] : []),
  ]);
}

/**
 * Cloudflare's part of the inputs: the source and Worker, then "onset" once this Worker's metric
 * onset is known. An onset in the start's own minute leaves the anchor as it was, but the version
 * split read with it is new to the ranking (versionFactor), so the scan looks once more. The
 * onset is kept by later reads, so this changes once and can't loop.
 */
function cloudflareInputs(target: CloudflareTarget, incident: Pick<Incident, "metrics">): string[] {
  const onset = metricsFor(incident, target.worker)?.onset;
  return [target.source, target.worker, ...(onset && Number.isFinite(Date.parse(onset)) ? ["onset"] : [])];
}
