/**
 * Real GitHub (#17): recent changes read from GitHub's REST API, only for CHANNELS_WORKSPACE's
 * incidents and only with a fine-grained, read-only token (see config.ts).
 *
 * get() is this module's only request, and it has no method parameter: the Guide can only read.
 * A scan has a budget of calls and a deadline, because a Worker invocation has a limited number of
 * subrequests (50 on Workers Free) that outbox deliveries and the reasons call share.
 *
 * What it reads, checked against docs.github.com on 2026-12-05:
 * - GET /repos/{owner}/{repo}/commits?since&until&per_page=100: the default branch's commits.
 *   GitHub's `since` means "last updated after", so the commit time is filtered here too.
 * - GET /repos/{owner}/{repo}/pulls?state=closed&sort=updated&direction=desc&per_page=30
 * - GET /repos/{owner}/{repo}/releases?per_page=20
 * - GET /repos/{owner}/{repo}/deployments?per_page=100 (preview deployments share the list), then
 *   GET /repos/{owner}/{repo}/deployments/{id}/statuses?per_page=10 for the two newest production
 *   ones in the window.
 * - Files: GET /repos/{owner}/{repo}/pulls/{n}/files?per_page=100 and
 *   GET /repos/{owner}/{repo}/commits/{sha}?per_page=100. One page only, since the scan's calls
 *   are shared by every mapped repository. A full page may have more files after it, so that
 *   list is reported as incomplete and the ranking never reads it as the whole change.
 * Each list is one page, newest first. A full page whose oldest item isn't older than the window
 * may have left changes in the window unread, so the result is partial: a partial scan never marks
 * a change outdated.
 * No author or user field is read. API version 2022-11-28 is pinned because 2026-03-10 drops
 * merge_commit_sha from pull requests, which ties a PR to its merge commit and its deployments;
 * GitHub supports 2022-11-28 until 2028-03-10.
 */
import { REPO_NAME } from "./config";
import { groupCandidates } from "./score";
import {
  GitHubError,
  type ChangeCandidate,
  type ChangeFiles,
  type ChangeSource,
  type RawChanges,
  type RawCommit,
  type RawDeployment,
  type RawPull,
  type RawRelease,
} from "./types";

export const GITHUB_API = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";
/** GitHub rejects requests without a User-Agent; it asks for the application's name. */
export const USER_AGENT = "incident-guide";
/** GitHub requests one scan may make, and how long it may take. */
export const MAX_CALLS = 20;
export const SCAN_DEADLINE_MS = 45_000;
const CALL_TIMEOUT_MS = 8_000;
const MAX_TITLE = 120;
const MAX_DESCRIPTION = 600;
/** Files read per change, in one page; 100 is GitHub's most for both file endpoints. */
const MAX_FILES = 100;
const MAX_FILENAME = 200;
/** Production deployments per repository whose statuses are read, newest first. */
const MAX_DEPLOYMENTS = 2;
/** Items each list reads, in its one page; 100 is GitHub's most. */
const PER_PAGE = { commits: 100, pulls: 30, releases: 20, deployments: 100 } as const;
/** How long to wait after a rate limit that names no time, as GitHub's docs advise. */
const RATE_LIMIT_WAIT_MS = 60_000;

const SHA = /^[0-9a-f]{7,64}$/i;

export type GitHubBudget = {
  maxCalls: number;
  /** Epoch milliseconds after which no request starts. */
  deadline: number;
  /** The clock, for tests. */
  now?: () => number;
};

type Json = Record<string, unknown>;
type Query = Record<string, string | number>;

