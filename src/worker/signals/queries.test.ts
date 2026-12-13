import { describe, expect, it } from "vitest";
import * as script from "../../../scripts/check-cloudflare.mjs";
import { scopeQuery, seriesQuery } from "./graphql";
import { requestPath, safePath } from "./paths";
import { exceptionsBody, pathsBody, seriesBody, statusesBody } from "./telemetry";
import type { GraphQLFeatures, ReadWindow } from "./types";

// `npm run check:cloudflare` and `record:cloudflare` send copies of the Worker's queries
// (scripts/check-cloudflare.mjs), so a check passes only for what the Guide really asks.

/** Every combination of the optional fields, from all on to the documented set. */
const combinations: GraphQLFeatures[] = Array.from({ length: 32 }, (_, bits) => ({
  datetimeMinute: Boolean(bits & 1),
  scriptVersion: Boolean(bits & 2),
  coloCode: Boolean(bits & 4),
  wallTime: Boolean(bits & 8),
  sampleInterval: Boolean(bits & 16),
}));

const windows: ReadWindow[] = [
  { worker: "acme-checkout", from: "2026-12-06T14:00:00.000Z", to: "2026-12-06T14:30:00.000Z" },
  { worker: "acme-payments", from: "2026-12-06T13:59:30.000Z", to: "2026-12-06T16:00:00.000Z" },
];

describe("the scripts' copies of the query builders", () => {
  it("uses the same feature sets", () => {
    expect(script.FULL_FEATURES).toEqual(combinations[31]);
    expect(script.REDUCED_FEATURES).toEqual(combinations[0]);
  });

  it.each(combinations)("sends the same GraphQL text for %o", (features) => {
    expect(script.seriesQuery(features)).toBe(seriesQuery(features));
    expect(script.scopeQuery(features)).toBe(scopeQuery(features));
  });

  it.each(windows)("sends the same Workers Logs bodies for $worker from $from", (window) => {
    for (const [copy, original] of [
      [script.seriesBody, seriesBody],
      [script.pathsBody, pathsBody],
      [script.statusesBody, statusesBody],
      [script.exceptionsBody, exceptionsBody],
    ] as const) {
      expect(JSON.stringify(copy(window))).toBe(JSON.stringify(original(window)));
    }
  });

  it("redacts request paths the same way", () => {
    for (const path of [
      "/checkout", "/api/v2/Cart_items?x=1#y", "/reset/3fa9c1e2b7d84a6f9e0c5b1a2d3e4f5a", "/u/a%40b.com/orders",
      "/bad/%E0%A4%A", "/caf%C3%A9", "//evil.example", "https://evil.example/a", "/a.b/12/x-y_", "", 42, undefined,
      `/${"long-".repeat(30)}`,
    ]) {
      expect(script.safePath(path)).toBe(safePath(path));
    }
  });

  it("derives request paths from URLs the same way", () => {
    for (const url of [
      "https://acme-checkout.internal/checkout", "https://acme-checkout.internal/checkout?id=9#x",
      "https://a/users/ann%40example.test/orders/123", "https://user:pass@a.example/reset/3fa9c1e2b7d84a6f9e0c5b1a2d3e4f5a",
      "https://a.example//evil.example/login", "https://a.example", "http://a.example/api/v2/Cart_items",
      "ftp://files.example/report", "not a url", "/checkout?x=1", "//evil.example", "", 42, undefined,
    ]) {
      expect(script.requestPath(url)).toBe(requestPath(url));
    }
    // Only the path is kept: no host, credentials, query string or fragment.
    expect(requestPath("https://acme-checkout.internal/checkout?id=9#x")).toBe("/checkout");
    expect(requestPath("https://a/users/ann%40example.test/orders/123")).toBe("/users/[redacted]/orders/[redacted]");
    expect(requestPath("https://a.example//evil.example/login")).toBeUndefined();
    expect(requestPath("ftp://files.example/report")).toBeUndefined();
  });
});
