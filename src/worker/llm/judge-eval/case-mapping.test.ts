import { describe, expect, it } from "vitest";
import type { SuspectedChange } from "../../../shared/incident";
import { mapGateCall, mapHandCase, selectSample, type GateCall } from "./case-mapping";

const suspect: SuspectedChange = {
  source: "github", kind: "pr", where: "acme/checkout", ref: "PR #48", title: "Adjust timeouts",
  url: "https://github.com/acme/checkout/pull/48", at: "2026-12-05T10:00:00.000Z",
  status: "suspected", score: 0.5, reason: "",
};

describe("judge case mapping", () => {
  it("proposes severities from the result and both text fields, including negated mentions", () => {
    const rows = mapGateCall({
      fn: "severitiesStated", test: "severities",
      args: ["It's not sev 1.", "Should I set severity three?"], result: { kind: "level", level: "SEV2" },
    });
    expect(rows.map(({ change, expected }) => [change, expected])).toEqual([
      ["Set the severity to SEV1", false], ["Set the severity to SEV2", true], ["Set the severity to SEV3", false],
    ]);
    expect(rows[0]?.context).toEqual(["Severity now: not set"]);
    expect(mapGateCall({ fn: "severitiesStated", test: "fallback", args: ["Checking logs", ""], result: { kind: "none" } }))
      .toMatchObject([{ input: { severity: "SEV2" }, expected: false }]);
  });

  it("maps an unclear result to no cases", () => {
    expect(mapGateCall({ fn: "severitiesStated", test: "unclear", args: ["yes", "SEV2, though it could become SEV1."], result: { kind: "unclear", levels: ["SEV1", "SEV2"] } })).toEqual([]);
  });

  it("keeps the writer for roles and assigns the same ID across source tests", () => {
    const call: GateCall = { fn: "roleStated", test: "role", args: ["commander", "Sam", "me", "Who's IC?", "Sam"], result: true };
    const [row] = mapGateCall(call);
    expect(row).toMatchObject({
      change: "Give the incident commander role to Sam", author: "Sam", context: ["Roles now: none"], expected: true,
    });
    expect(mapGateCall({ ...call, test: "another test" })[0]?.id).toBe(row?.id);
    expect(mapGateCall({ ...call, args: ["commander", "Sam", "me", "Who's IC?", "Priya"] })[0]?.id).not.toBe(row?.id);
  });

  it("proposes both suspect decisions and distinguishes PRs with the same number", () => {
    const other = { ...suspect, where: "acme/platform", url: "https://github.com/acme/platform/pull/48" };
    const call: GateCall = {
      fn: "suspectDecisionStated", test: "cause",
      args: ["acme/checkout PR 48 is the cause", "", suspect, [suspect, other]], result: "confirmed",
    };
    expect(mapGateCall(call)).toMatchObject([
      { change: "Confirm PR #48 in acme/checkout as a cause", expected: true },
      { change: "Rule out PR #48 in acme/checkout", expected: false },
    ]);
    const negatives = mapGateCall({ ...call, args: [call.args[0], "", other, [suspect, other]], result: null });
    expect(negatives).toMatchObject([
      { change: "Confirm PR #48 in acme/platform as a cause", expected: false },
      { change: "Rule out PR #48 in acme/platform", expected: false },
    ]);
    expect(negatives[0]?.context).toEqual([
      'Change worth a look: PR #48 in acme/checkout (pr), "Adjust timeouts", status suspected',
      'Change worth a look: PR #48 in acme/platform (pr), "Adjust timeouts", status suspected',
    ]);
  });

  it("maps both statuses and the generic action item, and skips unjudged gates", () => {
    expect(mapGateCall({ fn: "statusesStated", test: "status", args: ["The fix is live", ""], result: ["monitoring"] }))
      .toMatchObject([
        { input: { status: "identified", at: null }, context: ["Status now: investigating"], expected: false },
        { input: { status: "monitoring", at: null }, expected: true },
      ]);
    expect(mapGateCall({ fn: "actionItemStated", test: "action", args: ["Track test coverage", ""], result: true }))
      .toMatchObject([{ change: "Add the follow-up work this message names as an action item", expected: true }]);
    expect(mapGateCall({ fn: "impactStated", test: "impact", args: ["Checkout is down", ""], result: true })).toEqual([]);
  });

  it("samples deterministically with hand cases and each stratum's minimum", () => {
    const hand = mapHandCase({
      tool: "resolve_incident", input: { at: null }, message: "resolve it", previousReply: "",
      context: ["Status now: monitoring"], expected: true,
    });
    const cases = [hand, ...Array.from({ length: 20 }, (_, i) => mapGateCall({
      fn: "actionItemStated", test: "action", args: [`message ${i}`, ""], result: i < 17,
    })[0]!)];
    const sample = (rows: typeof cases) => selectSample(rows, 9, 2).filter((row) => row.sample);
    const chosen = sample(cases);
    expect(chosen).toHaveLength(9);
    expect(chosen.map(({ id }) => id).sort()).toEqual(sample([...cases].reverse()).map(({ id }) => id).sort());
    expect(chosen.some(({ id }) => id === hand.id)).toBe(true);
    expect(chosen.filter(({ expected }) => !expected).length).toBeGreaterThanOrEqual(2);
    expect(chosen.filter(({ tool, expected }) => tool === "add_action_item" && expected).length).toBeGreaterThanOrEqual(2);
  });
});
