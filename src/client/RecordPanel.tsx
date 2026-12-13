import { useState } from "react";
import type { ChannelHealth, Incident, IncidentSnapshot, Job, JobStep, Role } from "../shared/incident";
import { isNamed } from "../shared/roles";
import { formatTime, formatDateTime } from "./api";
import { Markdown } from "./Markdown";
import { RoleDecisionButtons, type RoleDecider } from "./RoleConfirm";
import { MeasuredImpactFact, SignalsSection } from "./SignalsSection";
import type { SuspectedChange } from "../shared/incident";
import { changeTiming, commitLinkText, httpsUrl, leadDetails, orderForDisplay, suspectBadge } from "../shared/suspects";
import { SuspectDecisionButtons, type SuspectDecider } from "./SuspectDecision";

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** What the Links section says for a channel with nothing to link to. */
function unlinked(channels: ChannelHealth[], id: string): string {
  return channels.find((channel) => channel.id === id)?.simulated
    ? "Simulated: its posts show in the chat"
    : "Not connected";
}

/** What the last look for changes did, in a line. A running scan's detail names the sources it reads. */
function scanLine(scan: Incident["changeScan"]): string {
  if (!scan) return "Not checked yet.";
  if (scan.status === "running") return `${scan.detail.replace(/[.…]$/, "")}…`;
  if (scan.status === "done") {
    const where = scan.repositories?.length ? scan.repositories.join(", ") : "GitHub";
    return `Checked ${where} at ${formatTime(scan.at)}.`;
  }
  return scan.detail;
}

/** The last look for changes, with a badge for each source that was a stand-in. */
export function ChangeScanStatus({ scan }: { scan: Incident["changeScan"] }) {
  // Records from before the two flags carry `simulated`, which meant GitHub's stand-in.
  const github = scan?.githubSimulated ?? (scan?.simulated && !scan.cloudflareSimulated);
  return (
    <p className="muted change-scan">
      {scanLine(scan)}
      {github && <span className="tag-simulated">Simulated GitHub history</span>}
      {scan?.cloudflareSimulated && <span className="tag-simulated">Simulated Cloudflare changes</span>}
    </p>
  );
}

export function JobSteps({ job }: { job: Job }) {
  const markers: Record<JobStep["status"], string> = {
    pending: "○",
    running: "◐",
    done: "✓",
    skipped: "–",
    failed: "✗",
  };

  return (
    <>
      <ol className="job-steps">
        {job.steps.map((step, idx) => (
          <li key={idx} className={"job-step " + step.status}>
            <span className="step-marker" aria-hidden="true">{markers[step.status]}</span>
            <span className="step-label">{step.label}</span>
            {step.detail && <span className="step-detail">{step.detail}</span>}
          </li>
        ))}
      </ol>
      {job.error && <p className="job-error" role="alert">{job.error}</p>}
    </>
  );
}

function RetryOpening({ retry }: { retry: () => Promise<string | null> }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  return (
    <>
      <button
        type="button"
        className="primary small"
        disabled={busy}
        onClick={async () => {
          if (busy) return;
          setBusy(true);
          setProblem(null);
          setProblem(await retry());
          setBusy(false);
        }}
      >
        {busy ? "Retrying…" : "Retry setup"}
      </button>
      {problem && <p className="job-error" role="alert">{problem}</p>}
    </>
  );
}

/**
 * Who holds a role, and anyone the Guide has asked to confirm it (#37). The person a proposal
 * names gets Confirm and Reject; everyone else sees that it is waiting.
 */
function RoleFact({ label, role, incident, decider }: { label: string; role: Role; incident: Pick<Incident, "roles" | "proposedRoles">; decider?: RoleDecider }) {
  const holder = incident.roles[role];
  const proposal = (incident.proposedRoles ?? {})[role];
  const mine = proposal !== undefined && decider !== undefined && isNamed(proposal.person, decider.name);
  return (
    <div className="fact">
      <dt>{label}</dt>
      <dd>
        {holder ? <span>{holder}</span> : !proposal && <span className="muted">Unassigned</span>}
        {proposal && (
          <div className="role-proposal">
            <span>
              {holder && <span className="muted">Proposed: </span>}
              {proposal.person}
              <span className="muted"> · {mine ? "awaiting your confirmation" : "awaiting confirmation"}</span>
            </span>
            {mine && <RoleDecisionButtons role={role} decider={decider} />}
          </div>
        )}
      </dd>
    </div>
  );
}

