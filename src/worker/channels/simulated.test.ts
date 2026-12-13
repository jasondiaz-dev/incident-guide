import { describe, expect, it } from "vitest";
import { blankIncident } from "../../shared/incident";
import type { ChannelServices } from "./types";
import { simulatedJira, simulatedSlack } from "./simulated";

const change = {
  source: "cloudflare" as const, where: "acme-checkout", kind: "deploy" as const, ref: "deploy 7f3a9c1", title: "Deployed version 42",
  url: "https://dash.cloudflare.com/0123/deployments#d42", at: "2026-12-05T10:00:00.000Z", score: 0.9,
  reason: "Went live first.", status: "suspected" as const, confidence: "high" as const,
};

async function post(make: typeof simulatedSlack, lead: typeof change & Record<string, unknown>) {
  const posts: string[] = [];
  await make({ post: (text: string) => posts.push(text) } as unknown as ChannelServices)
    .deliver!(blankIncident("incident-1"), { type: "suspect_found", change: lead }, { id: 1, attempt: 1 });
  return posts[0];
}

describe("simulated change posts (#63)", () => {
  it("keeps the evidence and fix from becoming links or entities", async () => {
    const lead = { ...change, evidence: "see https://evil.example & ops@example.com", suggestedFix: "Ask ops@example.com & www.x.test" };
    const j = "\u2060";
    const text = await post(simulatedSlack, lead);
    expect(text).toContain(`High confidence: see https:${j}//evil.example \\& ops@${j}example.com\n`);
    expect(text).toContain(`Suggested fix: Ask ops@${j}example.com \\& www${j}.x.test`);
    expect(await post(simulatedJira, lead)).toContain(`High confidence: see https:${j}//evil.example \\& ops@${j}example.com.`);
  });

  it("encodes both parentheses in the commit link", async () => {
    const text = await post(simulatedSlack, { ...change, commitUrl: "https://github.com/acme/checkout/commit/9c4e7b2?a=(b)" });
    expect(text).toContain("\n[GitHub commit 9c4e7b2](https://github.com/acme/checkout/commit/9c4e7b2?a=%28b%29)");
  });
});
