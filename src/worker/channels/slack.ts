import type { Incident, SuspectedChange } from "../../shared/incident";
import { changeLanded, commitLinkText, confidenceText, httpsUrl, leadDetails, suspectVerdict } from "../../shared/suspects";
import { unlinkable } from "../signals/findings";
import { channelSettings, simulates } from "./config";
import { SlackApiError, slackApi } from "./slack-api";
import { slackInbound } from "./slack-inbound";
import { simulatedSlack } from "./simulated";
import type { ChannelAdapter, ChannelDefinition, IncidentEvent } from "./types";

export { slackInbound, slackEvents } from "./slack-inbound";

export const slack: ChannelDefinition = {
  id: "slack",
  outbound: (env, incident, services) => {
    const { CHANNELS_WORKSPACE, SLACK_BOT_TOKEN, SLACK_RESPONDER_EMAILS } = channelSettings(env);
    const previouslySimulated = !incident.links.slackChannelId &&
      incident.opening.steps.some((step) => step.name === "slack" && step.status === "skipped");
    if (SLACK_BOT_TOKEN && CHANNELS_WORKSPACE && incident.workspace === CHANNELS_WORKSPACE && !previouslySimulated) {
      return slackOutbound(SLACK_BOT_TOKEN, SLACK_RESPONDER_EMAILS);
    }
    return simulates(env, "slack") ? simulatedSlack(services) : null;
  },
  inbound: (env) => {
    const { SLACK_SIGNING_SECRET, CHANNELS_WORKSPACE, SLACK_BOT_TOKEN } = channelSettings(env);
    return SLACK_SIGNING_SECRET && CHANNELS_WORKSPACE ? slackInbound(SLACK_SIGNING_SECRET, SLACK_BOT_TOKEN) : null;
  },
};

const READ = { read: true };
export const SLACK_MESSAGE_LIMIT = 3000;

type Page = { response_metadata?: { next_cursor?: string } };
type Conversation = {
  id: string;
  name: string;
  creator?: string;
  is_member?: boolean;
  is_archived?: boolean;
  purpose?: { value: string };
};

type SlackMessage = { ts: string; blocks?: { block_id?: string }[] };

export function slackOutbound(token: string, responderEmails = ""): ChannelAdapter {
  const emails = [...new Set(responderEmails.split(",").map((email) => email.trim().toLowerCase()).filter(Boolean))];
  return {
    id: "slack",
    label: "Slack",
    simulated: false,
    canDeliver: (incident) => Boolean(incident.links.slackChannelId),
    subscribes: [
      "severity_changed", "status_changed", "resolved", "suspect_found", "suspect_updated", "signal_found",
      "reminder", "links_changed", "postmortem_ready", "channel_reply", "jira_assignee_changed", "jira_comment",
    ],
    provision: {
      label: "Create the Slack channel",
      async run(incident, context) {
        const { channel, existing } = await incidentChannel(token, incident);
        const routes = [`slack:${channel.id}`];
        await context?.registerRoutes?.(routes);
        if (incident.links.jiraUrl) await setTopic(token, channel.id, incident.links.jiraUrl);
        const details = [
          `*INC-${incident.number}: ${escapeSlack(incident.title)}*`,
          `*Severity:* ${incident.severity ?? "Not set"}`,
          // "Jira INC-7", not "INC-7": the Jira key looks like the incident's own key in the line above.
          [link(incident.links.jiraUrl, incident.links.jiraKey ? `Jira ${incident.links.jiraKey}` : "Jira"), link(context?.webUrl, "Open the web incident")].filter(Boolean).join(" · "),
          ...(context?.description ? [escapeSlack(shorten(context.description, 1800))] : []),
        ].filter(Boolean);
        const key = await messageKey(incident.id, "kickoff");
        const posted = existing ? await findMessage(token, channel.id, key) : undefined;
        const timestamp = posted ?? await postMessage(token, channel.id, key, details.join("\n"));
        await allowAlreadyDone(token, "pins.add", { channel: channel.id, timestamp }, "already_pinned");
        for (const email of emails) {
          await inviteByEmail(token, channel.id, email);
        }
        return {
          links: { slackChannelId: channel.id, slackUrl: `https://slack.com/app_redirect?channel=${encodeURIComponent(channel.id)}` },
          routes,
          detail: `Created #${channel.name} and pinned the kickoff`,
        };
      },
    },
    async addParticipant(incident, email) {
      const channel = incident.links.slackChannelId;
      if (!channel) throw new Error("The Slack channel has not been linked yet.");
      try {
        await inviteByEmail(token, channel, email);
        return "joined";
      } catch (error) {
        if (error instanceof SlackApiError && error.code === "users_not_found") return "account_not_found";
        throw error;
      }
    },
    async deliver(incident, event, delivery) {
      const channel = incident.links.slackChannelId;
      if (!channel) throw new Error("The Slack channel has not been linked yet.");
      if (event.type === "links_changed") {
        if (event.links.jiraUrl) await setTopic(token, channel, event.links.jiraUrl);
        return;
      }
      const message = slackUpdate(incident, event);
      if (!message) return;
      const key = await messageKey(incident.id, `delivery-${delivery.id}`);
      const thread = event.type === "channel_reply" ? event.threadTs : undefined;
      try {
        const existing = delivery.attempt > 1 ? await findMessage(token, channel, key, thread) : undefined;
        return { postedTs: existing ?? await postMessage(token, channel, key, message, thread) };
      } catch (error) {
        // The original message may have been deleted while the Guide was preparing the reply.
        if (thread && error instanceof SlackApiError && ["cannot_reply_to_message", "thread_not_found"].includes(error.code)) return;
        throw error;
      }
    },
  };
}

