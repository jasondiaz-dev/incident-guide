import { afterEach, describe, expect, it, vi } from "vitest";
import { blankIncident, type Incident } from "../../shared/incident";
import { jiraOutbound } from "./jira-outbound";
import { jira } from "./jira";

const credentials = { baseUrl: "https://demo.atlassian.net/", projectKey: "INC", email: "guide@example.com", token: "test-token" };
const WEB_URL = "https://guide.example/incidents/incident-12";
const SLACK_URL = "https://slack.com/app_redirect?channel=C12";
const incident: Incident = { ...blankIncident("incident-12"), number: 12, title: "Checkout error", severity: "SEV2" };
const linked: Incident = { ...incident, links: { jiraKey: "INC-12", jiraUrl: "https://demo.atlassian.net/browse/INC-12" } };
const types = { issueTypes: [{ id: "1", name: "Incident", subtask: false }, { id: "2", name: "Task", subtask: false }], total: 2 };

type Call = { path: string; method: string | undefined; query: URLSearchParams; body: unknown; headers: Headers };

function mockJira(handler: (call: Call) => unknown) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe("https://demo.atlassian.net");
    expect(init.redirect).toBe("manual");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe(`Basic ${btoa("guide@example.com:test-token")}`);
    const call = {
      path: url.pathname.replace("/rest/api/3", ""), method: init.method, query: url.searchParams,
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body, headers,
    };
    calls.push(call);
    const response = handler(call);
    return response instanceof Response ? response : Response.json(response);
  }));
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("Jira incident watchers", () => {
  const email = "responder@example.com";

  it.each([
    {
      match: "the exact email among several results",
      results: [
        { accountId: "hidden-id", active: true },
        { accountId: "responder-id", active: true, emailAddress: "Responder@example.com" },
      ],
    },
    {
      match: "the sole active result when Jira hides email",
      results: [{ accountId: "responder-id", active: true }],
    },
  ])("adds $match using a JSON account ID", async ({ results }) => {
    const calls = mockJira(({ path, method, query, body, headers }) => {
      if (path === "/user/search" && method === "GET") {
        expect(query.get("query")).toBe(email);
        return results;
      }
      if (path === "/issue/INC-12/watchers" && method === "POST") {
        expect(body).toBe("responder-id");
        expect(headers.get("Content-Type")).toBe("application/json");
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected ${method} ${path}`);
    });

    await expect(jiraOutbound(credentials).addParticipant!(linked, email)).resolves.toBe("joined");
    expect(calls).toHaveLength(2);
  });

  it.each([
    { match: "no result", results: [] },
    { match: "ambiguous hidden addresses", results: [{ accountId: "first-id", active: true }, { accountId: "second-id", active: true }] },
    { match: "an explicit mismatch", results: [{ accountId: "other-id", active: true, emailAddress: "other@example.com" }] },
    { match: "an inactive matching account", results: [{ accountId: "disabled-id", active: false, emailAddress: email }] },
  ])("does not add a watcher for $match", async ({ results }) => {
    const calls = mockJira(({ path }) => {
      expect(path).toBe("/user/search");
      return results;
    });

    await expect(jiraOutbound(credentials).addParticipant!(linked, email)).resolves.toBe("account_not_found");
    expect(calls).toHaveLength(1);
  });
});

describe("Jira ticket delivery", () => {
  it("uses real Jira for its configured workspace and keeps previously simulated tickets simulated", () => {
    const env = {
      CHANNELS_WORKSPACE: "demo-workspace",
      SIMULATED_CHANNELS: "jira",
      JIRA_BASE_URL: credentials.baseUrl,
      JIRA_PROJECT_KEY: credentials.projectKey,
      JIRA_EMAIL: credentials.email,
      JIRA_API_TOKEN: credentials.token,
      JIRA_ACCOUNT_ID: "test-guide-account",
    };
    const demo = { ...incident, workspace: env.CHANNELS_WORKSPACE };
    const services = { post: vi.fn() };
    expect(jira.outbound(env as unknown as Env, demo, services)?.simulated).toBe(false);
    expect(jira.outbound(env as unknown as Env, { ...demo, workspace: "visitor-workspace" }, services)?.simulated).toBe(true);
    expect(jira.outbound({ ...env, JIRA_ACCOUNT_ID: "" } as unknown as Env, demo, services)?.simulated).toBe(true);

    const previous: Incident = {
      ...demo,
      opening: { status: "done", steps: [{ name: "jira", label: "Jira", status: "skipped" }] },
    };
    expect(jira.outbound(env as unknown as Env, previous, services)?.simulated).toBe(true);
  });

  it("reuses the incident ticket after a remote-link failure before Jira indexes it", async () => {
    let record = incident;
    let routed = false;
    let firstLink = true;
    const calls = mockJira(({ path, method, query }) => {
      if (path === "/search/jql") {
        expect(query.get("jql")).toMatch(/^project = "INC" AND labels = "incident-guide-[0-9a-f]+"$/);
        return { issues: [] };
      }
      if (path === "/priority/search") {
        expect(query.get("priorityName")).toBe("High");
        return { values: [{ id: "3", name: "High" }] };
      }
      if (path === "/issue/createmeta/INC/issuetypes") return types;
      if (path === "/issue" && method === "POST") {
        return { key: "INC-12" };
      }
      if (path === "/issue/INC-12" && method === "GET") {
        expect(record.links.jiraUrl).toBe(linked.links.jiraUrl);
        expect(query.get("fields")).toBe("status");
        return { fields: { status: { name: "Monitoring" } } };
      }
      if (path === "/issue/INC-12/remotelink") {
        expect(record.links.jiraKey).toBe("INC-12");
        expect(routed).toBe(true);
        if (firstLink) {
          firstLink = false;
          return new Response(null, { status: 503 });
        }
        return { id: 23 };
      }
      throw new Error(`Unexpected ${method} ${path}`);
    });
    const adapter = jiraOutbound(credentials);
    const context = {
      description: "Checkout failed after deploy.",
      webUrl: WEB_URL,
      recordLinks: async (links: Partial<Incident["links"]>) => {
        record = { ...record, links: { ...record.links, ...links } };
      },
      registerRoutes: async (routes: string[]) => {
        expect(routes).toEqual(["jira:INC-12"]);
        // A Jira user moves the issue as soon as the Guide starts receiving its webhooks.
        if (!routed) record = { ...record, status: "monitoring" };
        routed = true;
      },
    };
    expect(adapter.canDeliver?.(incident)).toBe(false);
    await expect(adapter.provision!.run(incident, context)).rejects.toThrow("HTTP 503");
    expect(record.links).toEqual({ jiraKey: "INC-12" });
    expect(adapter.canDeliver?.(record)).toBe(false);
    const provisioned = await adapter.provision!.run(record, context);
    expect(provisioned).toMatchObject({ links: linked.links, routes: ["jira:INC-12"] });
    expect(adapter.canDeliver?.(linked)).toBe(true);
    expect(record.status).toBe("monitoring");
    expect(calls.some(({ path, query }) => path.endsWith("/transitions") || query.get("fields") === "status")).toBe(false);

    record = { ...record, links: { ...record.links, ...provisioned.links } };
    expect(adapter.subscribes).toContain("opened");
    await adapter.deliver(record, { type: "opened", number: incident.number, title: incident.title, severity: incident.severity }, { id: 1, attempt: 1 });
    expect(calls.filter(({ query }) => query.get("fields") === "status")).toHaveLength(1);
    expect(calls.some(({ path }) => path.endsWith("/transitions"))).toBe(false);

    await adapter.deliver(record, { type: "links_changed", links: { ...record.links, slackUrl: SLACK_URL } }, { id: 2, attempt: 1 });
    const createdIssues = calls.filter(({ path, method }) => path === "/issue" && method === "POST");
    expect(createdIssues).toHaveLength(1);
    expect(calls.filter(({ path }) => path === "/search/jql")).toHaveLength(1);
    expect(createdIssues[0]?.body).toMatchObject({ fields: {
      project: { key: "INC" }, issuetype: { id: "1" }, summary: "Checkout error", priority: { id: "3" },
      description: { type: "doc", version: 1, content: [
        { content: [{ text: "Checkout failed after deploy." }] },
        { content: [{ text: "Web incident", marks: [{ type: "link", attrs: { href: WEB_URL } }] }] },
      ] },
    } });
    const links = calls.filter(({ path }) => path.endsWith("remotelink"));
    expect(links.map(({ body }) => body)).toEqual([
      { globalId: "incident-guide:web", object: { title: "Web incident", url: WEB_URL } },
      { globalId: "incident-guide:web", object: { title: "Web incident", url: WEB_URL } },
      { globalId: "incident-guide:slack", object: { title: "Slack incident channel", url: SLACK_URL } },
    ]);
  });

  it("uses transition IDs, recovers an accepted comment, and skips stale outbound changes", async () => {
    let status = "Investigating";
    let comment: unknown;
    const calls = mockJira(({ path, method, body }) => {
      if (path === "/issue/INC-12" && method === "GET") return { fields: { status: { name: status } } };
      if (path === "/issue/INC-12/transitions" && method === "GET") return { transitions: [{ id: "42", to: { name: "Monitoring" } }] };
      if (path === "/issue/INC-12/transitions" && method === "POST") {
        expect(body).toEqual({ transition: { id: "42" } });
        status = "Monitoring";
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/comment") && method === "GET") return { comments: comment ? [comment] : [], total: comment ? 1 : 0 };
      if (path.endsWith("/comment") && method === "POST") {
        comment = body;
        return new Response(null, { status: 503 });
      }
      throw new Error(`Unexpected ${method} ${path}`);
    });
    const adapter = jiraOutbound(credentials);
    const change = { type: "status_changed", from: "investigating", to: "monitoring" } as const;
    const record = { ...linked, status: "monitoring" } as const;
    await adapter.deliver(linked, change, { id: 2, attempt: 1 });
    await adapter.deliver(linked, { type: "severity_changed", from: "SEV2", to: "SEV1" }, { id: 3, attempt: 1 });
    expect(calls).toHaveLength(0);
    await expect(adapter.deliver(record, change, { id: 4, attempt: 1 })).rejects.toThrow("HTTP 503");
    await adapter.deliver(record, change, { id: 4, attempt: 2 });
    expect(calls.filter(({ path, method }) => path.endsWith("transitions") && method === "POST")).toHaveLength(1);
    expect(calls.filter(({ path, method }) => path.endsWith("comment") && method === "POST")).toHaveLength(1);
    expect(comment).toMatchObject({ body: { content: [{ content: [{ text: "Status moved to Monitoring." }] }] } });
  });

  it("keeps one linked task and one markdown attachment through retries", async () => {
    const action = { type: "action_item_added", item: { id: "action-1", text: "Add rollout alerts", done: false } } as const;
    let record: Incident = { ...linked, actionItems: [action.item] };
    let linkedOnce = false;
    let attachment: File | null = null;
    const calls = mockJira(({ path, method, body, headers, query }) => {
      if (path === "/search/jql") return { issues: [] };
      if (path === "/issue/createmeta/INC/issuetypes") return types;
      if (path === "/issue" && method === "POST") {
        expect(body).toMatchObject({ fields: { issuetype: { id: "2" }, summary: "Add rollout alerts" } });
        return { key: "INC-14" };
      }
      if (path === "/issueLink") {
        expect(record.actionItems[0]?.jiraKey).toBe("INC-14");
        expect(body).toEqual({ type: { name: "Relates" }, inwardIssue: { key: "INC-14" }, outwardIssue: { key: "INC-12" } });
        if (!linkedOnce) {
          linkedOnce = true;
          return new Response(null, { status: 503 });
        }
        return new Response(null, { status: 201 });
      }
      if (path === "/issue/INC-12" && query.get("fields") === "attachment") {
        return { fields: { attachment: attachment ? [{ filename: attachment.name }] : [] } };
      }
      if (path === "/issue/INC-12/attachments") {
        expect(headers.get("X-Atlassian-Token")).toBe("no-check");
        expect(headers.has("Content-Type")).toBe(false);
        attachment = (body as FormData).get("file") as File;
        expect(attachment.name).toMatch(/^postmortem-[0-9a-f]+\.md$/);
        return new Response(null, { status: 503 });
      }
      throw new Error(`Unexpected ${method} ${path}`);
    });
    const adapter = jiraOutbound(credentials, {
      recordJiraActionKey(itemId: string, jiraKey: string) {
        expect(itemId).toBe(action.item.id);
        record = { ...record, actionItems: record.actionItems.map((item) => item.id === itemId ? { ...item, jiraKey } : item) };
      },
    });
    const postmortem = { type: "postmortem_ready", markdown: "## Summary\n\nThe rollback restored checkout." } as const;
    await expect(adapter.deliver(record, action, { id: 5, attempt: 1 })).rejects.toThrow("HTTP 503");
    expect(action.item).not.toHaveProperty("jiraKey");
    await adapter.deliver(record, action, { id: 5, attempt: 2 });
    await expect(adapter.deliver(linked, postmortem, { id: 6, attempt: 1 })).rejects.toThrow("HTTP 503");
    await adapter.deliver(linked, postmortem, { id: 6, attempt: 2 });
    expect(calls.filter(({ path, method }) => path === "/issue" && method === "POST")).toHaveLength(1);
    expect(calls.filter(({ path }) => path === "/search/jql")).toHaveLength(1);
    expect(calls.filter(({ path }) => path.endsWith("attachments"))).toHaveLength(1);
    await expect((attachment as File | null)?.text()).resolves.toBe(postmortem.markdown);
  });
});

describe("Jira change comments", () => {
  const change = {
    source: "github" as const, where: "acme/checkout", kind: "deploy" as const, ref: "PR #48", title: "Lower timeout",
    url: "https://github.com/acme/checkout/pull/48", at: "2026-12-05T10:00:00.000Z", score: 0.9,
    reason: "Changes the payment client's timeout.", status: "suspected" as const,
  };

  async function commentFor(event: Parameters<NonNullable<ReturnType<typeof jiraOutbound>["deliver"]>>[1]) {
    const calls = mockJira(({ path, method }) => {
      if (method === "GET") return { comments: [], total: 0 };
      if (path === "/issue/INC-12/comment" && method === "POST") return {};
      throw new Error(`Unexpected ${method} ${path}`);
    });
    await jiraOutbound(credentials).deliver(linked, event, { id: 1, attempt: 1 });
    const content = (calls.find(({ method }) => method === "POST")?.body as { body: { content: { content: { text: string; marks?: { attrs: { href: string } }[] }[] }[] } }).body.content[0].content[0];
    return { text: content.text, href: content.marks?.[0]?.attrs.href };
  }

  it("gives the ref, when it landed, the reason and the simulated label, linked", async () => {
    await expect(commentFor({ type: "suspect_found", change: { ...change, simulated: true } })).resolves.toEqual({
      text: "Change worth a look: PR #48 Lower timeout (simulated), deployed 2026-12-05 10:00 UTC. Changes the payment client's timeout.",
      href: change.url,
    });
  });

  async function paragraphsFor(event: Parameters<NonNullable<ReturnType<typeof jiraOutbound>["deliver"]>>[1]) {
    const calls = mockJira(({ path, method }) => {
      if (method === "GET") return { comments: [], total: 0 };
      if (path === "/issue/INC-12/comment" && method === "POST") return {};
      throw new Error(`Unexpected ${method} ${path}`);
    });
    await jiraOutbound(credentials).deliver(linked, event, { id: 1, attempt: 1 });
    const body = (calls.find(({ method }) => method === "POST")?.body as { body: { content: { content: { text: string; marks?: { attrs: { href: string } }[] }[] }[] } }).body;
    return body.content.map(({ content: [node] }) => ({ text: node.text, href: node.marks?.[0]?.attrs.href }));
  }

  it("adds the confidence, commit link and suggested fix (#63)", async () => {
    const cfLead = {
    ...change, source: "cloudflare" as const, where: "acme-checkout", ref: "deploy 7f3a9c1", title: "Deployed version 42 of acme-checkout",
    url: "https://dash.cloudflare.com/0123/workers/services/view/acme-checkout/production/deployments#d42",
    confidence: "high" as const, evidence: "deployed in the onset minute; its version 7f3a9c1 carries 98% of failures",
    commitUrl: "https://github.com/acme/checkout/commit/9c4e7b2",
    suggestedFix: "Roll back acme-checkout to version 41a0000, the one live before this deploy",
  };
    await expect(paragraphsFor({ type: "suspect_found", change: cfLead })).resolves.toEqual([
      { text: `Change worth a look: deploy 7f3a9c1 Deployed version 42 of acme-checkout, deployed 2026-12-05 10:00 UTC · High confidence: ${cfLead.evidence}. ${change.reason}`, href: cfLead.url },
      { text: "GitHub commit 9c4e7b2", href: cfLead.commitUrl },
      { text: `Suggested fix: ${cfLead.suggestedFix}`, href: undefined },
    ]);
  });

  it("does not link a url that isn't https", async () => {
    const { href } = await commentFor({ type: "suspect_found", change: { ...change, url: "javascript:alert(1)" } });
    expect(href).toBeUndefined();
  });

  it("says who decided", async () => {
    await expect(commentFor({ type: "suspect_updated", change: { ...change, status: "confirmed", decidedBy: "Sam" } })).resolves.toMatchObject({
      text: "PR #48 Lower timeout: confirmed as a cause by Sam.",
    });
    await expect(commentFor({ type: "suspect_updated", change: { ...change, status: "ruled_out" } })).resolves.toMatchObject({
      text: "PR #48 Lower timeout: ruled out.",
    });
  });
});
