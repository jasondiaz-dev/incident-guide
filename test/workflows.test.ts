import { env } from "cloudflare:workers";
import { introspectWorkflow, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IncidentAgent } from "../src/worker/agents/incident-agent";
import { registerChannel } from "../src/worker/channels/registry";
import { CHAT_MODEL } from "../src/worker/llm/model";
import { agent, chat, feed, newId, record, request, settled } from "./app";
import { fakeWorkersAI, systemPrompt, type ChatRequest, WORKFLOW_REPLIES } from "./fake-ai";

/**
 * The two Workflows, run by the local Workflows engine against the real agents: IncidentOpenWorkflow
 * when an incident opens, PostmortemWorkflow when it resolves.
 */

afterEach(() => vi.restoreAllMocks());

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

describe("IncidentOpenWorkflow", () => {
  it("registers the incident, skips the channels not connected yet, and finds similar past incidents", async () => {
    fakeWorkersAI();
    const workspace = `ws-${crypto.randomUUID()}`;
    const team = await getAgentByName(env.TeamAgent, workspace);
    await team.registerIncident({ id: "past-checkout", title: "Checkout API returning errors", openedAt: minutesAgo(600) });
    await team.incidentResolved({
      id: "past-checkout",
      title: "Checkout API returning errors",
      service: "checkout",
      severity: "SEV1",
      openedAt: minutesAgo(600),
      resolvedAt: minutesAgo(540),
      summary: "Checkout returned errors after a bad deploy.",
      openActionItems: ["Add a canary stage to deploys"],
    });
    const id = newId();

    await chat(id, "Checkout API is returning errors again", { workspace });

    const state = await settled(id);
    expect(state.number).toBe(2);
    expect(state.opening.status).toBe("done");
    expect(state.opening.steps.map(({ name, status }) => `${name} ${status}`)).toEqual([
      "record done",
      "jira skipped",
      "slack skipped",
      "link skipped",
      "signals skipped",
      "changes skipped",
      "similar done",
    ]);
    // No turn recorded a service, so there was nothing to look for changes in.
    expect(state.opening.steps.find((step) => step.name === "changes")?.detail).toBe("Waiting for the affected service");
    expect(state.opening.steps.at(-1)?.detail).toBe("INC-1");
    expect(state.similarIncidents).toEqual([
      expect.objectContaining({ id: "past-checkout", number: 1, openActionItems: ["Add a canary stage to deploys"] }),
    ]);
    expect(await feed(id)).toContain(
      "notice: This looks like incidents the team has had before:\n- **INC-1** Checkout API returning errors (1 open action item)",
    );
  });

  it("is caught up on when the agent restarts after missing its callback", async () => {
    fakeWorkersAI();
    const id = newId();
    await chat(id, "Search is down");
    const done = await settled(id);
    const stub = await agent(id);
    // The run finished, but say its callback never arrived, as when a redeploy restarts the agent.
    await runInDurableObject(stub, (instance: IncidentAgent) => {
      instance.setState({ ...instance.state, opening: { ...instance.state.opening, status: "running" } });
    });
    expect((await record(id)).opening.status).toBe("running");

    // What a restart runs. (evictDurableObject can't restart it here: the finished run's stub
    // still holds a reference to the agent.)
    await runInDurableObject(stub, (instance: IncidentAgent) => instance.onStart());

    expect((await record(id)).opening).toEqual(done.opening);
    const jobs = await request(`/agents/incident-agent/${id}/jobs`);
    expect(await jobs.json()).toEqual({ opening: "complete", postmortem: null });
  });

  it("retries failed setup with the original report and the same incident number", async () => {
    fakeWorkersAI();
    const id = newId();
    const description = "Checkout fails after signing in.";
    const retry = () => request(`/agents/incident-agent/${id}/opening`, { method: "POST" });
    expect((await retry()).status).toBe(409);

    const introspector = await introspectWorkflow(env.INCIDENT_OPEN_WORKFLOW);
    try {
      await introspector.modifyAll(async (workflow) => {
        await workflow.disableRetryDelays();
        await workflow.mockStepError({ name: "jira" }, new Error("Jira connection failed"));
      });
      await chat(id, description);
      await settled(id);
    } finally {
      await introspector.dispose();
    }

    const failed = await record(id);
    expect(failed.opening).toMatchObject({ status: "failed", error: expect.stringContaining("Jira connection failed") });
    expect(failed.number).toBeGreaterThan(0);
    await chat(id, "A second browser confirms the problem.");

    const provision = vi.fn(async () => ({ detail: "Checked retry input" }));
    const remove = registerChannel({
      id: "retry-probe",
      outbound: (_env, incident) => incident.id === id ? {
        id: "retry-probe", label: "Retry probe", simulated: false, subscribes: [],
        provision: { label: "Check retry input", run: provision }, deliver: async () => {},
      } : null,
    });
    try {
      const results = await Promise.all([retry(), retry()]);
      expect(results.map(({ status }) => status).sort()).toEqual([202, 409]);
      const done = await settled(id);
      expect(done).toMatchObject({ number: failed.number, title: failed.title, startedAt: failed.startedAt, opening: { status: "done" } });
      expect(done.opening.workflowId).not.toBe(failed.opening.workflowId);
      expect(done.opening.error).toBeUndefined();
      expect(provision).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id, number: failed.number }),
        expect.objectContaining({ description, webUrl: `https://guide.test/incidents/${id}` }),
      );
      expect((await feed(id)).filter((line) => line.startsWith("notice: Opened INC-"))).toHaveLength(1);
    } finally {
      remove();
    }
  });
});