export function RecordPanel({
  incident,
  channels = [],
  decider,
  suspectDecider,
  onRetryOpening,
}: {
  incident: IncidentSnapshot["state"];
  channels?: ChannelHealth[];
  decider?: RoleDecider;
  suspectDecider?: SuspectDecider;
  onRetryOpening?: () => Promise<string | null>;
}) {
  const { severity, status, service, impact, startedAt, detectedAt, mitigatedAt, resolvedAt, nextUpdateDue } = incident;
  const { metrics, impactMetrics } = incident;

  return (
    <div className="record-panel">
      <section className="panel-section">
        <h2 className="section-title">Overview</h2>
        <dl className="facts">
          <div className="fact">
            <dt>Severity</dt>
            <dd>
              <span className={"badge sev-" + (severity ? severity.toLowerCase() : "none")}>
                {severity ?? "Not set"}
              </span>
            </dd>
          </div>
          <div className="fact">
            <dt>Status</dt>
            <dd>
              <span className={"badge status-" + status}>{capitalize(status)}</span>
            </dd>
          </div>
          <div className="fact">
            <dt>Service</dt>
            <dd>{service ? <span>{service}</span> : <span className="muted">Not set</span>}</dd>
          </div>
          <RoleFact label="Commander" role="commander" incident={incident} decider={decider} />
          <RoleFact label="Comms" role="comms" incident={incident} decider={decider} />
          <RoleFact label="Ops" role="ops" incident={incident} decider={decider} />
          {incident.jiraAssignee !== undefined && (
            <div className="fact">
              <dt>Jira assignee</dt>
              <dd>{incident.jiraAssignee?.name ?? <span className="muted">Unassigned</span>}</dd>
            </div>
          )}
          <div className="fact">
            <dt>Impact</dt>
            <dd>{impact ? <span>{impact}</span> : <span className="muted">Unknown</span>}</dd>
          </div>
          <div className="fact">
            <dt>Started</dt>
            <dd>
              {formatDateTime(startedAt)}
              {startedAt === metrics?.onset && <span className="muted"> (from Cloudflare metrics)</span>}
            </dd>
          </div>
          {detectedAt && (
            <div className="fact">
              <dt>Detected</dt>
              <dd>{formatDateTime(detectedAt)}</dd>
            </div>
          )}
          {mitigatedAt && (
            <div className="fact">
              <dt>Mitigated</dt>
              <dd>{formatDateTime(mitigatedAt)}</dd>
            </div>
          )}
          {metrics?.recoveredAt && (
            <div className="fact">
              <dt>Recovered</dt>
              <dd><time dateTime={metrics.recoveredAt}>{formatDateTime(metrics.recoveredAt)}</time></dd>
            </div>
          )}
          {resolvedAt && (
            <div className="fact">
              <dt>Resolved</dt>
              <dd>{formatDateTime(resolvedAt)}</dd>
            </div>
          )}
          {nextUpdateDue && (
            <div className="fact">
              <dt>Next update due</dt>
              <dd>{formatTime(nextUpdateDue)}</dd>
            </div>
          )}
          <MeasuredImpactFact metrics={metrics} impactMetrics={impactMetrics} status={status} />
        </dl>
      </section>

      <SignalsSection metrics={metrics} signals={incident.signals} startedAt={startedAt} />

      <section className="panel-section">
        <h2 className="section-title">Links</h2>
        <ul className="links">
          <li>
            <span className="link-label">Slack</span>
            {incident.links.slackUrl ? (
              <a href={incident.links.slackUrl} target="_blank" rel="noreferrer">Channel</a>
            ) : (
              <span className="muted">{unlinked(channels, "slack")}</span>
            )}
          </li>
          <li>
            <span className="link-label">Jira</span>
            {incident.links.jiraUrl ? (
              <a href={incident.links.jiraUrl} target="_blank" rel="noreferrer">
                {incident.links.jiraKey ?? "Ticket"}
              </a>
            ) : (
              <span className="muted">{unlinked(channels, "jira")}</span>
            )}
          </li>
        </ul>
      </section>

      {incident.opening.status !== "none" && (
        <section className="panel-section">
          <h2 className="section-title">
            Opening
            <span className={"job-status " + incident.opening.status}>{incident.opening.status}</span>
          </h2>
          <JobSteps job={incident.opening} />
          {incident.opening.status === "failed" && onRetryOpening && <RetryOpening retry={onRetryOpening} />}
        </section>
      )}

      <section className="panel-section">
        <h2 className="section-title">Timeline</h2>
        {incident.timeline.length === 0 ? (
          <p className="empty">Nothing recorded yet.</p>
        ) : (
          <ol className="timeline">
            {[...incident.timeline]
              .sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime())
              .map((entry, idx) => (
                <li key={entry.at + idx} className={"timeline-item kind-" + entry.kind}>
                  <time className="when" dateTime={entry.at}>{formatTime(entry.at)}</time>
                  <span className="kind">{entry.kind}</span>
                  <span className="what">
                    {entry.text}
                    {entry.kind === "comment" && entry.author && <span className="muted"> · {entry.author}</span>}
                  </span>
                  <span className={"source source-" + entry.source}>{entry.source}</span>
                </li>
              ))}
          </ol>
        )}
      </section>

      <section className="panel-section">
        <h2 className="section-title">Changes worth a look</h2>
        <p className="muted">Leads to check, not confirmed causes.</p>
        <ChangeScanStatus scan={incident.changeScan} />
        {incident.suspectedChanges.length === 0 ? (
          <p className="empty">None yet. The Guide checks GitHub once it knows the affected service.</p>
        ) : (
          <ul className="suspects">
            {orderForDisplay(incident.suspectedChanges).map((change) => (
              <SuspectLead
                key={change.url}
                change={change}
                startedAt={incident.startedAt}
                decider={suspectDecider}
                resolved={incident.status === "resolved"}
              />
            ))}
          </ul>
        )}
      </section>

      <section className="panel-section">
        <h2 className="section-title">Action items</h2>
        {incident.actionItems.length === 0 ? (
          <p className="empty">None yet.</p>
        ) : (
          <ul className="actions">
            {incident.actionItems.map((item) => (
              <li key={item.id} className={item.done ? "action done" : "action"}>
                <span className="check" aria-hidden="true">{item.done ? "☑" : "☐"}</span>
                <span className="what">{item.text}</span>
                {item.owner && <span className="owner">{item.owner}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>

      {incident.similarIncidents.length > 0 && (
        <section className="panel-section">
          <h2 className="section-title">Similar past incidents</h2>
          <ul className="similar">
            {incident.similarIncidents.map((sim) => (
              <li key={sim.id}>
                <strong>INC-{sim.number}</strong> {sim.title}
                {sim.resolvedAt && <span className="muted"> · resolved {formatDateTime(sim.resolvedAt)}</span>}
                {sim.summary && <p className="reason">{sim.summary}</p>}
                {sim.openActionItems.length > 0 && (
                  <ul className="open-actions">
                    {sim.openActionItems.map((action, idx) => (
                      <li key={idx}>{action}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {incident.postmortem.status !== "none" && (
        <section className="panel-section">
          <h2 className="section-title">
            Postmortem
            <span className={"job-status " + incident.postmortem.status}>{incident.postmortem.status}</span>
          </h2>
          <JobSteps job={incident.postmortem} />
          {incident.postmortem.markdown && (
            <div className="postmortem-doc">
              <Markdown text={incident.postmortem.markdown} />
            </div>
          )}
        </section>
      )}
    </div>
  );
}

/** One change worth a look: its title, badge (the level while undecided), evidence, commit link, fix and reason. */
export function SuspectLead({
  change,
  startedAt,
  decider,
  resolved,
}: {
  change: SuspectedChange;
  startedAt: string;
  decider?: SuspectDecider;
  resolved: boolean;
}) {
  const timing = changeTiming(change.at, startedAt);
  const earlier = change.status === "suspected" && change.outdated;
  const { confidence, evidence, commitUrl, suggestedFix } = leadDetails(change);
  // Only https urls become links, as in SignalsSection.
  const href = httpsUrl(change.url);
  return (
    <li className={"suspect " + change.status + (earlier ? " outdated" : "")}>
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer">{change.ref} {change.title}</a>
      ) : (
        <span>{change.ref} {change.title}</span>
      )}
      <span className="muted">
        {change.kind} · {change.where} · {formatTime(change.at)}
        {timing && ` · ${timing}`}
      </span>
      <span className={"badge suspect-" + change.status + (confidence ? " confidence-" + confidence : "")}>{suspectBadge(change)}</span>
      {change.decidedBy && <span className="muted">by {change.decidedBy}</span>}
      {change.simulated && <span className="tag-simulated">Simulated</span>}
      {evidence && <p className="evidence">{evidence}</p>}
      {commitUrl && (
        <p className="commit-link">
          <a href={commitUrl} target="_blank" rel="noopener noreferrer">{commitLinkText(commitUrl)}</a>
        </p>
      )}
      {suggestedFix && <p className="suggested-fix">{`Suggested fix: ${suggestedFix}`}</p>}
      {change.reason && <p className="reason">{change.reason}</p>}
      {/* An earlier check's lead can still be confirmed or ruled out; deciding clears the mark. */}
      {decider && !resolved && <SuspectDecisionButtons change={change} decider={decider} />}
    </li>
  );
}
