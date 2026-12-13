import type { ActionItem, Incident, Severity, Status } from "../../shared/incident";
import { ROLE_PHRASES } from "../../shared/roles";
import { changeLanded, commitLinkText, confidenceText, httpsUrl, leadDetails, suspectVerdict } from "../../shared/suspects";
import { jiraApi, type JiraCredentials } from "./jira-api";
import { JIRA_PRIORITIES } from "./simulated";
import type { ChannelAdapter, ChannelServices } from "./types";

const COMMENT_PROPERTY = "incident-guide.delivery";
const STATUS_NAMES: Record<Status, string> = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
  resolved: "Resolved",
};

type Api = ReturnType<typeof jiraApi>;
type Named = { id: string; name: string };
type Issue = { key: string };
type JiraUser = { accountId: string; active: boolean; emailAddress?: string | null };
type Document = ReturnType<typeof document>;

export function jiraOutbound(credentials: JiraCredentials, services?: Pick<ChannelServices, "recordJiraActionKey">): ChannelAdapter {
  const api = jiraApi(credentials);
  const { projectKey } = credentials;

  return {
    id: "jira",
    label: "Jira",
    simulated: false,
    subscribes: [
      "opened", "severity_changed", "status_changed", "resolved", "role_confirmed", "timeline_entry",
      "suspect_found", "suspect_updated", "signal_found", "links_changed", "action_item_added", "postmortem_ready",
    ],
    canDeliver: (incident) => Boolean(incident.links.jiraKey && incident.links.jiraUrl),
    async addParticipant(incident, email) {
      const key = incident.links.jiraKey;
      if (!key) throw new Error("The Jira ticket has not been linked yet.");
      const results = await api.request<JiraUser[]>("/user/search", { query: { query: email } });
      const active = results.filter((user) => user.active && user.accountId);
      const normalizedEmail = email.toLowerCase();
      const exact = active.filter((user) => user.emailAddress?.toLowerCase() === normalizedEmail);
      const matches = exact.length > 0 ? exact : active;
      const [user] = matches;
      // A result with a hidden address is usable only if it was the sole active result.
      if (matches.length !== 1 || !user || (exact.length === 0 && user.emailAddress)) return "account_not_found";
      await api.request(`${issuePath(key)}/watchers`, { method: "POST", json: user.accountId });
      return "joined";
    },
    provision: {
      label: "Create the Jira ticket",
      async run(incident, context) {
        const { slackUrl } = incident.links;
        const links = [
          { title: "Web incident", url: context?.webUrl, name: "web" },
          { title: "Slack incident channel", url: slackUrl, name: "slack" },
        ];
        const label = `incident-guide-${await digest(incident.id)}`;
        let key = incident.links.jiraKey ?? (await findIssue(api, projectKey, label))?.key;
        if (!key) {
          const paragraphs = [paragraph(context?.description || incident.title)];
          for (const { title, url } of links) {
            if (url) paragraphs.push(paragraph(title, url));
          }
          const priority = incident.severity ? await priorityId(api, incident.severity) : undefined;
          ({ key } = await createIssue(api, projectKey, "Incident", label, incident.title, document(paragraphs), priority));
        }
        // Jira search may not find a newly created ticket until its index catches up.
        if (!incident.links.jiraKey) await context?.recordLinks?.({ jiraKey: key });
        const routes = [`jira:${key}`];
        await context?.registerRoutes?.(routes);
        for (const { title, url, name } of links) {
          if (url) await linkExternal(api, key, name, title, url);
        }
        return {
          links: { jiraKey: key, jiraUrl: `${api.baseUrl}/browse/${encodeURIComponent(key)}` },
          routes,
          detail: `Created ${key}`,
        };
      },
    },
    async deliver(incident, event, delivery) {
      const key = incident.links.jiraKey;
      if (!key) throw new Error("The Jira ticket has not been linked yet.");
      const path = issuePath(key);
      const comment = (text: string, url?: string, more: ReturnType<typeof paragraph>[] = []) => addComment(api, key, delivery.id, text, url, more);

      switch (event.type) {
        case "opened":
          // Provisioning can receive Jira edits before it finishes. Start status sync only once
          // the ticket is linked, when delivery can use the live record instead of its snapshot.
          await transition(api, key, incident.status);
          return;
        case "severity_changed": {
          // An older queued change must not undo a more recent Jira edit or web update.
          if (incident.severity !== event.to) return;
          const id = await priorityId(api, event.to);
          await api.request(path, { method: "PUT", json: { fields: { priority: { id } } } });
          return;
        }
        case "status_changed":
          if (incident.status !== event.to) return;
          await transition(api, key, event.to);
          await comment(`Status moved to ${STATUS_NAMES[event.to]}.`);
          return;
        case "resolved":
          await transition(api, key, "resolved");
          await comment("Incident resolved. The postmortem is being written.");
          return;
        case "role_confirmed":
          await comment(`${event.person} confirmed they are ${ROLE_PHRASES[event.role]}.`);
          return;
        case "timeline_entry":
          if (event.entry.kind === "action" || event.entry.kind === "comms") await comment(event.entry.text);
          return;
        case "suspect_found": {
          // Absolute, so it stays right when the start moves; the web app shows it relative.
          const landed = changeLanded(event.change, incident.timeZone);
          const confidence = confidenceText(event.change);
          const { commitUrl, suggestedFix } = leadDetails(event.change);
          await comment(
            `Change worth a look: ${event.change.ref} ${event.change.title}${event.change.simulated ? " (simulated)" : ""}${landed ? `, ${landed}` : ""}${confidence ? ` · ${confidence}` : ""}.${event.change.reason ? ` ${event.change.reason}` : ""}`,
            httpsUrl(event.change.url),
            [
              ...(commitUrl ? [paragraph(commitLinkText(commitUrl), commitUrl)] : []),
              ...(suggestedFix ? [paragraph(`Suggested fix: ${suggestedFix}`)] : []),
            ],
          );
          return;
        }
        case "suspect_updated":
          await comment(`${event.change.ref} ${event.change.title}: ${suspectVerdict(event.change)}.`, httpsUrl(event.change.url));
          return;
        case "signal_found": {
          const { summary, dashboardUrl, simulated } = event.signal;
          await comment(`${summary}${simulated ? " (simulated)" : ""}`, httpsUrl(dashboardUrl));
          return;
        }
        case "links_changed":
          if (event.links.slackUrl) await linkExternal(api, key, "slack", "Slack incident channel", event.links.slackUrl);
          return;
        case "action_item_added":
          await makeActionItem(api, projectKey, incident, key, event.item, services?.recordJiraActionKey);
          return;
        case "postmortem_ready":
          await attachPostmortem(api, key, event.markdown);
          return;
      }
    },
  };
}

