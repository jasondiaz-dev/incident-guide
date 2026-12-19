import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { vi } from "vitest";
import type { ActivityItem, Incident, IncidentSnapshot, Severity, SuspectedChange } from "../src/shared/incident";
import type { IncidentAgent } from "../src/worker/agents/incident-agent";
import type { InboundEvent } from "../src/worker/channels/types";
import { TEST_CHANNEL_SECRETS } from "./secrets";

/**
 * The web app's requests, made to the Worker the way the browser makes them. Each test uses its
 * own incident id and client address: storage is shared by the tests in a file, and the rate
 * limits count per address.
 */

const ORIGIN = "https://guide.test";

export const WORKSPACE = "test-workspace-0001";

export function newId(): string {
  return `test-${crypto.randomUUID()}`;
}

/** A client address of its own, so one test's requests don't count against another's limits. */
export function newClient(): string {
  const n = () => Math.floor(Math.random() * 254) + 1;
  return `10.${n()}.${n()}.${n()}`;
}

export function request(path: string, init: RequestInit & { client?: string } = {}): Promise<Response> {
  const { client, headers, ...rest } = init;
  return exports.default.fetch(`${ORIGIN}${path}`, {
    ...rest,
    headers: { "cf-connecting-ip": client ?? newClient(), ...(headers as Record<string, string> | undefined) },
  });
}

export type ChatOptions = { author?: string; client?: string; workspace?: string };

/** Sends one chat message and reads the reply stream to the end, as the page does. */
export async function chat(id: string, text: string, options: ChatOptions & { messageId?: string } = {}) {
  return postChat(
    id,
    JSON.stringify({
      message: { id: options.messageId ?? crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] },
      timeZone: "UTC",
      workspace: options.workspace ?? WORKSPACE,
      ...(options.author ? { author: options.author } : {}),
    }),
    options.client,
  );
}

/** POST /chat with any body; reads the reply to the end and waits for the agent to save it. */
export async function postChat(id: string, body: string, client?: string) {
  const response = await request(`/agents/incident-agent/${id}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    ...(client ? { client } : {}),
  });
  const text = await response.text();
  if (response.ok) await idle(id);
  return { status: response.status, body: text };
}

/** The incident's activity feed, oldest first, each item as one line of text. */
export async function feed(id: string): Promise<string[]> {
  const stub = await agent(id);
  const items = await runInDurableObject(stub, (instance) =>
    (instance as unknown as { activity: { latest(limit: number): ActivityItem[] } }).activity.latest(500),
  );
  return items.map((item) =>
    item.type === "notice"
      ? `${item.tone === "warning" ? "warning" : "notice"}: ${item.text}`
      : `${item.source}${item.author ? ` ${item.author}` : ""}: ${item.message.parts
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join(" ")}`,
  );
}

/** The incident record sent to browsers. */
export async function record(id: string): Promise<IncidentSnapshot["state"]> {
  const response = await request(`/agents/incident-agent/${id}`);
  if (!response.ok) throw new Error(`GET the record: ${response.status} ${await response.text()}`);
  return ((await response.json()) as IncidentSnapshot).state;
}

/** The incident record with fields kept inside the Durable Object. */
export async function storedRecord(id: string): Promise<Incident> {
  return runInDurableObject(await agent(id), (instance) => instance.state);
}

/** Confirm or Reject on a proposed role, from the page posting as `author`. */
export function settleRole(id: string, role: string, decision: string, author?: string) {
  return request(`/agents/incident-agent/${id}/roles`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ role, decision, ...(author ? { author } : {}) }),
  });
}

/** Confirm, Rule out or Undo (`reopen`) on a change worth a look, from the page posting as `author` (#17). */
export function settleSuspect(id: string, url: string, decision: string, author?: string) {
  return request(`/agents/incident-agent/${id}/suspects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url, decision, ...(author ? { author } : {}) }),
  });
}

/**
 * Runs a booked look for recent changes now, as the scheduler does when it falls due (#17), and
 * waits for a look that finished at or after `since`. The scan runs detached from the alarm, so
 * this waits on the record. `since` is taken before whatever booked the scan, so a look the
 * scheduler already ran on its own counts too.
 */
export async function scanned(id: string, since: string): Promise<IncidentSnapshot["state"]> {
  const stub = await agent(id);
  await runInDurableObject(stub, (instance) => {
    const due = Math.floor(Date.now() / 1000) * 1000;
    instance.sql`UPDATE cf_agents_jobs SET time = ${due} WHERE fn = 'changeScanDue'`;
  });
  await runDurableObjectAlarm(stub);
  return vi.waitFor(
    async () => {
      const state = await record(id);
      const scan = state.changeScan;
      if (!scan || scan.status === "running" || Date.parse(scan.at) < Date.parse(since)) throw new Error("still checking");
      return state;
    },
    { timeout: 10_000, interval: 50 },
  );
}

/**
 * Runs a booked metrics check now, as the scheduler does when it falls due (#19), and waits for a
 * check that started at or after `since`. Like `scanned`, the check runs detached from the alarm,
 * so this waits on the record, and `since` is taken before whatever booked the check.
 */
