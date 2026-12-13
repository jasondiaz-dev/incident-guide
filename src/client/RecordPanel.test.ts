import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ChangeScan, SuspectedChange } from "../shared/incident";
import { ChangeScanStatus, SuspectLead } from "./RecordPanel";

const done = (patch: Partial<ChangeScan>): ChangeScan => ({
  status: "done", at: "2026-12-06T19:49:00Z", detail: "", repositories: ["acme/checkout", "acme-checkout"], ...patch,
});
const rendered = (scan: ChangeScan) => renderToStaticMarkup(createElement(ChangeScanStatus, { scan }));

describe("the Record tab's look for changes (#19)", () => {
  it("badges each source that was a stand-in on its own", () => {
    // GitHub's stand-in with a live Cloudflare account.
    const github = rendered(done({ githubSimulated: true }));
    expect(github).toContain("Simulated GitHub history");
    expect(github).not.toContain("Simulated Cloudflare changes");
    // GitHub not read, with the Cloudflare stand-in.
    const cloudflare = rendered(done({ repositories: ["acme-checkout"], cloudflareSimulated: true }));
    expect(cloudflare).not.toContain("Simulated GitHub history");
    expect(cloudflare).toContain("Simulated Cloudflare changes");
    // A record from before the two flags.
    expect(rendered(done({ simulated: true }))).toContain("Simulated GitHub history");
  });

  it("names the sources a running scan reads", () => {
    const html = rendered({ status: "running", at: "2026-12-06T19:49:00Z", detail: "Checking acme/checkout (simulated) and acme-checkout (simulated Cloudflare)" });
    expect(html).toContain("Checking acme/checkout (simulated) and acme-checkout (simulated Cloudflare)…");
    expect(html).not.toContain("Checking GitHub");
  });
});

describe("a lead in the Record tab (#63)", () => {
  const lead: SuspectedChange = {
    source: "cloudflare", where: "acme-checkout", kind: "deploy", ref: "deploy b65c8a0", title: "Deployment",
    url: "https://dash.cloudflare.com/0123/deployments#d42", at: "2026-12-13T09:58:00Z", score: 0.9,
    reason: "Lowers the payment timeout.", status: "suspected", confidence: "high",
    evidence: "deployed in the onset minute; its version b65c8a0 carries 100% of failures",
    commitUrl: "https://github.com/acme/checkout/commit/ff79b37",
    suggestedFix: "Roll back acme-checkout to version 54528b2 (5322486), the one live before this deploy",
  };
  const html = (c: SuspectedChange) =>
    renderToStaticMarkup(createElement(SuspectLead, { change: c, startedAt: "2026-12-13T10:00:00Z", resolved: false }));
  it("shows the level, its evidence, the commit link and the suggested fix above the reason (#63)", () => {
    const shown = html(lead);
    expect(shown).toContain(">High confidence<");
    const at = [lead.evidence!, `href="${lead.commitUrl}"`, `Suggested fix: ${lead.suggestedFix}`, lead.reason].map((t) => shown.indexOf(t));
    expect(at.every((index, i) => index >= 0 && (i === 0 || index > at[i - 1]!))).toBe(true);
  });
});