const issuePath = (key: string) => `/issue/${encodeURIComponent(key)}`;

/** A stable label lets an opening step or action creation recover an already-created issue. */
async function findIssue(api: Api, projectKey: string, label: string): Promise<Issue | undefined> {
  const { issues } = await api.request<{ issues: Issue[] }>("/search/jql", {
    query: { jql: `project = ${JSON.stringify(projectKey)} AND labels = ${JSON.stringify(label)}`, fields: "key", maxResults: 1 },
  });
  return issues[0];
}

async function createIssue(
  api: Api, projectKey: string, type: "Incident" | "Task", label: string, summary: string, description: Document, priority?: string,
): Promise<Issue> {
  const path = `/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes`;
  let startAt = 0;
  while (true) {
    const { issueTypes, total } = await api.request<{ issueTypes: (Named & { subtask: boolean })[]; total: number }>(path, {
      query: { startAt, maxResults: 100 },
    });
    const issueType = issueTypes.find(({ name, subtask }) => !subtask && name.toLowerCase() === type.toLowerCase());
    if (issueType) {
      return api.request<Issue>("/issue", {
        method: "POST",
        json: {
          fields: {
            project: { key: projectKey },
            issuetype: { id: issueType.id },
            summary: summary.slice(0, 255),
            description,
            labels: [label],
            ...(priority ? { priority: { id: priority } } : {}),
          },
        },
      });
    }
    if (issueTypes.length === 0 || startAt + issueTypes.length >= total) throw new Error(`Jira project ${projectKey} needs an ${type} issue type.`);
    startAt += issueTypes.length;
  }
}