/** A change source over the GitHub REST API, reading with `token` within `budget`. */
export function githubSource(token: string, { maxCalls, deadline, now = Date.now }: GitHubBudget): ChangeSource {
  let calls = 0;

  /** The only request this module makes: a GET to api.github.com, never following a redirect. */
  async function get(repo: string, path: readonly (string | number)[], query: Query = {}): Promise<unknown> {
    const [owner, name] = checkedRepo(repo);
    if (calls >= maxCalls) throw new GitHubError("budget", `The scan reached its limit of ${maxCalls} GitHub requests.`);
    const left = deadline - now();
    if (left <= 0) throw new GitHubError("timeout", "GitHub didn't answer within the scan's time limit.");
    calls += 1;

    const url = new URL(`/repos/${[owner, name, ...path].map((part) => encodeURIComponent(String(part))).join("/")}`, GITHUB_API);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": GITHUB_API_VERSION,
          "User-Agent": USER_AGENT,
        },
        // A redirect is reported as "moved" below rather than followed with the token.
        redirect: "manual",
        signal: AbortSignal.timeout(Math.min(CALL_TIMEOUT_MS, left)),
      });
    } catch (error) {
      const kind = error instanceof Error ? error.name : "";
      if (kind === "TimeoutError" || kind === "AbortError") throw new GitHubError("timeout", "GitHub didn't answer in time.");
      throw new GitHubError("http", "GitHub couldn't be reached.");
    }
    if (!response.ok) throw await failure(response, repo, now());
    try {
      return await response.json();
    } catch {
      throw new GitHubError("bad_response", `GitHub sent a response for ${repo} that couldn't be read.`, { status: response.status });
    }
  }

  /**
   * The repository's production deployments that succeeded in the window: the two newest created
   * in it, so a deployment after the window's end never takes the place of one before.
   */
  async function deployments(repo: string, since: number, within: (iso: string | undefined) => boolean) {
    const page = items(await get(repo, ["deployments"], { per_page: PER_PAGE.deployments }), repo);
    const production = page
      .flatMap((item) => {
        const id = item.id;
        const sha = text(item.sha);
        const environment = text(item.environment);
        const createdAt = text(item.created_at);
        if (typeof id !== "number" || !Number.isSafeInteger(id) || !sha || !SHA.test(sha) || !environment) return [];
        if (!within(createdAt)) return [];
        if (item.production_environment !== true && !/^prod(uction)?$/i.test(environment)) return [];
        return [{ id, sha, environment, createdAt: createdAt! }];
      })
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, MAX_DEPLOYMENTS);

    const statuses = await Promise.allSettled(
      production.map((deployment) => get(repo, ["deployments", deployment.id, "statuses"], { per_page: 10 })),
    );
    const list: RawDeployment[] = [];
    let partial = fullPage(page, PER_PAGE.deployments, since, (item) => text(item.created_at));
    statuses.forEach((result, index) => {
      if (result.status === "rejected") {
        if (!cutShort(result.reason)) throw result.reason;
        partial = true;
        return;
      }
      const succeededAt = items(result.value, repo)
        .filter((status) => status.state === "success")
        .map((status) => text(status.created_at))
        .filter((at): at is string => within(at))
        .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
      const { sha, environment } = production[index]!;
      if (succeededAt) list.push({ sha, environment, succeededAt });
    });
    return { list, partial };
  }

  return {
    kind: "github",
    label: "GitHub",

    async list(repo, since, until) {
      checkedRepo(repo);
      if (!Number.isFinite(since) || !Number.isFinite(until) || since > until) return { candidates: [], partial: false };
      const within = (iso: string | undefined): boolean => {
        const at = iso === undefined ? Number.NaN : Date.parse(iso);
        return Number.isFinite(at) && at >= since && at <= until;
      };

      /** A list's changes in the window, and whether its full page may have left some unread. */
      const read = <T>(
        body: unknown,
        perPage: number,
        sortedOn: (item: Json) => string | undefined,
        from: (list: Json[], within: (iso: string | undefined) => boolean) => T[],
      ) => {
        const page = items(body, repo);
        return { list: from(page, within), partial: fullPage(page, perPage, since, sortedOn) };
      };
      const [commits, pulls, releases, deployed] = await Promise.allSettled([
        get(repo, ["commits"], { since: isoSeconds(since), until: isoSeconds(until), per_page: PER_PAGE.commits }).then((body) =>
          read(body, PER_PAGE.commits, (item) => text(record(record(item.commit).committer).date), commitsFrom),
        ),
        get(repo, ["pulls"], { state: "closed", sort: "updated", direction: "desc", per_page: PER_PAGE.pulls }).then((body) =>
          read(body, PER_PAGE.pulls, (item) => text(item.updated_at), pullsFrom),
        ),
        get(repo, ["releases"], { per_page: PER_PAGE.releases }).then((body) =>
          read(body, PER_PAGE.releases, (item) => text(item.created_at), releasesFrom),
        ),
        deployments(repo, since, within),
      ]);

      // Running out of calls or time leaves what was read: a partial list. Anything else is the
      // caller's to report.
      const results = [commits, pulls, releases, deployed];
      const failed = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
      const other = failed.find((error) => !cutShort(error));
      if (other !== undefined) throw other;
      if (failed.length === results.length) throw failed[0];

      const value = <T>(result: PromiseSettledResult<{ list: T[]; partial: boolean }>) =>
        result.status === "fulfilled" ? result.value : { list: [] as T[], partial: false };
      const raw: RawChanges = {
        commits: value(commits).list,
        pulls: value(pulls).list,
        releases: value(releases).list,
        deployments: value(deployed).list,
      };
      const partial =
        failed.length > 0 || value(commits).partial || value(pulls).partial || value(releases).partial || value(deployed).partial;
      return { candidates: groupCandidates(raw, repo), partial };
    },

    async files(repo, change: ChangeCandidate) {
      try {
        if (change.kind === "release") return null;
        if (change.prNumber !== undefined) {
          return filenames(items(await get(repo, ["pulls", change.prNumber, "files"], { per_page: MAX_FILES }), repo));
        }
        if (change.sha && SHA.test(change.sha)) {
          const commit = record(await get(repo, ["commits", change.sha], { per_page: MAX_FILES }));
          return Array.isArray(commit.files) ? filenames(commit.files.map(record)) : null;
        }
        return null;
      } catch {
        // Files only refine the ranking; without them the change is scored as unknown.
        return null;
      }
    },
  };
}

