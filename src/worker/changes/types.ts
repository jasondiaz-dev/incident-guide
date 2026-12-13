/**
 * Recent changes (#17): where the Guide looks for what changed before an incident started. A
 * change source only reads; it delivers and provisions nothing, so it isn't a channel. GitHub has
 * a real, GET-only source (github.ts) and a recorded stand-in (fixture.ts). Cloudflare (#19)
 * adds the Worker's deployments and the account's audit log (cloudflare.ts).
 */

/** "config" is a Cloudflare audit-log change: a Worker setting, a secret, DNS, WAF and the like. */
export type ChangeKind = "pr" | "commit" | "release" | "deploy" | "config";

/** One change in a repository, grouped so a PR, its merge commit and its deploy are one. */
export type ChangeCandidate = {
  /**
   * "owner/repo". For a Cloudflare change, the Worker's name ("acme-checkout"), or "Cloudflare
   * account" for an account or zone change that names no Worker.
   */
  repo: string;
  /** "deploy" when a production deployment shipped it. */
  kind: ChangeKind;
  /** How people name it: "PR #48", "commit 3f9a2c1", "v1.8.0", "deploy 3f9a2c1" or "config 1a2b3c4". */
  ref: string;
  title: string;
  description: string;
  url: string;
  /** When it was merged, committed, published or deployed (ISO). */
  at: string;
  sha?: string;
  prNumber?: number;
  /** The earliest successful production deployment of it in the window (ISO). */
  deployedAt?: string;
  environment?: string;
  /** Changed files once fetched; null until then, or when unknown. */
  files: string[] | null;
  /** The files were cut short, so there may be more than are listed. Set only with `files`. */
  filesIncomplete?: true;
  /** From the recorded stand-in history, not a real repository. */
  simulated?: true;
  /** Read from Cloudflare (deployments or the audit log); unset means GitHub. */
  origin?: "cloudflare";
  /** The Worker version a Cloudflare deployment put live, for the ranking's version factor. */
  workerVersion?: string;
  /** That version's sequential number, e.g. 42. */
  versionNumber?: number;
  /**
   * The Worker version live before this deployment, which rolling it back would put back (#63):
   * set only when the deployment before it had that one version live at 100%, and this one isn't
   * itself a rollback. `sha` is that version's commit when its tag or message names one.
   */
  rollbackTo?: { worker: string; versionId: string; sha?: string };
  /**
   * The urls of the Cloudflare deployments folded into this GitHub change (linkWorkerDeploys), so
   * a scan that found one on its own (GitHub unread) is matched with it (mergeSuspects).
   */
  aliases?: string[];
};

/** A merged pull request into the default branch. */
export type RawPull = {
  number: number;
  title: string;
  description: string;
  mergedAt: string;
  mergeCommitSha?: string;
  /** Overrides the GitHub link built from the repo, as the recorded history does. */
  url?: string;
};

/** A commit on the default branch. */
export type RawCommit = {
  sha: string;
  /** The message's first line. */
  title: string;
  /** The rest of the message. */
  description: string;
  at: string;
  /** How many parents it has: 2 or more is a merge commit. */
  parents: number;
  url?: string;
};

/** A published release (not a draft). */
export type RawRelease = {
  tag: string;
  name: string;
  description: string;
  publishedAt: string;
  url?: string;
};

/** A successful production deployment. */
export type RawDeployment = {
  sha: string;
  environment: string;
  /** When it first reported success. */
  succeededAt: string;
  url?: string;
};

/** One repository's changes in the window, normalized the same way by the client and the fixture. */
export type RawChanges = {
  pulls: RawPull[];
  commits: RawCommit[];
  releases: RawRelease[];
  deployments: RawDeployment[];
};

/** A repository a service maps to; `path` narrows a monorepo to the service's folder. */
export type RepoScope = {
  repo: string;
  path?: string;
  /** Mapped to more than one service, so a change in it may not be this service's. */
  shared: boolean;
};

export type ChangeSource = {
  kind: "github" | "simulated" | "cloudflare";
  /** For details and notices, e.g. "GitHub", "GitHub (simulated)" or "Cloudflare". */
  label: string;
  /**
   * The repo's (for Cloudflare, the Worker's) changes between `since` and `until` (epoch
   * milliseconds). `partial` means a limit cut the list short; `notes` say what else wasn't read
   * (e.g. "Cloudflare audit log unavailable."), for the scan's detail.
   */
  list(repo: string, since: number, until: number): Promise<ChangeList>;
  /** A change's files, or null when they can't be read. */
  files(repo: string, change: ChangeCandidate): Promise<ChangeFiles | null>;
};

/** One source's list of changes. */
export type ChangeList = { candidates: ChangeCandidate[]; partial: boolean; notes?: string[] };

/** What a source read of a change's files; `complete` is false when more may follow the names. */
export type ChangeFiles = { names: string[]; complete: boolean };

export type GitHubErrorKind =
  | "rate_limited"
  | "unauthorized"
  | "not_found"
  | "moved"
  | "timeout"
  | "budget"
  | "http"
  | "bad_response";

/**
 * Why a GitHub read failed. Its message is written for people and never holds the token, the
 * request headers or the response body.
 */
export class GitHubError extends Error {
  readonly kind: GitHubErrorKind;
  readonly status?: number;
  /** When the rate limit resets (ISO), for rate_limited. */
  readonly resetAt?: string;

  constructor(kind: GitHubErrorKind, message: string, options: { status?: number; resetAt?: string } = {}) {
    super(message);
    this.name = "GitHubError";
    this.kind = kind;
    if (options.status !== undefined) this.status = options.status;
    if (options.resetAt !== undefined) this.resetAt = options.resetAt;
  }
}