describe("PostmortemWorkflow", () => {
  it("keeps Jira task keys and action items saved after the snapshot", async () => {
    const id = newId();
    const existing = { id: "existing", text: "Add a canary", done: false };
    const late = { id: "late", text: "Check rollout alerts", done: false };
    const suggested = { id: "suggested", text: "Review the response", done: false };
    await runInDurableObject(await agent(id), (instance: IncidentAgent) => {
      instance.setState({ ...instance.state, actionItems: [existing] });
      const snapshot = instance.state.actionItems;
      instance.setState({ ...instance.state, actionItems: [{ ...existing, jiraKey: "INC-2" }, late] });
      instance.postmortemReady({ markdown: "## Summary\nCheckout recovered.", actionItems: [...snapshot, suggested] });
    });

    expect((await record(id)).actionItems).toEqual([{ ...existing, jiraKey: "INC-2" }, suggested, late]);
  });

  /** Opens an incident that started 40 minutes ago, was mitigated 10 minutes ago, and resolves it. */
  async function resolveAnIncident(workspace: string, workflow: Parameters<typeof fakeWorkersAI>[1] = {}) {
    const ai = fakeWorkersAI([
      {
        calls: [
          { name: "add_timeline_event", args: { kind: "detection", text: "Checkout returns 500s.", at: minutesAgo(40) } },
        ],
      },
      { calls: [{ name: "set_service", args: { service: "checkout" } }] },
      { text: "Recorded." },
      { calls: [{ name: "set_status", args: { status: "monitoring", at: minutesAgo(10) } }] },
      { text: "Monitoring." },
      { calls: [{ name: "resolve_incident", args: {} }] },
      { text: "Resolved. Writing the postmortem." },
    ], workflow);
    const id = newId();
    await chat(id, "Checkout has been failing for 40 minutes", { workspace });
    await settled(id);
    await chat(id, "We rolled back 10 minutes ago and it's recovering", { workspace });
    await chat(id, "It's resolved", { workspace });
    return { id, ai };
  }

  it("writes the postmortem with times computed in code, and files what was learned with the workspace", async () => {
    const workspace = `ws-${crypto.randomUUID()}`;
    const { id, ai } = await resolveAnIncident(workspace);

    const state = await settled(id);
    expect(ai.unused()).toBe(0);
    expect(state.status).toBe("resolved");
    expect(state.postmortem.status).toBe("done");
    expect(state.postmortem.steps.map(({ name, status }) => `${name} ${status}`)).toEqual([
      "snapshot done",
      "timeline done",
      "analysis done",
      "actions done",
      "assemble done",
      "publish done",
    ]);
    const markdown = state.postmortem.markdown ?? "";
    expect(markdown).toContain("Time to detect: **40 min** · Time to mitigate: **30 min**");
    expect(markdown).toContain(WORKFLOW_REPLIES.analysis.split("\n")[1]);
    expect(markdown).toContain("## Action items");
    expect(state.actionItems.map((item) => item.text)).toEqual([
      "Add an alert on checkout error rate",
      "Add a canary stage to deploys",
    ]);
    // Resolving cancels the reminders.
    const callbacks = await runInDurableObject(await agent(id), (instance: IncidentAgent) =>
      instance.getSchedules().map((schedule) => schedule.callback),
    );
    expect(callbacks).toEqual([]);

    const team = await getAgentByName(env.TeamAgent, workspace);
    const found = await team.findSimilar({
      id: "a-later-incident",
      text: "Checkout API returning errors: checkout failed for most customers after a deploy",
      service: "checkout",
    });
    expect(found).toEqual([
      expect.objectContaining({
        id,
        summary: "Checkout failed for most customers until the bad deploy was rolled back.",
        openActionItems: ["Add an alert on checkout error rate", "Add a canary stage to deploys"],
      }),
    ]);
  });

  it("never says there are no action items while suggesting some (#74)", async () => {
    const analysis = WORKFLOW_REPLIES.analysis + "\n- There are no action items listed to prevent similar incidents in the future.";
    const { id, ai } = await resolveAnIncident(`ws-${crypto.randomUUID()}`, { analysis });

    const state = await settled(id);
    expect(state.postmortem.status).toBe("done");
    const markdown = state.postmortem.markdown ?? "";
    expect(markdown).not.toContain("no action items");
    expect(markdown).toContain("- Detection was slow.");
    expect(markdown).toContain("- [ ] Add an alert on checkout error rate");
    const system = ai.run.mock.calls
      .filter(([model]) => model === CHAT_MODEL)
      .map(([, input]) => systemPrompt(input as ChatRequest))
      .find((text) => text.startsWith("You write blameless incident postmortems"));
    expect(system).toContain("Action items are suggested in a later step");
  });

  it("shows a failed step on the record, and can be started again", async () => {
    const introspector = await introspectWorkflow(env.POSTMORTEM_WORKFLOW);
    let id: string;
    try {
      // The analysis step fails on every attempt. The local engine also prints this error as an
      // uncaught exception; that is expected.
      await introspector.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: "analysis" }, new Error("4006: you have used up your daily free allocation of 10,000 neurons"));
      });
      ({ id } = await resolveAnIncident(`ws-${crypto.randomUUID()}`));

      const failed = await settled(id);
      expect(failed.postmortem.status).toBe("failed");
      expect(failed.postmortem.steps.map(({ name, status }) => `${name} ${status}`)).toEqual([
        "snapshot done",
        "timeline done",
        "analysis failed",
        "actions pending",
        "assemble pending",
        "publish pending",
      ]);
      expect(await feed(id)).toContain(
        "warning: Writing the postmortem failed: this Cloudflare account has used up its free daily Workers AI allowance. It resets at midnight UTC.",
      );
    } finally {
      await introspector.dispose();
    }

    const again = await request(`/agents/incident-agent/${id}/postmortem`, { method: "POST" });
    expect(again.status).toBe(202);
    const done = await settled(id);
    expect(done.postmortem.status).toBe("done");
    expect(done.postmortem.markdown).toContain("## Summary");
  });

  it("can't be started before the incident is resolved", async () => {
    fakeWorkersAI();
    const id = newId();
    await chat(id, "Search is down");

    const early = await request(`/agents/incident-agent/${id}/postmortem`, { method: "POST" });

    expect(early.status).toBe(409);
    expect(await early.text()).toBe("Resolve the incident first.");
  });
});
