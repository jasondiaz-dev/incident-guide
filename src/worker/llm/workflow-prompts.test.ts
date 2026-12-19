import { expect, it, vi } from "vitest";
import { blankIncident, type ImpactMetrics } from "../../shared/incident";
import { withoutActionItemTalk, writeAnalysis } from "./workflow-prompts";

const impact: ImpactMetrics = {
  failedRequests: 1240, requests: 6880, percentAffected: 18, minutes: 21,
  from: "2026-12-06T14:01:00.000Z", to: "2026-12-06T14:22:00.000Z",
  worker: "acme-checkout", source: "logs", sampled: true, simulated: true,
};

function fakeEnv(content: string) {
  const run = vi.fn(async (_model: string, _input: unknown) => Response.json({
    id: "chatcmpl-fake",
    object: "chat.completion",
    created: 1_780_000_000,
    model: "fake",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
  }));
  const env = { AI: { run } } as unknown as Env;
  return { env, run };
}

it.each([impact, undefined])("passes the measured impact or its absence to the analysis model (%j)", async (impactMetrics) => {
  const { env, run } = fakeEnv("## Summary\nCheckout failed.");
  const incident = { ...blankIncident("inc-test"), impactMetrics };
  expect(await writeAnalysis(env, incident, {})).toBe("## Summary\nCheckout failed.");
  const { messages } = run.mock.calls[0]![1] as { messages: { role: string; content: string }[] };
  const instructions = messages.find((message) => message.role === "system")!.content;
  const prompt = messages.find((message) => message.role === "user")!.content;
  // The sentence code wrote, as the postmortem's Impact section shows it: nothing raw to add up or reword.
  expect(JSON.parse(prompt.slice("Incident record:\n".length)).impactFromMetrics).toBe(
    impactMetrics ? "1,240 of 6,880 requests failed (18.0%) over 21 min. Source: Workers Logs, sampled, simulated." : "not measured",
  );
  expect(instructions).toContain("quote these numbers exactly and never compute others");
  expect(instructions).toContain("Action items are suggested in a later step");
  expect(JSON.parse(prompt.slice("Incident record:\n".length))).not.toHaveProperty("actionItems");
});

it("keeps the analysis from judging action items, which a later step suggests (#74)", async () => {
  const { env, run } = fakeEnv("## Summary\nCheckout failed.\n## What could be better\n- Detection was slow.\n- There are no action items listed to prevent similar incidents in the future.");
  const incident = { ...blankIncident("inc-test"), actionItems: [{ id: "a1", text: "Add a canary", done: false }] };
  expect(await writeAnalysis(env, incident, {})).toBe("## Summary\nCheckout failed.\n## What could be better\n- Detection was slow.");
  // The items raised so far never reach the analysis, so it has no list to judge.
  const { messages } = run.mock.calls[0]![1] as { messages: { role: string; content: string }[] };
  expect(messages.find((message) => message.role === "user")!.content).not.toContain("Add a canary");
});

it.each([
  ["## What could be better\n- There are no action items.", "## What could be better\nNot recorded."],
  ["## What could be better\n\n- There are no action items.\n\n## Impact\nCheckout was down.", "## What could be better\n\nNot recorded.\n\n## Impact\nCheckout was down."],
  ["## Summary\nCheckout failed after a deploy. No action items were recorded. The rollback fixed it.", "## Summary\nCheckout failed after a deploy. The rollback fixed it."],
  ["## What went well\n1. Quick rollback.\n2. Follow-up work was agreed on.", "## What went well\n1. Quick rollback."],
  ["## Summary\nA follow-up deploy restored the timeout.", "## Summary\nA follow-up deploy restored the timeout."],
  // A section the model left empty, or a heading followed by a subheading, stays as written.
  ["## Root cause and contributing factors\n### Contributing factors\n- Timeout lowered.\n## What went well", "## Root cause and contributing factors\n### Contributing factors\n- Timeout lowered.\n## What went well"],
  // The wrapped rest of a dropped item goes with it.
  ["## What could be better\n- Detection was slow.\n- There are no action items\n  listed for the future.\n- Paging was late.", "## What could be better\n- Detection was slow.\n- Paging was late."],
  ["## What could be better\n* Action-items weren't assigned owners.\n## Impact\nNot recorded.", "## What could be better\nNot recorded.\n## Impact\nNot recorded."],
])("removes action-item talk from the analysis: %j", (input, expected) => {
  expect(withoutActionItemTalk(input)).toBe(expected);
});
