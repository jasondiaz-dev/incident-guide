import { describe, expect, it } from "vitest";
import { dashboardLinks, SIMULATED_FIXTURE_URL } from "./links";

describe("dashboardLinks", () => {
  it("links to the Worker's metrics and deployments and the account's Logs, audit and Worker list", () => {
    const accountId = "a".repeat(32);
    const links = dashboardLinks({
      source: "cloudflare", accountId, token: "fake-read-token", service: "checkout", worker: "acme-checkout",
    });
    expect(links).toEqual({
      metrics: `https://dash.cloudflare.com/${accountId}/workers/services/view/acme-checkout/production/metrics`,
      logs: "https://dash.cloudflare.com/?to=/:account/workers-and-pages/observability",
      deployments: `https://dash.cloudflare.com/${accountId}/workers/services/view/acme-checkout/production/deployments`,
      auditLog: "https://dash.cloudflare.com/?to=/:account/audit-log",
      workers: "https://dash.cloudflare.com/?to=/:account/workers-and-pages",
    });
  });

  it("links all simulated destinations to the checkout fixture", () => {
    const fixture = "https://github.com/jasondiaz-dev/incident-guide/blob/main/src/worker/signals/fixtures/checkout-5xx.json";
    expect(SIMULATED_FIXTURE_URL).toBe(fixture);
    expect(dashboardLinks({ source: "simulated", service: "checkout", worker: "acme-checkout" })).toEqual({
      metrics: fixture,
      logs: fixture,
      deployments: fixture,
      auditLog: fixture,
      workers: fixture,
    });
  });
});
