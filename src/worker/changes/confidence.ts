/**
 * How surely a change worth a look is the cause, as High, Medium or Low with one line of evidence
 * (#63). Code computes both from the ranking's facts (version split, timing against the scan
 * anchor, scope, files); the model only quotes them. The ranking's score is never shown.
 */
import type { SuspectConfidence } from "../../shared/incident";
import { LANDED_VERB, durationText } from "../../shared/suspects";
import {
  ANCHOR_MINUTE,
  CLOUDFLARE_ACCOUNT_REPO,
  DOCS_FACTOR,
  OUTSIDE_PATH_FACTOR,
  contentFactor,
  isRollbackChange,
  minutesBefore,
  scopeFactor,
  versionMatch,
  type VersionShare,
} from "./score";
import type { ChangeCandidate, RepoScope } from "./types";

/**
 * A change landing this many minutes before the anchor or less (and not after its minute) is in the
 * window, the minutes rounded to the nearest one as the card's timing line rounds them (changeTiming).
 */
export const CONFIDENCE_WINDOW_MIN = 30;

export type ConfidenceContext = {
  anchorMs: number;
  anchor: "onset" | "start";
  scope?: RepoScope;
  versions?: readonly VersionShare[];
};

export function confidenceOf(change: ChangeCandidate, context: ConfidenceContext): { confidence: SuspectConfidence; evidence: string } {
  const { anchorMs, anchor, scope, versions } = context;
  const minutes = minutesBefore(change, anchorMs);
  // One rounded value for the window and the text, so neither disagrees with the card's "1 min before the start".
  const whole = Math.round(minutes);
  const inWindow = minutes > -ANCHOR_MINUTE && whole <= CONFIDENCE_WINDOW_MIN;
  // A change that put this Worker's version live is the service's: linkWorkerDeploys folds only this Worker's deployments.
  const factor = scopeFactor(change, scope);
  const inScope = change.workerVersion !== undefined || factor === 1;
  const docsOnly = contentFactor(change.files, change.filesIncomplete === true) === DOCS_FACTOR;
  const outside = factor === OUTSIDE_PATH_FACTOR;
  const match = versionMatch(change, versions);
  const tie = match.kind === "carries" || match.kind === "faster";

  const timing = () => {
    const verb = LANDED_VERB[change.kind];
    if (!Number.isFinite(minutes)) return "landing time unknown";
    if (minutes <= -1) return `${verb} after the ${anchor}`;
    if (minutes <= 0) return `${verb} in the ${anchor} minute`;
    if (whole < 1) return `${verb} under a minute before the ${anchor}`;
    return `${verb} ${durationText(whole)} before the ${anchor}`;
  };
  // Floored, past the float error that makes 29/50 of the failures 57.99…%.
  const floored = (value: number) => Math.floor(value + 1e-9);
  const version = () => {
    switch (match.kind) {
      case "carries":
      case "faster": {
        const short = match.id.slice(0, 7);
        if (match.kind === "faster" && Number.isFinite(match.ratio)) {
          return `its version ${short} fails at ${floored(match.ratio * 10) / 10} times the other versions' rate`;
        }
        return `its version ${short} carries ${floored(match.share * 100)}% of failures`;
      }
      case "other":
        return "another version carries the failures";
      case "no-data":
        return "no version data";
      case "no-version":
        return "not tied to a Worker version";
      case "not-in-data":
        return "its version isn't in the metrics";
    }
  };
  const content = () => "touches only docs and tests";
  const scopeClause = () =>
    change.repo.toLowerCase() === CLOUDFLARE_ACCOUNT_REPO.toLowerCase()
      ? "account-wide change"
      : outside
        ? "outside the service's folder"
        : "may not be the service's";
  const join = (clauses: (string | false)[]) => clauses.filter((clause): clause is string => clause !== false).join("; ");

  if (tie && inScope && inWindow) {
    return { confidence: "high", evidence: join([timing(), version(), docsOnly && content(), outside && scopeClause()]) };
  }
  if (!tie && inScope && inWindow && !docsOnly && match.kind !== "other") {
    return { confidence: "medium", evidence: join([timing(), version(), outside && scopeClause()]) };
  }
  return {
    confidence: "low",
    evidence: join([
      match.kind === "other" && version(),
      docsOnly && content(),
      !inScope && scopeClause(),
      !inWindow && timing(),
      tie && version(),
    ]),
  };
}

const GITHUB_LEAD_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/(pull\/\d+|commit\/[0-9a-f]{7,40})$/i;
const REVERTABLE_REF = /^(PR #\d+|commit [0-9a-f]{7,40})$/;
/** A run of digits a deploy message gave ("Release 20261213"): never taken for a commit. */
const DIGITS = /^\d+$/;

/**
 * The deploy's own commit: not a rollback's (that is the restored, known-good one), nor a run of
 * digits from a deploy message.
 */
function deployedSha(change: ChangeCandidate): string | undefined {
  return change.kind === "deploy" && change.origin === "cloudflare" && !isRollbackChange(change) && change.sha && !DIGITS.test(change.sha)
    ? change.sha
    : undefined;
}

/** The lead's GitHub link: its own, or a commit link for a Cloudflare deploy when exactly one repository is mapped. */
export function commitUrlOf(change: ChangeCandidate, linkRepos: readonly string[]): string | undefined {
  if (GITHUB_LEAD_URL.test(change.url)) return change.url;
  const sha = deployedSha(change);
  if (sha && !change.simulated && linkRepos.length === 1) return `https://github.com/${linkRepos[0]}/commit/${sha}`;
  return undefined;
}

/** What to do about the lead: roll back to the version live before it, revert it, or both. Computed, never the model's words. */
export function suggestedFixOf(change: ChangeCandidate, context: { scope?: RepoScope; commitUrl?: string }): string | undefined {
  const { rollbackTo } = change;
  const rollback =
    rollbackTo && change.workerVersion
      ? `Roll back ${rollbackTo.worker} to version ${rollbackTo.versionId.slice(0, 7)}${rollbackTo.sha ? ` (${rollbackTo.sha.slice(0, 7)})` : ""}, the one live before this deploy`
      : undefined;
  let target: string | undefined;
  if (change.origin !== "cloudflare") {
    const ruledOut =
      contentFactor(change.files, change.filesIncomplete === true) === DOCS_FACTOR || scopeFactor(change, context.scope) === OUTSIDE_PATH_FACTOR;
    if (REVERTABLE_REF.test(change.ref) && !ruledOut) target = change.ref;
  } else {
    const sha = deployedSha(change);
    if (sha && context.commitUrl) target = `commit ${sha.slice(0, 7)}`;
  }
  if (rollback && target) return `${rollback}; then revert ${target}`;
  return rollback ?? (target && `Revert ${target}`);
}