/** The repository's owner and name, refused before any request unless GitHub would allow them. */
function checkedRepo(repo: string): [string, string] {
  const [owner = "", name = ""] = repo.split("/");
  if (!REPO_NAME.test(repo) || name === "." || name === "..") {
    throw new GitHubError("not_found", "That isn't a GitHub repository name; write it as owner/repo.");
  }
  return [owner, name];
}

/** Why a request failed, for people: never the token, the request or the response body. */
async function failure(response: Response, repo: string, nowMs: number): Promise<GitHubError> {
  const { status, headers } = response;
  // Read (and so release) the body; it is only searched for GitHub's secondary rate limit message.
  const body = await response.text().catch(() => "");
  // With redirect "manual", Workers hand back the 3xx itself.
  if (status >= 300 && status < 400) {
    return new GitHubError("moved", `${repo} has moved or been renamed on GitHub; update GITHUB_REPOSITORIES.`, { status });
  }
  if (status === 401) {
    return new GitHubError("unauthorized", "GitHub didn't accept GITHUB_TOKEN; it may have expired or been revoked.", { status });
  }
  if (status === 404) return new GitHubError("not_found", `${repo} isn't readable with this token.`, { status });
  if (status === 429 || (status === 403 && (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after") || /rate limit/i.test(body)))) {
    // GitHub: wait `retry-after` seconds when it is sent, else until x-ratelimit-reset (epoch
    // seconds) when no requests remain, else at least a minute.
    const retryAfter = Number(headers.get("retry-after"));
    const reset = Number(headers.get("x-ratelimit-reset"));
    const resetMs =
      headers.has("retry-after") && Number.isFinite(retryAfter) && retryAfter >= 0
        ? nowMs + retryAfter * 1000
        : headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset) && reset > 0
          ? reset * 1000
          : nowMs + RATE_LIMIT_WAIT_MS;
    const resetAt = new Date(resetMs).toISOString();
    return new GitHubError("rate_limited", `GitHub's rate limit was reached; it allows requests again after ${resetAt}.`, { status, resetAt });
  }
  if (status === 403) {
    return new GitHubError(
      "http",
      `GitHub refused to read ${repo} (HTTP 403); the token may lack read access to its contents, pull requests or deployments.`,
      { status },
    );
  }
  return new GitHubError("http", `GitHub answered HTTP ${status} for ${repo}.`, { status });
}

/** The scan ran out of GitHub calls or time: what was read before still counts, as a partial result. */
export function cutShort(error: unknown): boolean {
  return error instanceof GitHubError && (error.kind === "budget" || error.kind === "timeout");
}

/**
 * Whether a list's one page may have left items in the window unread: it is full, and its oldest
 * item, by the time the list is sorted on, isn't older than the window's start (`since`, ms).
 */
function fullPage(page: Json[], perPage: number, since: number, sortedOn: (item: Json) => string | undefined): boolean {
  if (page.length < perPage) return false;
  const times = page.map((item) => Date.parse(sortedOn(item) ?? "")).filter((at) => Number.isFinite(at));
  return times.length === 0 || Math.min(...times) >= since;
}

/** The default branch's single commits in the window; merge commits are kept for grouping to drop. */
function commitsFrom(list: Json[], within: (iso: string | undefined) => boolean): RawCommit[] {
  return list.flatMap((item) => {
    const sha = text(item.sha);
    const commit = record(item.commit);
    const at = text(record(commit.committer).date);
    if (!sha || !SHA.test(sha) || !within(at)) return [];
    const [first = "", ...rest] = (text(commit.message) ?? "").split("\n");
    return [
      {
        sha,
        title: cap(oneLine(first), MAX_TITLE),
        description: cap(multiline(rest.join("\n")), MAX_DESCRIPTION),
        at: at!,
        parents: Array.isArray(item.parents) ? item.parents.length : 1,
      },
    ];
  });
}

/** Pull requests merged into the default branch in the window. */
function pullsFrom(list: Json[], within: (iso: string | undefined) => boolean): RawPull[] {
  return list.flatMap((item) => {
    const number = item.number;
    const mergedAt = text(item.merged_at);
    const base = record(item.base);
    const defaultBranch = text(record(base.repo).default_branch);
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0 || !within(mergedAt)) return [];
    if (!defaultBranch || text(base.ref) !== defaultBranch) return [];
    const mergeCommitSha = text(item.merge_commit_sha);
    return [
      {
        number,
        title: cap(oneLine(text(item.title) ?? ""), MAX_TITLE),
        description: cap(multiline(text(item.body) ?? ""), MAX_DESCRIPTION),
        mergedAt: mergedAt!,
        ...(mergeCommitSha && SHA.test(mergeCommitSha) ? { mergeCommitSha } : {}),
      },
    ];
  });
}