export function slackChannelName(number: number, title: string, suffix = ""): string {
  const prefix = `inc-${number}-`;
  const slug = title.normalize("NFKD").replace(/\p{Mark}+/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return prefix + (slug || "incident").slice(0, 80 - prefix.length - suffix.length).replace(/-+$/g, "") + suffix;
}

async function incidentChannel(token: string, incident: Incident): Promise<{ channel: Conversation; existing: boolean }> {
  const base = slackChannelName(incident.number, incident.title);
  if (incident.links.slackChannelId) {
    return { channel: { id: incident.links.slackChannelId, name: base }, existing: true };
  }
  const purpose = `Incident Guide: ${incident.id}`;
  // Dev and deployed apps can share a Slack workspace and allocate the same incident number.
  // Keep the normal name when available; use an incident-specific suffix for a genuine collision.
  const key = await messageKey(incident.id, "channel");
  for (const name of [base, slackChannelName(incident.number, incident.title, `-${key.slice(0, 8)}`)]) {
    let channel: Conversation | undefined;
    let existing = false;
    try {
      ({ channel } = await slackApi<{ channel: Conversation }>(token, "conversations.create", { name, is_private: false }));
    } catch (error) {
      if (!(error instanceof SlackApiError) || error.code !== "name_taken") throw error;
      const found = await findChannel(token, name);
      if (!found?.is_member || found.is_archived) continue;
      if (found.purpose?.value !== purpose) {
        // Recover an interrupted create before the Guide wrote its purpose. Never claim a channel
        // from a different app, person, or incident.
        if (found.purpose?.value || !found.creator) continue;
        const { user_id } = await slackApi<{ user_id: string }>(token, "auth.test", {});
        if (found.creator !== user_id) continue;
      }
      channel = found;
      existing = true;
    }
    if (channel.purpose?.value !== purpose) {
      await slackApi(token, "conversations.setPurpose", { channel: channel.id, purpose });
    }
    return { channel, existing };
  }
  throw new Error(`Slack could not allocate a channel for INC-${incident.number}.`);
}

async function findChannel(token: string, name: string): Promise<Conversation | undefined> {
  let cursor: string | undefined;
  do {
    const page: Page & { channels: Conversation[] } = await slackApi(token, "conversations.list", {
      types: "public_channel", exclude_archived: true, limit: 200, ...(cursor ? { cursor } : {}),
    }, READ);
    const found = page.channels.find((channel) => channel.name === name);
    if (found) return found;
    cursor = page.response_metadata?.next_cursor;
  } while (cursor);
  return undefined;
}

async function findMessage(token: string, channel: string, key: string, thread?: string): Promise<string | undefined> {
  let cursor: string | undefined;
  do {
    let page: Page & { messages: SlackMessage[] };
    try {
      page = await slackApi(token, thread ? "conversations.replies" : "conversations.history", {
        channel, limit: 100, ...(thread ? { ts: thread } : {}), ...(cursor ? { cursor } : {}),
      }, READ);
    } catch (error) {
      // Slack can restrict reading public-channel threads with a bot token even though it can
      // post to them. In that case the stable client message ID still accompanies each retry.
      if (thread && error instanceof SlackApiError && ["missing_scope", "not_allowed_token_type", "access_denied"].includes(error.code)) return;
      throw error;
    }
    const found = page.messages.find((message) => message.blocks?.some((block) => block.block_id === key));
    if (found) return found.ts;
    cursor = page.response_metadata?.next_cursor;
  } while (cursor);
  return undefined;
}

async function postMessage(token: string, channel: string, key: string, message: string, thread?: string): Promise<string> {
  const text = shorten(message, SLACK_MESSAGE_LIMIT);
  const { ts } = await slackApi<{ ts: string }>(token, "chat.postMessage", {
    channel,
    text,
    // The stable key goes in Slack's client deduplication field and a retrievable block id.
    client_msg_id: key,
    blocks: [{ type: "section", block_id: key, text: { type: "mrkdwn", text } }],
    unfurl_links: false,
    unfurl_media: false,
    ...(thread ? { thread_ts: thread } : {}),
  });
  return ts;
}

async function messageKey(incidentId: string, key: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${incidentId}:${key}`));
  const bytes = new Uint8Array(hash, 0, 16);
  // Set the version and variant bits for a name-based UUID using SHA-256.
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function setTopic(token: string, channel: string, topic: string): Promise<unknown> {
  return slackApi(token, "conversations.setTopic", { channel, topic });
}

async function inviteByEmail(token: string, channel: string, email: string): Promise<void> {
  const { user } = await slackApi<{ user: { id: string } }>(token, "users.lookupByEmail", { email }, READ);
  await allowAlreadyDone(token, "conversations.invite", { channel, users: user.id }, "already_in_channel");
}

async function allowAlreadyDone(token: string, method: string, args: Record<string, string>, code: string): Promise<void> {
  try {
    await slackApi(token, method, args);
  } catch (error) {
    if (!(error instanceof SlackApiError) || error.code !== code) throw error;
  }
}

function escapeSlack(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function shorten(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

function link(value: string | undefined, label: string): string | undefined {
  if (!value) return;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  return `<${escapeSlack(url.href.replaceAll("|", "%7C"))}|${escapeSlack(label.replaceAll("|", " "))}>`;
}

/**
 * A change as Slack names it: its ref and title, linked when the url is http(s). A title (from
 * GitHub or a Cloudflare audit description) outside that link can't become one: Slack links bare
 * URLs and emails, so unlinkable breaks them up.
 */
function suspectLink(change: SuspectedChange): string {
  const label = `${change.ref} ${change.title}`;
  return link(change.url, label) ?? escapeSlack(unlinkable(label));
}

export function slackMarkdown(markdown: string): string {
  return escapeSlack(markdown).replace(/\*\*([^*\n]+)\*\*/g, "*$1*").replace(/^#{1,6} (.+)$/gm, "*$1*");
}

function statusName(status: Incident["status"]): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

function slackUpdate(incident: Incident, event: IncidentEvent): string | undefined {
  switch (event.type) {
    case "severity_changed":
      return `Severity is now *${event.to}*${event.from ? ` (was ${event.from})` : ""}.`;
    case "status_changed":
      return `Status: ${statusName(event.from)} → *${statusName(event.to)}*.`;
    case "resolved":
      return `*INC-${incident.number} is resolved.* The postmortem is being written.`;
    case "jira_assignee_changed":
      return event.assignee ? `*Jira assignee:* ${escapeSlack(event.assignee)}.` : "Jira assignee cleared.";
    case "jira_comment": {
      const author = event.entry.author ? ` from ${escapeSlack(event.entry.author)}` : "";
      return `*Jira comment${author}*\n${escapeSlack(shorten(event.entry.text, 1800))}`;
    }
    case "suspect_found": {
      // Absolute, so it stays right when the start moves; the web app shows it relative.
      const landed = changeLanded(event.change, incident.timeZone);
      const confidence = confidenceText(event.change);
      const { commitUrl, suggestedFix } = leadDetails(event.change);
      return [
        `*Change worth a look:* ${suspectLink(event.change)}${event.change.simulated ? " _(simulated)_" : ""}${landed ? ` · ${escapeSlack(landed)}` : ""}${confidence ? ` · ${escapeSlack(unlinkable(confidence))}` : ""}`,
        event.change.reason ? escapeSlack(unlinkable(event.change.reason)) : undefined,
        commitUrl ? link(commitUrl, commitLinkText(commitUrl)) : undefined,
        suggestedFix ? `Suggested fix: ${escapeSlack(unlinkable(suggestedFix))}` : undefined,
      ].filter(Boolean).join("\n");
    }
    case "suspect_updated":
      return `${suspectLink(event.change)}: ${escapeSlack(suspectVerdict(event.change))}.`;
    case "signal_found": {
      // The summary carries request paths and exception messages from Workers Logs, which anyone
      // can write: Slack links bare URLs and emails, so unlinkable breaks them up.
      const { summary, dashboardUrl, simulated } = event.signal;
      return [`*Metrics:* ${escapeSlack(unlinkable(summary))}`, simulated ? "_(simulated)_" : undefined, link(httpsUrl(dashboardUrl), "Dashboard")]
        .filter(Boolean).join(" ");
    }
    case "reminder":
      return event.kind === "status_update_due"
        ? "*A status update is due.*"
        : "Nobody is running this incident yet. Who is incident commander?";
    case "postmortem_ready": {
      const summary = event.markdown.split(/^## /m)
        .find((section) => /^Summary\s*\n/i.test(section))?.replace(/^Summary\s*\n/i, "").trim();
      const body = summary || incident.impact;
      return [`*INC-${incident.number} postmortem draft*`, body ? slackMarkdown(shorten(body, 1600)) : undefined].filter(Boolean).join("\n\n");
    }
    case "channel_reply":
      return slackMarkdown(event.text);
    default:
      return undefined;
  }
}
