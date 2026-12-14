import { describe, expect, it } from "vitest";
import { logTime } from "./log-time.mjs";

describe("logTime", () => {
  it("parses space-separated UTC datetime string", () => {
    expect(logTime("2026-12-13 19:06:07")).toBe(Date.UTC(2026, 11, 13, 19, 6, 7));
  });

  it("reads a zoneless time with a short or long fraction as UTC, truncated to milliseconds", () => {
    expect(logTime("2026-12-13 19:06:07.5")).toBe(Date.UTC(2026, 11, 13, 19, 6, 7, 500));
    expect(logTime("2026-12-13 19:06:07.123456")).toBe(Date.UTC(2026, 11, 13, 19, 6, 7, 123));
  });

  it("parses ISO datetime without timezone as UTC", () => {
    expect(logTime("2026-12-13T19:06:07")).toBe(Date.UTC(2026, 11, 13, 19, 6, 7));
  });

  it("parses ISO datetime with Z suffix", () => {
    expect(logTime("2026-12-13T19:06:07.000Z")).toBe(Date.UTC(2026, 11, 13, 19, 6, 7));
  });

  it("parses ISO datetime with negative offset", () => {
    expect(logTime("2026-12-13T13:06:07-06:00")).toBe(Date.UTC(2026, 11, 13, 19, 6, 7));
  });

  it("passes through numeric timestamps", () => {
    expect(logTime(1765652767000)).toBe(1765652767000);
  });

  it("returns NaN for empty string", () => {
    expect(Number.isNaN(logTime(""))).toBe(true);
  });

  it("returns NaN for non-date strings", () => {
    expect(Number.isNaN(logTime("soon"))).toBe(true);
  });

  it("returns NaN for null", () => {
    expect(Number.isNaN(logTime(null))).toBe(true);
  });

  it("returns NaN for objects", () => {
    expect(Number.isNaN(logTime({}))).toBe(true);
  });
});