export async function metricsChecked(id: string, since: string): Promise<IncidentSnapshot["state"]> {
  const stub = await agent(id);
  await runInDurableObject(stub, (instance) => {
    const due = Math.floor(Date.now() / 1000) * 1000;
    instance.sql`UPDATE cf_agents_jobs SET time = ${due} WHERE fn = 'metricsCheckDue'`;
  });
  await runDurableObjectAlarm(stub);
  return vi.waitFor(
    async () => {
      const state = await record(id);
      const check = state.metrics;
      if (!check || check.status === "running" || Date.parse(check.at) < Date.parse(since)) throw new Error("still checking");
      return state;
    },
    { timeout: 10_000, interval: 50 },
  );
}

/**
 * What the simulated channels posted to the feed, as "<channel>: <text>", once the outbox has
 * delivered everything waiting: a delivered row is deleted, so an empty outbox means no post is
 * still on its way.
 */
export async function simulatedPosts(id: string): Promise<string[]> {
  const stub = await agent(id);
  await vi.waitFor(
    async () => {
      const [row] = await runInDurableObject(stub, (instance) => instance.sql<{ waiting: number }>`SELECT COUNT(*) AS waiting FROM outbox`);
      if ((row?.waiting ?? 0) > 0) throw new Error("deliveries still waiting");
    },
    { timeout: 5_000, interval: 20 },
  );
  const items = await runInDurableObject(stub, (instance) =>
    (instance as unknown as { activity: { latest(limit: number): ActivityItem[] } }).activity.latest(500),
  );
  return items.flatMap((item) => (item.type === "notice" && item.simulated ? [`${item.source}: ${item.text}`] : []));
}

/** Waits for the opening Workflow (and any postmortem) to settle. */
export async function settled(id: string): Promise<IncidentSnapshot["state"]> {
  return vi.waitFor(
    async () => {
      const state = await record(id);
      if (state.opening.status === "running" || state.postmortem.status === "running") throw new Error("still running");
      return state;
    },
    { timeout: 10_000, interval: 50 },
  );
}

/**
 * Two changes worth a look, as a scan of the simulated GitHub history records them (#17): PR #48
 * deployed 2 minutes before the start, and commit 3f9a2c1 50 minutes before it.
 */
export function sampleSuspects(startedAt: string): SuspectedChange[] {
  const at = (minutes: number) => new Date(Date.parse(startedAt) + minutes * 60_000).toISOString();
  const fixture = "https://github.com/jasondiaz-dev/incident-guide/blob/main/src/worker/changes/fixture.ts";
  const common = { source: "github", where: "acme/checkout", status: "suspected", simulated: true } as const;
  return [
    {
      ...common,
      kind: "deploy",
      ref: "PR #48",
      title: "checkout: lower payment provider timeout to 2s",
      url: `${fixture}#pr-48`,
      at: at(-2),
      score: 0.98,
      reason: "Lowers the payment provider timeout below its usual latency.",
    },
    {
      ...common,
      kind: "commit",
      ref: "commit 3f9a2c1",
      title: "Add cart item count to /health",
      url: `${fixture}#commit-3f9a2c1`,
      at: at(-50),
      score: 0.48,
      reason: "Only touches the health endpoint.",
    },
  ];
}

/** The incident's agent, for reaching inside it with runInDurableObject. */
export function agent(id: string) {
  return getAgentByName(env.IncidentAgent, id);
}

export async function setupSlack(severity: Severity | null = null) {
  const id = newId();
  const stub = await agent(id);
  await runInDurableObject(stub, (instance) => {
    instance.setState({
      ...instance.state,
      workspace: TEST_CHANNEL_SECRETS.CHANNELS_WORKSPACE,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      severity,
      links: { slackChannelId: "CINCIDENT" },
    });
  });
  return { id, stub };
}

export async function finishSlackBatch(stub: DurableObjectStub<IncidentAgent>) {
  await runInDurableObject(stub, async (instance) => {
    instance.sql`UPDATE slack_inbox SET received_at = ${Date.now() - 15_001}`;
    await instance.processSlackBatch();
  });
}

/** Wait for Slack's outbox and for the pending announcements to be stamped. */
export async function finishSlackDelivery(stub: DurableObjectStub<IncidentAgent>) {
  await vi.waitFor(async () => {
    await runInDurableObject(stub, async (instance) => {
      await instance.deliverOutbox();
      if (instance.sql`SELECT id FROM outbox WHERE channel = 'slack' LIMIT 1`.length) {
        throw new Error("Slack deliveries still waiting");
      }
      if (instance.state.heldAnnouncements.some(({ postedTs }) => !postedTs)) {
        throw new Error("Slack announcements still unstamped");
      }
    });
  }, { timeout: 5_000, interval: 20 });
}

export function slack(index: number, text: string, mentioned = false, thread?: string): Extract<InboundEvent, { kind: "message" }> {
  const ts = `1764770000.${String(index).padStart(6, "0")}`;
  return {
    kind: "message", id: `CINCIDENT:${ts}`, channel: "slack", source: "slack", at: new Date().toISOString(), author: "Sam",
    text: mentioned ? `<@UGUIDE> ${text}` : text,
    slack: { text, mentioned, threadTs: thread ?? ts },
  };
}

/**
 * Waits until the agent has saved the Guide's reply: the page's copy of the stream can end a
 * moment before the agent's own copy, which holds the next message back until then.
 */
async function idle(id: string): Promise<void> {
  const stub = await agent(id);
  await vi.waitFor(
    async () => {
      const busy = await runInDurableObject(stub, (instance) => (instance as unknown as { replying: boolean }).replying);
      if (busy) throw new Error("still replying");
    },
    { timeout: 5_000, interval: 20 },
  );
}