async function priorityId(api: Api, severity: Severity): Promise<string> {
  const priorityName = JIRA_PRIORITIES[severity];
  const { values } = await api.request<{ values: Named[] }>("/priority/search", { query: { priorityName } });
  const priority = values.find(({ name }) => name.toLowerCase() === priorityName.toLowerCase());
  if (!priority) throw new Error(`Jira priority ${priorityName} is unavailable.`);
  return priority.id;
}

async function transition(api: Api, key: string, status: Status): Promise<void> {
  const path = issuePath(key);
  const { fields } = await api.request<{ fields: { status: Named } }>(path, { query: { fields: "status" } });
  if (fields.status.name.toLowerCase() === status) return;
  const { transitions } = await api.request<{ transitions: { id: string; to: Named }[] }>(`${path}/transitions`);
  const target = transitions.find(({ to }) => to.name.toLowerCase() === status);
  if (!target) throw new Error(`Jira ticket ${key} cannot transition to ${STATUS_NAMES[status]} from ${fields.status.name}.`);
  await api.request(`${path}/transitions`, { method: "POST", json: { transition: { id: target.id } } });
}

async function linkExternal(api: Api, key: string, name: string, title: string, url: string): Promise<void> {
  await api.request(`${issuePath(key)}/remotelink`, {
    method: "POST",
    json: { globalId: `incident-guide:${name}`, object: { title, url } },
  });
}

async function addComment(api: Api, key: string, delivery: number, text: string, url?: string, more: ReturnType<typeof paragraph>[] = []): Promise<void> {
  type Comment = { properties?: { key: string; value?: { delivery: number } }[] };
  const path = `${issuePath(key)}/comment`;
  let startAt = 0;
  while (true) {
    const { comments, total } = await api.request<{ comments: Comment[]; total: number }>(path, {
      query: { expand: "properties", orderBy: "-created", startAt, maxResults: 100 },
    });
    if (comments.some(({ properties }) => properties?.some((entry) => entry.key === COMMENT_PROPERTY && entry.value?.delivery === delivery))) return;
    startAt += comments.length;
    if (comments.length === 0 || startAt >= total) break;
  }
  await api.request(path, {
    method: "POST",
    json: { body: document([paragraph(text, url), ...more]), properties: [{ key: COMMENT_PROPERTY, value: { delivery } }] },
  });
}

async function makeActionItem(
  api: Api, projectKey: string, incident: Incident, key: string, item: ActionItem,
  recordKey: ChannelServices["recordJiraActionKey"],
): Promise<void> {
  let actionKey = incident.actionItems.find((action) => action.id === item.id)?.jiraKey ?? item.jiraKey;
  if (!actionKey) {
    const label = `incident-guide-action-${await digest(JSON.stringify([incident.id, item.id]))}`;
    const paragraphs = [paragraph(`Follow-up from ${key}.`, `${api.baseUrl}/browse/${encodeURIComponent(key)}`), paragraph(item.text)];
    if (item.owner) paragraphs.push(paragraph(`Owner: ${item.owner}`));
    const issue = (await findIssue(api, projectKey, label)) ?? await createIssue(api, projectKey, "Task", label, item.text, document(paragraphs));
    actionKey = issue.key;
    recordKey?.(item.id, actionKey);
  }
  // Jira treats an existing link as success. Do not include a comment that Jira would add again.
  await api.request("/issueLink", {
    method: "POST",
    json: { type: { name: "Relates" }, inwardIssue: { key: actionKey }, outwardIssue: { key } },
  });
}

async function attachPostmortem(api: Api, key: string, markdown: string): Promise<void> {
  const filename = `postmortem-${await digest(markdown)}.md`;
  const path = issuePath(key);
  const { fields } = await api.request<{ fields: { attachment?: { filename: string }[] } }>(path, { query: { fields: "attachment" } });
  if (fields.attachment?.some((attachment) => attachment.filename === filename)) return;
  const form = new FormData();
  form.append("file", new Blob([markdown], { type: "text/markdown; charset=utf-8" }), filename);
  await api.request(`${path}/attachments`, { method: "POST", form });
}

function paragraph(text: string, url?: string) {
  return {
    type: "paragraph",
    content: [{ type: "text", text, ...(url ? { marks: [{ type: "link", attrs: { href: url } }] } : {}) }],
  };
}

function document(content: ReturnType<typeof paragraph>[]) {
  return { type: "doc", version: 1, content };
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes).subarray(0, 12), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
