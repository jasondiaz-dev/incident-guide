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
  minutesBefore,
  scopeFactor,
  versionMatch,
  type VersionShare,
} from "./score";
import type { ChangeCandidate, RepoScope } from "./types";

/** A change landing this many minutes before the anchor or less (and not after it) is in the window. */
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
  const inWindow = minutes > -ANCHOR_MINUTE && minutes <= CONFIDENCE_WINDOW_MIN;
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
    if (minutes < 1) return `${verb} under a minute before the ${anchor}`;
    return `${verb} ${durationText(Math.ceil(minutes))} before the ${anchor}`;
  };
  const version = () => {
    switch (match.kind) {
      case "carries":
      case "faster": {
        const short = match.id.slice(0, 7);
        if (match.kind === "faster" && Number.isFinite(match.ratio)) {
          return `its version ${short} fails at ${Math.floor(match.ratio * 10) / 10} times the other versions' rate`;
        }
        return `its version ${short} carries ${Math.floor(match.share * 100)}% of failures`;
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
