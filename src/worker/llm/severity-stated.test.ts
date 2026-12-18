// Severity phrasings added by #13. They live here, not in stated.test.ts, because `npm run
// judge:cases` builds the judge eval from that file's calls, and these phrasings never reach the judge.
import { describe, expect, it } from "vitest";
import type { Severity } from "../../shared/incident";
import { severitiesStated, statedButUnrecorded, type SeverityStated } from "./stated";

const level = (severity: Severity): SeverityStated => ({ kind: "level", level: severity });
const unclear = (...levels: Severity[]): SeverityStated => ({ kind: "unclear", levels });
const NONE: SeverityStated = { kind: "none" };

describe("severitiesStated: a change of level records the level it changes to (#13)", () => {
  it.each<[string, string, SeverityStated]>([
    ["downgrade from SEV1 to SEV2", "", level("SEV2")],
    ["bump it to SEV1, it was SEV2", "", level("SEV1")],
    ["sev1 -> sev2", "", level("SEV2")],
    ["SEV1 → SEV2", "", level("SEV2")],
    ["SEV3 => SEV2", "", level("SEV2")],
    ["sev1 -&gt; sev2", "", level("SEV2")], // as Slack sends a typed "->"
    ["SEV3 =&gt; SEV2", "", level("SEV2")],
    ["Downgrade SEV1 to SEV2", "", level("SEV2")],
    ["Lower it to SEV3 from SEV2", "", level("SEV3")],
    ["It was SEV2, now it's SEV1", "", level("SEV1")],
    ["Make it SEV2 instead of SEV1", "", level("SEV2")],
    ["P2 rather than P1", "", level("SEV2")],
    ["It was SEV2 all along", "", level("SEV2")], // Review Focus 2
    ["yes", "Should I move it from SEV2 to SEV1?", level("SEV1")], // Review Focus 1
    ["yes", "This was SEV2; I'd now suggest SEV1. Should I set it?", level("SEV1")],
  ])("%j after %j", (message, reply, want) => expect(severitiesStated(message, reply)).toEqual(want));
});

describe("severitiesStated: two levels, or one off the scale, are unclear (#13)", () => {
  it.each<[string, string, SeverityStated]>([
    ["yes", "SEV2, though it could become SEV1. Who is running the incident?", unclear("SEV1", "SEV2")],
    ["SEV1 or SEV2, not sure", "", unclear("SEV1", "SEV2")],
    ["SEV1-SEV2", "", unclear("SEV1", "SEV2")],
    ["from SEV1 to SEV2, or maybe SEV3", "", unclear("SEV2", "SEV3")],
    ["SEV0", "", unclear()],
    ["SEV4", "", unclear()],
    ["P0", "", unclear()],
    ["It's a sev zero", "", unclear()],
    ["severity 4", "", unclear()],
    ["Downgrade from P0 to P1", "", unclear("SEV1")],
    ["yes, SEV0", "Should I set SEV1?", unclear()],
    ["yes", "Is this a P0?", unclear()],
    ["ok", "Severity here runs from SEV1 to SEV3. What is affected?", unclear("SEV1", "SEV3")], // a range the Guide states
    ["yes", "I'd move it from SEV2 to SEV1. Should I?", unclear("SEV1", "SEV2")], // a change the Guide states, not asks
  ])("%j after %j", (message, reply, want) => expect(severitiesStated(message, reply)).toEqual(want));

  it.each([
    "SEV12 is not a thing, p2p is fine",
    "P95 latency doubled",
    "P10 tickets are piling up",
    "It's not a SEV0",
    "Is this a SEV0?",
    "let's treat it as priority one", // DESIGN.md's example of a phrase the rules refuse (#57)
  ])("finds no level in %j", (message) => expect(severitiesStated(message, "")).toEqual(NONE)); // Review Focus 3
});

describe("statedButUnrecorded with a change of level (#13)", () => {
  it("names the level a change records, and nothing for an unclear one", () => {
    expect(statedButUnrecorded({ severity: "SEV1", roles: {} }, "downgrade from SEV1 to SEV2", "", "Priya")).toEqual(["severity SEV2"]);
    expect(statedButUnrecorded({ severity: null, roles: {} }, "yes", "SEV2, though it could become SEV1.", "Priya")).toEqual([]);
    expect(statedButUnrecorded({ severity: null, roles: {} }, "SEV0", "", "Priya")).toEqual([]);
  });
});
