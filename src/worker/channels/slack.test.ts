import { afterEach, describe, expect, it, vi } from "vitest";
import { blankIncident } from "../../shared/incident";
import { slack, slackChannelName, slackOutbound } from "./slack";

const TOKEN = "test-slack-token";
const WORKSPACE = "test-slack-workspace";
const JIRA = "https://example.atlassian.net/browse/INC-12";
const WEB = "https://guide.example/incidents/incident-12";
const channel = { id: "C12", name: "inc-12-checkout-error", is_member: true };

const incident = {
  ...blankIncident("incident-12"),
  workspace: WORKSPACE,
  number: 12,
  title: "Checkout error",
  severity: "SEV2" as const,
  links: { jiraKey: "INC-12", jiraUrl: JIRA },
};

function fakeSlack(handle: (method: string, args: Record<string, unknown>) => unknown) {
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: URL, init: RequestInit) => {
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    const method = input.pathname.split("/").pop()!;
    const args = input.search ? Object.fromEntries(input.searchParams) : JSON.parse(String(init.body ?? "{}"));
    calls.push({ method, args });
    return Response.json({ ok: true, ...(handle(method, args) as object) });
  }));
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("real Slack channel", () => {
  it("selects real Slack for the configured workspace and retains previously simulated channels", () => {
    const env = { SLACK_BOT_TOKEN: TOKEN, CHANNELS_WORKSPACE: WORKSPACE, SIMULATED_CHANNELS: "slack" } as unknown as Env;
    const services = { post: vi.fn() };
    expect(slack.outbound(env, incident, services)?.simulated).toBe(false);
    expect(slack.outbound(env, { ...incident, workspace: "public-demo" }, services)?.simulated).toBe(true);
    expect(slack.outbound(env, {
      ...incident,
      opening: { status: "done", steps: [{ name: "slack", label: "Slack", status: "skipped" }] },
    }, services)?.simulated).toBe(true);
  });

  it("makes valid channel names within Slack's length limit", () => {
    expect(slackChannelName(12, "  Café 🚨 errors! ")).toBe("inc-12-cafe-errors");
    expect(slackChannelName(12, "🚨")).toBe("inc-12-incident");
    expect(slackChannelName(12, "checkout-".repeat(10), "-abcdefgh")).toMatch(/^inc-12-[a-z0-9-]{1,64}-abcdefgh$/);
    expect(slackChannelName(12, "x".repeat(100), "-abcdefgh")).toHaveLength(80);
  });

  it("provisions the room and recovers a posted kickoff when the pin failed", async () => {
    let created = false;
    let pinned = false;
    let routes: string[] = [];
    let blocks: unknown;
    let purpose = "";
    const calls = fakeSlack((method, args) => {
      switch (method) {
        case "conversations.create":
          if (created) return { ok: false, error: "name_taken" };
          created = true;
          return { channel };
        case "conversations.setPurpose":
          purpose = String(args.purpose);
          return {};
        case "conversations.list":
          return { channels: [{ ...channel, purpose: { value: purpose } }] };
        case "users.lookupByEmail":
          expect(args.email).toBe("sam@example.com");
          return { user: { id: "U123" } };
        case "conversations.invite":
          expect(routes).toEqual(["slack:C12"]);
          return { ok: false, error: "already_in_channel" };
        case "conversations.setTopic":
          expect(args).toEqual({ channel: "C12", topic: JIRA });
          return {};
        case "chat.postMessage":
          blocks = args.blocks;
          return { ts: "1234.123456" };
        case "conversations.history":
          return { messages: [{ ts: "1234.123456", blocks }] };
        case "pins.add":
          expect(args).toEqual({ channel: "C12", timestamp: "1234.123456" });
          if (pinned) return {};
          pinned = true;
          return { ok: false, error: "internal_error" };
        default:
          throw new Error(`Unexpected Slack method ${method}`);
      }
    });
    const adapter = slackOutbound(TOKEN, "Sam@Example.com, sam@example.com");
    const context = { description: "Errors > 20%", webUrl: WEB, registerRoutes: async (keys: string[]) => { routes = keys; } };
    await expect(adapter.provision!.run(incident, context)).rejects.toThrow("Slack pins.add: internal_error");
    await expect(adapter.provision!.run(incident, context)).resolves.toMatchObject({
      links: { slackChannelId: "C12", slackUrl: "https://slack.com/app_redirect?channel=C12" },
      routes: ["slack:C12"],
    });
    const posts = calls.filter(({ method }) => method === "chat.postMessage");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.args.text).toContain(`*INC-12: Checkout error*\n*Severity:* SEV2\n<${JIRA}|Jira INC-12> · <${WEB}|Open the web incident>\nErrors &gt; 20%`);
    expect(calls.filter(({ method }) => method === "users.lookupByEmail")).toHaveLength(1);
    expect(calls.at(-1)?.method).toBe("conversations.invite");
  });

  it("opens a separate room if the usual name belongs to another incident", async () => {
    const calls = fakeSlack((method, args) => {
      if (method === "conversations.create") {
        return args.name === channel.name
          ? { ok: false, error: "name_taken" }
          : { channel: { id: "C_OTHER", name: args.name } };
      }
      if (method === "conversations.list") return { channels: [{ ...channel, purpose: { value: "Incident Guide: another" } }] };
      if (method === "chat.postMessage") return { ts: "1234.123456" };
      return {};
    });
    await expect(slackOutbound(TOKEN).provision!.run({ ...incident, links: {} })).resolves.toMatchObject({ routes: ["slack:C_OTHER"] });
    const create = calls.filter(({ method }) => method === "conversations.create");
    expect(create[1]?.args.name).toMatch(/^inc-12-checkout-error-[a-f0-9]{8}$/);
    expect(calls.filter(({ args }) => args.channel === channel.id)).toHaveLength(0);
  });

  it("finds a portal participant by email and accepts an existing channel membership", async () => {
    const calls = fakeSlack((method) => {
      if (method === "users.lookupByEmail") return { user: { id: "U123" } };
      if (method === "conversations.invite") return { ok: false, error: "already_in_channel" };
      throw new Error(`Unexpected Slack method ${method}`);
    });
    const linked = { ...incident, links: { ...incident.links, slackChannelId: channel.id } };
    await expect(slackOutbound(TOKEN).addParticipant!(linked, "sam@example.com")).resolves.toBe("joined");
    expect(calls).toEqual([
      { method: "users.lookupByEmail", args: { email: "sam@example.com" } },
      { method: "conversations.invite", args: { channel: "C12", users: "U123" } },
    ]);
  });

  it("reports a missing Slack account and lets other lookup failures retry", async () => {
    const calls = fakeSlack((method, { email }) => {
      if (method !== "users.lookupByEmail") throw new Error(`Unexpected Slack method ${method}`);
      return { ok: false, error: email === "sam@example.com" ? "users_not_found" : "ratelimited" };
    });
    const adapter = slackOutbound(TOKEN);
    const linked = { ...incident, links: { ...incident.links, slackChannelId: channel.id } };
    await expect(adapter.addParticipant!(linked, "sam@example.com")).resolves.toBe("account_not_found");
    await expect(adapter.addParticipant!(linked, "lee@example.com")).rejects.toThrow("Slack users.lookupByEmail: ratelimited");
    expect(calls).toHaveLength(2);
  });

  it("posts updates and puts replies in their original thread without duplicating an accepted post", async () => {
    let blocks: unknown;
    const calls = fakeSlack((method, args) => {
      if (method === "chat.postMessage") {
        blocks = args.blocks;
        if (args.thread_ts) throw new Error("The reply was accepted but the connection closed.");
        return { ts: "1234.123456" };
      }
      if (method === "conversations.replies") return { messages: [{ ts: "1234.123456", blocks }] };
      throw new Error(`Unexpected Slack method ${method}`);
    });
    const adapter = slackOutbound(TOKEN);
    const linked = { ...incident, links: { ...incident.links, slackChannelId: channel.id } };
    await adapter.deliver(linked, { type: "status_changed", from: "investigating", to: "monitoring" }, { id: 1, attempt: 1 });
    await adapter.deliver(linked, {
      type: "postmortem_ready",
      markdown: "# Report\n\n## Summary\n\nErrors dropped after rollback.\n\nCheckout was restored.\n\n## Timeline\nLater details.",
    }, { id: 2, attempt: 1 });
    const reply = { type: "channel_reply", text: "**Recovered**", threadTs: "1234.000100" } as const;
    await expect(adapter.deliver(linked, reply, { id: 3, attempt: 1 })).rejects.toThrow("accepted");
    await expect(adapter.deliver(linked, reply, { id: 3, attempt: 2 })).resolves.toEqual({ postedTs: "1234.123456" });
    expect(calls.map(({ method }) => method)).toEqual([
      "chat.postMessage", "chat.postMessage", "chat.postMessage", "conversations.replies",
    ]);
    expect(calls[0]?.args.text).toBe("Status: Investigating → *Monitoring*.");
    expect(calls[1]?.args.text).toBe("*INC-12 postmortem draft*\n\nErrors dropped after rollback.\n\nCheckout was restored.");
    expect(calls[2]?.args).toMatchObject({ thread_ts: "1234.000100", text: "*Recovered*" });
    expect(calls[3]?.args.ts).toBe("1234.000100");
  });

  it("retries a reply using the same message ID if Slack restricts thread history", async () => {
    let posted = false;
    const calls = fakeSlack((method) => {
      if (method === "conversations.replies") return { ok: false, error: "missing_scope" };
      if (method !== "chat.postMessage") throw new Error(`Unexpected Slack method ${method}`);
      if (posted) return { ts: "1234.123456" };
      posted = true;
      return { ok: false, error: "internal_error" };
    });
    const adapter = slackOutbound(TOKEN);
    const linked = { ...incident, links: { slackChannelId: channel.id } };
    const reply = { type: "channel_reply", text: "Recovered", threadTs: "1234.000100" } as const;
    await expect(adapter.deliver(linked, reply, { id: 9, attempt: 1 })).rejects.toThrow("internal_error");
    await expect(adapter.deliver(linked, reply, { id: 9, attempt: 2 })).resolves.toEqual({ postedTs: "1234.123456" });
    const posts = calls.filter(({ method }) => method === "chat.postMessage");
    expect(posts).toHaveLength(2);
    expect(posts[1]?.args).toEqual(posts[0]?.args);
  });

  it("does not block later channel updates when the original thread was removed", async () => {
    fakeSlack((_method, args) => args.thread_ts ? { ok: false, error: "cannot_reply_to_message" } : { ts: "1234.123456" });
    const adapter = slackOutbound(TOKEN);
    const linked = { ...incident, links: { slackChannelId: channel.id } };
    await expect(adapter.deliver(linked, { type: "channel_reply", text: "Recovered", threadTs: "1234.000100" }, { id: 9, attempt: 1 })).resolves.toBeUndefined();
    await expect(adapter.deliver(linked, { type: "status_changed", from: "investigating", to: "monitoring" }, { id: 10, attempt: 1 })).resolves.toEqual({ postedTs: "1234.123456" });
  });
});