/** Published releases (not drafts) in the window. */
function releasesFrom(list: Json[], within: (iso: string | undefined) => boolean): RawRelease[] {
  return list.flatMap((item) => {
    const tag = text(item.tag_name);
    const publishedAt = text(item.published_at);
    if (item.draft === true || !tag || !within(publishedAt)) return [];
    return [
      {
        tag: cap(oneLine(tag), MAX_TITLE),
        name: cap(oneLine(text(item.name) ?? ""), MAX_TITLE),
        description: cap(multiline(text(item.body) ?? ""), MAX_DESCRIPTION),
        publishedAt: publishedAt!,
      },
    ];
  });
}

/** One page of files. A full page may have more after it, so it is incomplete; a shorter one isn't. */
function filenames(list: Json[]): ChangeFiles {
  const names = list
    .map((file) => text(file.filename))
    .filter((name): name is string => !!name)
    .slice(0, MAX_FILES)
    .map((name) => cap(oneLine(name), MAX_FILENAME));
  return { names, complete: list.length < MAX_FILES };
}

function items(body: unknown, repo: string): Json[] {
  if (!Array.isArray(body)) throw new GitHubError("bad_response", `GitHub sent a response for ${repo} that couldn't be read.`);
  return body.map(record);
}

function record(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** GitHub's documented timestamp form, YYYY-MM-DDTHH:MM:SSZ. */
function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Text from GitHub on one line, with control characters removed. */
function oneLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Text from GitHub keeping its line breaks, with other control characters removed. */
function multiline(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
}

function cap(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
}
