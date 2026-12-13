import { ROLE_PHRASES } from "../../shared/roles";
import { changeLanded, commitLinkText, confidenceText, escapeMarkdown, httpsUrl, leadDetails, suspectVerdict } from "../../shared/suspects";
import type { Incident, Severity, Signal, Status, SuspectedChange, TimelineKind } from "../../shared/incident";
import { markdownLink, signalMarkdown } from "../signals/findings";
import type { ChannelAdapter, ChannelServices, IncidentEvent, IncidentEventType } from "./types";

/**
 * Stand-ins for Slack and Jira while they aren't connected (#14). Each posts what the real channel
 * would have received into the incident's activity feed, badged with the channel, so the public
 * demo shows the whole flow. Turned on per channel by SIMULATED_CHANNELS in wrangler.jsonc.
 */

type Spec = {
  id: string;
  label: string;
  provisionLabel: string;
  subscribes: readonly IncidentEventType[];
  /** The post for an event, or null for none. */
  format(incident: Incident, event: IncidentEvent): string | null;
};

function simulated(spec: Spec, services: ChannelServices): ChannelAdapter {
  return {
    id: spec.id,
    label: spec.label,
    simulated: true,
    subscribes: spec.subscribes,
    provision: {
      label: spec.provisionLabel,
      run: async () => ({ skipped: true, detail: `Simulated: ${spec.label} isn't connected, so its posts show in the chat` }),
    },
    deliver: async (incident, event) => {
      const text = spec.format(incident, event);
      if (text) services.post(text);
    },
  };
}

const KIND_LABELS: Record<TimelineKind, string> = {
  detection: "Detected",
  finding: "Finding",
  action: "Action",
  comms: "Update posted",
  status: "Status",
  comment: "Jira comment",
};

const STATUS_NAMES: Record<Status, string> = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
  resolved: "Resolved",
};

/** Jira priorities for the severities (configured in the demo site, #18). */
export const JIRA_PRIORITIES: Record<Severity, string> = { SEV1: "Highest", SEV2: "High", SEV3: "Medium" };

/** Slack: the incident channel hears nearly everything. */
export function simulatedSlack(services: ChannelServices): ChannelAdapter {
  return simulated(
    {
      id: "slack",
      label: "Slack",
      provisionLabel: "Create the Slack channel",
      subscribes: [
        "opened",
        "severity_changed",
        "status_changed",
        "resolved",
        "role_confirmed",
        "jira_assignee_changed",
        "jira_comment",
        "timeline_entry",
        "action_item_added",
        "suspect_found",
        "suspect_updated",
        "signal_found",
        "reminder",
        "postmortem_ready",
      ],
      format: (incident, event) => {
        const inc = `INC-${incident.number}`;
        switch (event.type) {
          case "opened":
            return `**${inc}** opened: ${event.title}${event.severity ? ` (${event.severity})` : ""}`;
          case "severity_changed":
            return `Severity is now **${event.to}**${event.from ? ` (was ${event.from})` : ""}.`;
          case "status_changed":
            return `Status: ${STATUS_NAMES[event.from]} → **${STATUS_NAMES[event.to]}**.`;
          case "resolved":
            return `**${inc} is resolved.** The postmortem is being written.`;
          case "role_confirmed":
            return `${event.person} is ${ROLE_PHRASES[event.role]}.`;
          case "jira_assignee_changed":
            return event.assignee ? `Jira assignee: ${event.assignee}.` : "Jira assignee cleared.";
          case "timeline_entry":
          case "jira_comment":
            if (event.type === "timeline_entry" && event.entry.source === "cloudflare") return null;
            return `${KIND_LABELS[event.entry.kind]}: ${event.entry.text}${event.entry.author ? ` (${event.entry.author})` : ""}`;
          case "action_item_added":
            return `Action item: ${event.item.text}${event.item.owner ? ` (${event.item.owner})` : ""}`;
          case "suspect_found":
            return `Change worth a look: ${suspectLabel(event.change)}${landedText(event.change, incident, " · ")}${confidenceMarkdown(event.change)}${event.change.reason ? `\n${signalMarkdown(event.change.reason)}` : ""}${extraLines(event.change)}`;
          case "suspect_updated":
            return `${suspectLabel(event.change, false)}: ${suspectVerdict(event.change)}.`;
          case "signal_found":
            return `**Metrics:** ${signalPost(event.signal)}`;
          case "reminder":
            return event.kind === "status_update_due"
              ? "A status update is due."
              : "Nobody is running this incident yet. Who is incident commander?";
          case "postmortem_ready":
            return "The postmortem draft is ready.";
          default:
            return null;
        }
      },
    },
    services,
  );
}