describe("Slack change notices", () => {
  const change = {
    source: "github" as const, where: "acme/checkout", kind: "deploy" as const, ref: "PR #48", title: "Lower <timeout> & retries",
    url: "https://github.com/acme/checkout/pull/48", at: "2026-12-05T10:00:00.000Z", score: 0.9,
    reason: "Changes the payment client's timeout.", status: "suspected" as const,
  };

  it("names a change by ref, says when it landed, gives its reason and labels simulated history", async () => {
    const calls = fakeSlack(() => ({ ts: "1.1" }));
    const adapter = slackOutbound(TOKEN);
    const linked = { ...incident, links: { slackChannelId: channel.id } };
    await adapter.deliver(linked, { type: "suspect_found", change: { ...change, simulated: true } }, { id: 1, attempt: 1 });
    await adapter.deliver(
      { ...linked, timeZone: "America/New_York" },
      { type: "suspect_found", change: { ...change, url: "javascript:alert(1)" } },
      { id: 2, attempt: 1 },
    );
    expect(calls[0]?.args.text).toBe(
      "*Change worth a look:* <https://github.com/acme/checkout/pull/48|PR #48 Lower &lt;timeout&gt; &amp; retries> _(simulated)_ · deployed 2026-12-05 10:00 UTC\nChanges the payment client's timeout.",
    );
    expect(calls[1]?.args.text).toBe(
      "*Change worth a look:* PR #48 Lower &lt;timeout&gt; &amp; retries · deployed 2026-12-05 05:00 EST\nChanges the payment client's timeout.",
    );
  });

  it("adds the confidence, commit link and suggested fix (#63)", async () => {
    const cfLead = {
    ...change, source: "cloudflare" as const, where: "acme-checkout", ref: "deploy 7f3a9c1", title: "Deployed version 42 of acme-checkout",
    url: "https://dash.cloudflare.com/0123/workers/services/view/acme-checkout/production/deployments#d42",
    confidence: "high" as const, evidence: "deployed in the onset minute; its version 7f3a9c1 carries 98% of failures",
    commitUrl: "https://github.com/acme/checkout/commit/9c4e7b2",
    suggestedFix: "Roll back acme-checkout to version 41a0000, the one live before this deploy",
  };
    const calls = fakeSlack(() => ({ ts: "1.1" }));
    const linked = { ...incident, links: { slackChannelId: channel.id } };
    await slackOutbound(TOKEN).deliver(linked, { type: "suspect_found", change: cfLead }, { id: 1, attempt: 1 });
    expect(calls[0]?.args.text).toBe(
      `*Change worth a look:* <${cfLead.url}|deploy 7f3a9c1 Deployed version 42 of acme-checkout> · deployed 2026-12-05 10:00 UTC · High confidence: ${cfLead.evidence}\n${change.reason}\n<${cfLead.commitUrl}|GitHub commit 9c4e7b2>\nSuggested fix: ${cfLead.suggestedFix}`,
    );
  });

  it("says who confirmed or ruled out a change", async () => {
    const calls = fakeSlack(() => ({ ts: "1.1" }));
    const adapter = slackOutbound(TOKEN);
    const linked = { ...incident, links: { slackChannelId: channel.id } };
    const plain = { ...change, title: "Lower timeout" };
    const link = "<https://github.com/acme/checkout/pull/48|PR #48 Lower timeout>";
    await adapter.deliver(linked, { type: "suspect_updated", change: { ...plain, status: "confirmed", decidedBy: "Sam" } }, { id: 1, attempt: 1 });
    await adapter.deliver(linked, { type: "suspect_updated", change: { ...plain, status: "ruled_out" } }, { id: 2, attempt: 1 });
    await adapter.deliver(linked, { type: "suspect_updated", change: plain }, { id: 3, attempt: 1 });
    expect(calls.map((call) => call.args.text)).toEqual([
      `${link}: confirmed as a cause by Sam.`,
      `${link}: ruled out.`,
      `${link}: under suspicion again.`,
    ]);
  });
});