/** Jira: the ticket tracks milestones, not the conversation. */
export function simulatedJira(services: ChannelServices): ChannelAdapter {
  return simulated(
    {
      id: "jira",
      label: "Jira",
      provisionLabel: "Create the Jira ticket",
      subscribes: [
        "opened",
        "severity_changed",
        "status_changed",
        "resolved",
        "role_confirmed",
        "action_item_added",
        "suspect_found",
        "suspect_updated",
        "signal_found",
        "postmortem_ready",
      ],
      format: (incident, event) => {
        switch (event.type) {
          case "opened":
            return `Ticket opened for **INC-${incident.number}**: ${event.title}`;
          case "severity_changed":
            return `Priority set to **${JIRA_PRIORITIES[event.to]}** (${event.to}).`;
          case "status_changed":
            return `Ticket moved to **${STATUS_NAMES[event.to]}**.`;
          case "resolved":
            return `Ticket moved to **Resolved**.`;
          case "role_confirmed":
            return event.role === "commander"
              ? `Assigned to ${event.person}, the incident commander.`
              : `Comment: ${event.person} is ${ROLE_PHRASES[event.role]}.`;
          case "action_item_added":
            return `Linked issue created: ${event.item.text}`;
          case "suspect_found":
            return `Comment: change worth a look, ${suspectLabel(event.change)}${landedText(event.change, incident, ", ")}${confidenceMarkdown(event.change)}.${event.change.reason ? ` ${signalMarkdown(event.change.reason)}` : ""}${extraLines(event.change)}`;
          case "suspect_updated":
            return `Comment: ${suspectLabel(event.change, false)}, ${suspectVerdict(event.change)}.`;
          case "signal_found":
            return `Comment: ${signalPost(event.signal)}`;
          case "postmortem_ready":
            return "Postmortem attached to the ticket.";
          default:
            return null;
        }
      },
    },
    services,
  );
}

/**
 * When a change landed, after `separator`, as Slack and Jira show it: absolute, in the incident's
 * time zone, so it stays right when the start moves. Empty when the time is unreadable.
 */
function landedText(change: SuspectedChange, incident: Incident, separator: string): string {
  const landed = changeLanded(change, incident.timeZone);
  return landed ? `${separator}${escapeMarkdown(landed)}` : "";
}

/** The lead's level and evidence after " · ", as text that can't make links; empty when it shows none. */
function confidenceMarkdown(change: SuspectedChange): string {
  const text = confidenceText(change);
  return text ? ` · ${signalMarkdown(text)}` : "";
}

/** The commit link and suggested fix, each on its own line after the reason. */
function extraLines(change: SuspectedChange): string {
  const { commitUrl, suggestedFix } = leadDetails(change);
  return [
    commitUrl ? markdownLink(commitLinkText(commitUrl), commitUrl) : undefined,
    suggestedFix ? `Suggested fix: ${signalMarkdown(suggestedFix)}` : undefined,
  ].map((line) => (line ? `\n${line}` : "")).join("");
}

/**
 * A change as the feed names it: its ref and title, linked when the url is https (GitHub titles
 * and Cloudflare audit descriptions are untrusted, so they are escaped, and without that link
 * signalMarkdown keeps them from making links of their own), with a "(simulated)" label on the
 * recorded stand-in history.
 */
function suspectLabel(change: SuspectedChange, withLabel = true): string {
  const url = httpsUrl(change.url);
  const named = url ? `[${escapeMarkdown(`${change.ref} ${change.title}`)}](${url})` : signalMarkdown(`${change.ref} ${change.title}`);
  return withLabel && change.simulated ? `${named} (simulated)` : named;
}

/**
 * A finding as the feed shows it: its summary, "(simulated)" when it is, and an https link to the
 * dashboard. The summary carries untrusted text (request paths and exception messages from Workers
 * Logs), so signalMarkdown keeps it from making links of its own, as in the feed's own notice.
 */
function signalPost(signal: Signal): string {
  const url = httpsUrl(signal.dashboardUrl)?.replace(/[()|\s]/g, urlCharacter);
  const label = signal.simulated ? " (simulated)" : "";
  return `${signalMarkdown(signal.summary)}${label}${url ? ` [Dashboard](${url})` : ""}`;
}

/** encodeURIComponent leaves parentheses alone, and an unbalanced one ends a Markdown link. */
function urlCharacter(character: string): string {
  return character === "(" ? "%28" : character === ")" ? "%29" : encodeURIComponent(character);
}
