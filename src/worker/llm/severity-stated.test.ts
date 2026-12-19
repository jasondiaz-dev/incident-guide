// Severity phrasings added by #13. They live here, not in stated.test.ts, because `npm run
// judge:cases` builds the judge eval from that file's calls, and adding these mustn't change its
// cases. An unclear result, and beside a level the rules find another level the message names, are
// refused without the judge; a none result, and a level the message never names, still reach it.
import { describe, expect, it } from "vitest";
import type { Severity } from "../../shared/incident";
import { severitiesNamed, severitiesStated, statedButUnrecorded, type SeverityStated } from "./stated";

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
    ["from SEV1 to SEV2, or maybe SEV3", "", unclear("SEV1", "SEV2", "SEV3")], // a hedge: nothing is old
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

  // A Guide reply that names the current level in another clause and proposes another leaves two
  // levels, so a "yes" to it records nothing and the Guide asks which. "From SEV1 to SEV2" and
  // "instead of SEV1" mark the old level; these don't.
  it.each([
    "The severity is currently SEV1. Since only search is affected now, should I lower it to SEV2?",
    "It's SEV1 right now. Want me to downgrade it to SEV2?",
    "Severity is SEV1; should I lower it to SEV2?",
    "We're at SEV1. Should I drop it to SEV2 now that checkout is back?",
    "Should I lower it to SEV2? It is SEV1 at the moment.",
    "It was set to SEV1 earlier. Should I lower it to SEV2?",
  ])("a yes to %j is unclear", (reply) => expect(severitiesStated("yes", reply)).toEqual(unclear("SEV1", "SEV2")));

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

describe("severitiesStated: a hedge, a range or a bare 'X to Y' is not a change (#13)", () => {
  it.each<[string, string, SeverityStated]>([
    ["yes, fully down", "Severity can go from SEV1 to SEV3 depending on impact, so is checkout fully down?", unclear("SEV1", "SEV3")],
    ["somewhere from SEV1 to SEV2, not sure", "", unclear("SEV1", "SEV2")],
    ["I'd say SEV2 to SEV3", "", unclear("SEV2", "SEV3")],
    ["SEV2 to SEV1 if it gets worse", "", unclear("SEV1", "SEV2")],
    ["yes", "Could this go from SEV2 to SEV1 if more customers are hit?", unclear("SEV1", "SEV2")],
    ["yes", "Should this be anywhere from SEV1 to SEV3?", unclear("SEV1", "SEV3")],
    ["sev2 to sev1 if it gets worse", "", unclear("SEV1", "SEV2")],
    ["Let's start from sev2 and move to sev1 if needed", "", unclear("SEV1", "SEV2")],
    ["If it gets worse we'll go from sev2 to sev1", "", unclear("SEV1", "SEV2")],
    ["We may need to go from sev2 to sev1 soon", "", unclear("SEV1", "SEV2")],
    ["sev2 -> sev1 if payments fail too", "", unclear("SEV1", "SEV2")],
    ["Could be anywhere from sev1 to sev2", "", unclear("SEV1", "SEV2")],
    ["Somewhere in the sev2 to sev3 range", "", unclear("SEV2", "SEV3")],
    ["anywhere from SEV2 to SEV3 depending on how many customers", "", unclear("SEV2", "SEV3")],
    ["Our runbooks cover sev1 to sev3", "", unclear("SEV1", "SEV3")],
    ["yes", "Would you like me to set a severity (SEV1 to SEV3)?", unclear("SEV1", "SEV3")],
    ["sure", "Which level from SEV1 to SEV3 fits best?", unclear("SEV1", "SEV3")],
    ["yes", "Should I set a severity from SEV1 to SEV3 now?", unclear("SEV1", "SEV3")],
    ["yes", "Is this SEV1 to SEV2 territory?", unclear("SEV1", "SEV2")],
  ])("%j after %j", (message, reply, want) => expect(severitiesStated(message, reply)).toEqual(want));
});

describe("severitiesStated: 'was' sets a level aside only beside a new one (#13)", () => {
  it.each<[string, SeverityStated]>([
    ["It was SEV2 all along, SEV1 was an overreaction", unclear("SEV1", "SEV2")],
    ["Sorry, it was sev2, I typed sev1 by mistake", unclear("SEV1", "SEV2")],
    ["What I meant was sev2, I wrote sev1", unclear("SEV1", "SEV2")],
    ["Decided it was a sev2, sev1 felt like overkill", unclear("SEV1", "SEV2")],
    ["Turns out it was sev2; we over-called sev1", unclear("SEV1", "SEV2")],
    ["It was sev2 the whole time, sev1 was a mistake", unclear("SEV1", "SEV2")],
    ["We agreed it was sev2 and that sev1 is too much", unclear("SEV1", "SEV2")],
    ["Priya said it was SEV2, Sam thought SEV1", unclear("SEV1", "SEV2")],
    ["It was SEV2 but now it's worse", level("SEV2")],
  ])("%j", (message, want) => expect(severitiesStated(message, "")).toEqual(want));
});

describe("severitiesStated: a negated or held-off change records nothing (#13)", () => {
  it.each([
    "Don't downgrade from SEV1 to SEV2",
    "Let's not downgrade from SEV1 to SEV2 yet",
    "We're not going from sev1 to sev2",
    "I wouldn't go from sev1 to sev2",
    "Don't change it from sev1 to sev2 yet",
    "Hold off on sev1 -> sev2",
    "Too early for sev1 -> sev2",
    "Hold off on SEV1",
  ])("finds no level in %j", (message) => expect(severitiesStated(message, "")).toEqual(NONE));
});

describe("severitiesStated: only an old level is no level (#13)", () => {
  it.each<[string, string]>([
    ["downgrade from SEV1", ""],
    ["upgrade from SEV3", ""],
    ["lower it from sev1", ""],
    ["instead of SEV1", ""],
    ["yes", "Should I downgrade from SEV1?"],
    ["yes", "The impact has grown. Should I move it up from SEV2?"],
    ["ok", "The previous incident on checkout was SEV1. Who is running this one?"],
  ])("finds no level in %j after %j", (message, reply) => expect(severitiesStated(message, reply)).toEqual(NONE));
});

describe("severitiesStated: a bare-number shorthand is unclear (#13)", () => {
  it.each<[string, SeverityStated]>([
    ["sev1 -> 2", unclear("SEV1")],
    ["sev1 -&gt; 2", unclear("SEV1")],
    ["sev 1 → 2", unclear("SEV1")],
    ["sev2→1", unclear("SEV2")],
    ["sev2->1", unclear("SEV2")],
    ["from sev2 to 3", unclear("SEV2")],
    ["downgrade from sev 1 to 2", unclear("SEV1")],
    ["downgrade from SEV1 to 2", unclear("SEV1")],
    ["sev 1 to 2", unclear("SEV1")],
    ["bump sev 2 to 1", unclear("SEV2")],
    ["bump from sev 2 to 1", unclear("SEV2")],
    ["P1 -> 2", unclear("SEV1")],
    ["sev one to two", unclear("SEV1")],
    ["sev 1 or 2", unclear("SEV1")],
    ["sev1/2", unclear("SEV1")],
    ["probably a sev1/2", unclear("SEV1")],
    ["this is a sev 2-3", unclear("SEV2")],
    // A count after a spaced dash or slash doesn't undo these: the arrow, "to" and "or" forms, an
    // unspaced dash, and a number followed by nothing, "now" or a hedge stay bare numbers.
    ["sev1 -> 2 now", unclear("SEV1")],
    ["sev2-3", unclear("SEV2")],
    ["sev 2 - 3", unclear("SEV2")],
    ["sev 1—2", unclear("SEV1")],
    ["sev1 -- 2", unclear("SEV1")],
    ["sev 2 / 3", unclear("SEV2")],
    ["SEV1 to 2 regions", unclear("SEV1")],
    ["sev 1 - 2 now", unclear("SEV1")],
    ["sev 2 - 3 probably", unclear("SEV2")],
    ["sev 2 - 3 unless payments fail", unclear("SEV2")],
    ["sev 2 - 3 depending on impact", unclear("SEV2")],
    ["sev 2 - 3 for now", unclear("SEV2")],
    // A verb or filler word after the number is not a count that starts a description (NB1).
    ["sev 2 - 3 seems right", unclear("SEV2")],
    ["sev 1 - 2 sounds right to me", unclear("SEV1")],
    ["sev 2 / 3 seems fair", unclear("SEV2")],
    ["sev 2 - 3 depends", unclear("SEV2")],
    ["sev 1 - 2 makes sense", unclear("SEV1")],
    ["sev 1 - 2 tops", unclear("SEV1")],
    ["sev 2 - 1 for now", unclear("SEV2")],
    ["sev 3 - 1 is fine", unclear("SEV3")],
    ["sev 2 - 1 imo", unclear("SEV2")],
    ["sev 2 - 3 covers it", unclear("SEV2")],
    ["sev 1 - 2 gets my vote", unclear("SEV1")],
    ["sev 2 - 1 please", unclear("SEV2")],
    ["sev 2 - 3 thanks", unclear("SEV2")],
  ])("%j", (message, want) => expect(severitiesStated(message, "")).toEqual(want));

  it.each(["sev-2", "it's a sev 2"])("reads %j as one level", (message) =>
    expect(severitiesStated(message, "")).toEqual(level("SEV2")),
  );
});

describe("severitiesStated: a count after a level describes it, and isn't a bare number (#13)", () => {
  it.each<[string, string, SeverityStated]>([
    ["SEV1 - 1,200 customers can't check out", "", level("SEV1")],
    ["SEV2 - 3 regions down", "", level("SEV2")],
    ["SEV 2 - 2 of 4 payment providers failing", "", level("SEV2")],
    ["Sev 2 – 1 customer escalated", "", level("SEV2")],
    ["SEV1 / 3 regions", "", level("SEV1")],
    ["SEV2 / 2% errors", "", level("SEV2")],
    ["P1 - 3 regions down", "", level("SEV1")],
    ["SEV1 — 2 of our 3 regions are down", "", level("SEV1")],
    ["yes", "I'd suggest SEV1 - 3 of your regions are failing. Confirm?", level("SEV1")],
    ["yes", "I'd suggest SEV1 — 3 of your regions are failing. Confirm?", level("SEV1")],
    ["yes", "I'd say SEV2 - 3 seems more likely. Should I set it?", unclear("SEV2")],
    // Still unclear: the decimal point ends the sentence before the "%", and a fraction reads as a bare number.
    ["SEV2 - 2.5% error rate", "", unclear("SEV2")],
    ["SEV2 - 2/3 of requests", "", unclear("SEV2")],
  ])("%j after %j", (message, reply, want) => expect(severitiesStated(message, reply)).toEqual(want));
});

describe("severitiesStated: only a plain agreement that names no level takes the Guide's (#13)", () => {
  const SUGGESTS_SEV2 = "I'd suggest SEV2 since checkout is down for many customers. Should I set it?";
  const MOVE_TO_SEV1 = "Should I move it from SEV2 to SEV1?";
  it.each<[string, string, SeverityStated]>([
    // R7 wrote none here, from when a bare "wait" deferred SEV1. Under R8 it doesn't, so the
    // message's own level stands. What matters is that the Guide's SEV2 isn't taken.
    ["ok wait it's SEV1, not SEV2", SUGGESTS_SEV2, level("SEV1")],
    ["sure, hold off on sev1", "I'd suggest SEV1 since payments are failing for everyone. Should I set it?", NONE],
    ["ok don't downgrade from SEV1 to SEV2", SUGGESTS_SEV2, NONE],
    ["yes if payments fail", MOVE_TO_SEV1, NONE],
    ["yes, but not yet", MOVE_TO_SEV1, NONE],
    ["ok wait", MOVE_TO_SEV1, NONE],
    ["yes", SUGGESTS_SEV2, level("SEV2")],
    ["yes, fully down", SUGGESTS_SEV2, level("SEV2")],
  ])("%j after %j", (message, reply, want) => expect(severitiesStated(message, reply)).toEqual(want));
});

describe("severitiesStated: a bare 'wait' holds nothing off (#13)", () => {
  it.each([
    "SEV1 wait SEV2",
    "SEV1, wait SEV2",
    "SEV2 — wait — SEV1",
    "Wait this is SEV2, could become SEV1",
    "wait sev2, sev1 is too much",
  ])("%j is unclear", (message) => expect(severitiesStated(message, "")).toEqual(unclear("SEV1", "SEV2")));
});

describe("severitiesStated: 'was' needs a level clearly given as the new one (#13)", () => {
  it.each([
    "It was SEV2 and right now SEV1 is overkill",
    "It was sev2 all along; even now sev1 feels like overkill",
    "Sam wants to make it SEV1 but it was SEV2 all along",
    "Leadership will suggest SEV1. It was SEV2 though",
    "It was a SEV2. Nothing compared to the SEV1 last week",
    "It was SEV2, similar to the SEV1 in March",
    "It was SEV2; nobody needs to escalate to SEV1",
    "It was SEV2. Leadership wants to make it SEV1",
  ])("%j is unclear", (message) => expect(severitiesStated(message, "")).toEqual(unclear("SEV1", "SEV2")));

  it.each<[string, string, SeverityStated]>([
    ["Make it SEV2 instead of SEV1 if that's ok", "", level("SEV2")], // a hedge doesn't cancel "instead of"
    ["ok", "When checkout went down last month, it was SEV1. Who is running this one?", NONE],
    ["ok", "If this matches last week's outage, that was SEV1. Who is running this one?", NONE],
  ])("%j after %j", (message, reply, want) => expect(severitiesStated(message, reply)).toEqual(want));
});

describe("severitiesStated: a change negated or held off earlier in its clause records nothing (#13)", () => {
  it.each<[string, string]>([
    ["No need to downgrade from SEV1 to SEV2", ""],
    ["I don't think we should go from sev1 to sev2", ""],
    ["Nobody wants to downgrade from SEV1 to SEV2", ""],
    ["No reason to go from sev1 to sev2 yet", ""],
    ["Let's hold off a bit before we downgrade from sev1 to sev2", ""],
    ["yes", "Should I hold off on moving from SEV2 to SEV1?"],
    ["yes", "Do you want to hold off on bumping from SEV2 to SEV1?"],
  ])("finds no level in %j after %j", (message, reply) => expect(severitiesStated(message, reply)).toEqual(NONE));
});

describe("severitiesStated: a change verb counts only in its level's clause (#13)", () => {
  it.each<[string, string, SeverityStated]>([
    ["yes", "Should I go ahead and set a severity from SEV1 to SEV3?", unclear("SEV1", "SEV3")],
    ["sev1 — 2", "", unclear("SEV1")],
  ])("%j after %j", (message, reply, want) => expect(severitiesStated(message, reply)).toEqual(want));
});

describe("severitiesStated: 'instead of', 'rather than' and 'was' cover a list of levels (#13)", () => {
  it.each<[string, string]>([
    ["Rather than SEV1 or SEV2, let's hold off", ""],
    ["Instead of SEV1 or SEV2, let's not set a severity yet", ""],
    ["Rather than a SEV1 or a SEV2, this is a drill", ""],
    ["instead of sev1/sev2 let's hold until we know", ""],
    ["Instead of SEV1 and SEV2, we skip severity for drills", ""],
    ["Instead of SEV1 or SEV2, wait for the payments team", ""],
    ["Instead of SEV1 or SEV2, if it's a drill we skip severity", ""],
    ["Rather than SEV1 or SEV2, maybe just log it", ""],
    ["Instead of SEV1 or SEV2 if this is a drill we skip it", ""],
    ["yes", "Rather than SEV1 or SEV2, should I wait for the payments numbers?"],
    ["sure", "Instead of SEV1 or SEV2, should I leave severity unset for now?"],
    ["yes", "The last two outages were SEV1 and SEV2. Are you IC?"],
    ["yes", "Past incidents here were SEV1 or SEV2. Are you IC?"],
    ["ok", "INC-4 and INC-9 were SEV2 and SEV3. Who is IC?"],
  ])("finds no level in %j after %j", (message, reply) => expect(severitiesStated(message, reply)).toEqual(NONE));
});

describe("severitiesStated: a cancelled change still sets a 'was' level aside (#13)", () => {
  it.each([
    "It was SEV2 this morning. Payments aren't going through at all now so bump it from sev2 to sev1.",
    "It was SEV2 earlier. Customers can't check out on web or mobile so sev2 -> sev1",
    "Was sev3. Nobody in the EU can log in now so bump sev3 -> sev2",
    "It was SEV2. Don't bump it from sev2 to sev1.",
    "It was SEV2 this morning. Checkout isn't loading for anyone so let's go from sev2 to sev1",
    "It was SEV2 this morning. Payments aren't going through and we need to bump it from sev2 to sev1.",
  ])("finds no level in %j", (message) => expect(severitiesStated(message, "")).toEqual(NONE));
});

describe("severitiesStated: a 'to' marks a change only with 'from' right before the old level or a change verb (#13)", () => {
  it.each<[string, SeverityStated]>([
    ["From what I can see, it's SEV2 to SEV3", unclear("SEV2", "SEV3")],
    ["Based on feedback from support, sev2 to sev3", unclear("SEV2", "SEV3")],
    ["Judging from the dashboards, SEV2 to SEV3", unclear("SEV2", "SEV3")],
    ["From the graphs, I'd say SEV2 to SEV3", unclear("SEV2", "SEV3")],
    ["from SEV1 to SEV2", level("SEV2")],
    ["Lower it to SEV3 from SEV2", level("SEV3")],
    ["downgrade from SEV1 to SEV2", level("SEV2")],
  ])("%j", (message, want) => expect(severitiesStated(message, "")).toEqual(want));
});

describe("severitiesStated: a negated change from a level off the scale records nothing (#13)", () => {
  it.each(["Don't downgrade from P0 to P1", "Let's not drop from sev0 to sev1 yet", "We're not going from P0 to P1"])(
    "finds no level in %j",
    (message) => expect(severitiesStated(message, "")).toEqual(NONE),
  );

  it("finds no level in a negated change from SEV4 against a SEV1 record", () => {
    expect(severitiesStated("Don't drop it from SEV4 to SEV3", "")).toEqual(NONE);
    expect(statedButUnrecorded({ severity: "SEV1", roles: {} }, "Don't drop it from SEV4 to SEV3", "", "Priya")).toEqual([]);
  });
});

describe("severitiesStated: a comma alone after 'instead of' or 'rather than' starts the level meant instead (#13)", () => {
  it.each<[string, string, SeverityStated]>([
    ["It was SEV2 earlier. Rather than SEV2, SEV1 now that payments are down.", "", unclear("SEV1", "SEV2")],
    ["It was SEV1 this morning. Instead of SEV1, SEV2 now.", "", unclear("SEV1", "SEV2")],
    ["Was sev3 earlier. Rather than sev2, sev1.", "", unclear("SEV1", "SEV3")],
    ["Instead of SEV2 or SEV3, SEV1. It was SEV2 when we opened it.", "", unclear("SEV1", "SEV2")],
    ["Instead of SEV3, SEV2. SEV1 would need data loss.", "", unclear("SEV1", "SEV2")],
    ["Rather than SEV1, SEV2", "", level("SEV2")],
    // A comma still joins inside a list that closes later with "or", "and" or "nor", and after "was".
    ["Rather than SEV1, SEV2 or SEV3", "", NONE],
    ["Rather than SEV1, SEV2, or SEV3, let's hold off", "", NONE],
    ["yes", "Past incidents were SEV1, SEV2. Are you IC?", NONE],
  ])("%j after %j", (message, reply, want) => expect(severitiesStated(message, reply)).toEqual(want));

  it("hints nothing for the level a person just replaced", () => {
    const message = "It was SEV1 this morning. Instead of SEV1, SEV2 now.";
    expect(statedButUnrecorded({ severity: "SEV2", roles: {} }, message, "", "Priya")).toEqual([]);
  });
});

describe("severitiesStated: after 'X rather than Y', a comma leaves the next level open (#13)", () => {
  it.each<[string, string, SeverityStated]>([
    ["SEV2 rather than SEV1, or SEV3", "", unclear("SEV2", "SEV3")],
    ["Make it SEV2 instead of SEV1, or SEV3 if it's just internal", "", unclear("SEV2", "SEV3")],
    ["yes", "SEV2 rather than SEV3, SEV1 if payments also fail", unclear("SEV1", "SEV2")],
    ["yes", "I'd suggest SEV2 instead of SEV1, SEV3 could fit too.", unclear("SEV2", "SEV3")],
    // With no comma the list still goes with the old level.
    ["SEV2 rather than SEV1 or SEV3", "", level("SEV2")],
    ["Make it SEV2 instead of SEV1", "", level("SEV2")],
    ["P2 rather than P1", "", level("SEV2")],
    ["Instead of SEV2 or SEV3 I'd go SEV1", "", level("SEV1")],
    // A comma, a dash or an opening bracket right before the marker doesn't end the level's stretch.
    ["SEV2, rather than SEV1, or SEV3", "", unclear("SEV2", "SEV3")],
    ["Make it SEV2, instead of SEV1, or SEV3 if it's just internal", "", unclear("SEV2", "SEV3")],
    ["SEV2 (rather than SEV1), or SEV3", "", unclear("SEV2", "SEV3")],
    ["SEV2 — rather than SEV1, or SEV3", "", unclear("SEV2", "SEV3")],
    ["yes", "I'd suggest SEV2, rather than SEV1, or SEV3 if only the EU is affected.", unclear("SEV2", "SEV3")],
    // A period still ends it: the second sentence is the leading form.
    ["SEV3. Rather than SEV1, SEV2", "", unclear("SEV2", "SEV3")],
  ])("%j after %j", (message, reply, want) => expect(severitiesStated(message, reply)).toEqual(want));

  // A "was" level before the marker is past, so the marker's list runs on as in the leading form.
  it.each<[string, string]>([
    ["yes", "Similar checkout outages were SEV2, rather than SEV1, or SEV3 when only internal tools were hit. Are customers affected?"],
    ["yes", "Previous incidents were SEV2, SEV3, rather than SEV1, or P1."],
    ["It was SEV2, rather than SEV1, or SEV3. Don't bump it from SEV2 to SEV1.", ""],
  ])("finds no level in %j after %j", (message, reply) => expect(severitiesStated(message, reply)).toEqual(NONE));
});

describe("severitiesStated: a negated range sets a 'was' level aside like a cancelled change (#13)", () => {
  it("finds no level in a 'was' level beside a negated range", () => {
    expect(severitiesStated("It was SEV2. Not SEV1 to SEV3 though.", "")).toEqual(NONE);
  });

  it("keeps a 'was' level beside a negated 'between' range, which is not a cancelled change", () => {
    expect(severitiesStated("It was SEV2. Not between SEV1 and SEV3.", "")).toEqual(level("SEV2"));
  });
});

describe("severitiesStated: a rejected level sets a 'was' level aside when no other level is left (#13)", () => {
  it.each([
    "It was SEV2 earlier. Rather than SEV2, SEV1 or SEV3.",
    "It was SEV2. Rather than SEV2, SEV3 or SEV1.",
    "It was SEV2. Rather than SEV2 or SEV3, let's wait.",
    "It was SEV2 earlier. Instead of SEV2, SEV1, or SEV3 if internal.",
    "It was SEV1. Rather than SEV1, SEV2 and SEV3 are both possible",
    "It was SEV2 all along, rather than SEV1",
    "It was SEV3 earlier. Rather than SEV1 or SEV2, let's hold off.",
  ])("finds no level in %j", (message) => expect(severitiesStated(message, "")).toEqual(NONE));

  it("hints nothing for the 'was' level", () => {
    const message = "It was SEV2 earlier. Rather than SEV2, SEV1 or SEV3.";
    expect(statedButUnrecorded({ severity: null, roles: {} }, message, "", "Priya")).toEqual([]);
  });

  // With another level left, the "was" level stays and the two are unclear.
  it.each<[string, SeverityStated]>([
    ["It was SEV2 earlier. SEV1 rather than SEV2.", unclear("SEV1", "SEV2")],
    ["It was SEV2. Rather than SEV1, SEV3.", unclear("SEV2", "SEV3")],
  ])("%j", (message, want) => expect(severitiesStated(message, "")).toEqual(want));
});

describe("severitiesNamed: every level the rules read, kept or set aside (#13)", () => {
  it.each<[string, string, Severity[]]>([
    ["downgrade from SEV1 to SEV2", "", ["SEV1", "SEV2"]],
    ["bump it to SEV1, it was SEV2", "", ["SEV1", "SEV2"]],
    ["P2 rather than P1", "", ["SEV1", "SEV2"]],
    ["SEV3, not SEV1. Is it SEV2?", "", ["SEV1", "SEV2", "SEV3"]], // negated and asked levels too
    ["SEV0, or SEV2 at most", "", ["SEV2"]], // only levels on the scale
    ["yes", "Should I move it from SEV2 to SEV1?", ["SEV1", "SEV2"]], // the Guide's reply, which the "yes" takes
    ["yes, it's like the SEV1 last week", "I'd suggest SEV2. Should I set it?", ["SEV1"]], // a level of its own: the reply isn't read
    ["yes if payments fail", "Should I move it from SEV2 to SEV1?", []], // a conditional "yes" takes nothing from the reply
    ["Checkout is down for everyone", "", []],
  ])("%j after %j", (message, reply, want) => expect(severitiesNamed(message, reply)).toEqual(want));
});

describe("severitiesStated: a 'when' or 'once' that only times the request isn't a hedge (#13)", () => {
  it.each<[string, SeverityStated]>([
    ["Downgrade from SEV1 to SEV2 when you get a chance", level("SEV2")],
    ["sev1 -> sev2 once you can", level("SEV2")],
    ["Please move it from SEV1 to SEV2 when you can", level("SEV2")],
    ["Downgrade from SEV1 to SEV2 when you can, thanks", level("SEV2")],
    ["When you get a chance, downgrade from SEV1 to SEV2", level("SEV2")],
    // A timing phrase that doesn't end its clause is a condition.
    ["Once you can confirm payments recovered, move it from SEV1 to SEV2", unclear("SEV1", "SEV2")],
    ["When you can confirm checkout is back, downgrade from SEV1 to SEV2", unclear("SEV1", "SEV2")],
    ["When you can reproduce it, bump it from SEV2 to SEV1", unclear("SEV1", "SEV2")],
    ["Move it from SEV1 to SEV2 when you can see recovery", unclear("SEV1", "SEV2")],
    ["Once you can see errors dropping, sev1 -> sev2", unclear("SEV1", "SEV2")],
    ["Downgrade from SEV1 to SEV2 when you can confirm the fix", unclear("SEV1", "SEV2")],
    ["sev1 -> sev2 once you can verify it", unclear("SEV1", "SEV2")],
    ["When you're able to verify the fix, sev1 -> sev2", unclear("SEV1", "SEV2")],
    ["Once you're able to confirm recovery, move from SEV1 to SEV2", unclear("SEV1", "SEV2")],
    ["Downgrade from SEV1 to SEV2 when you're able to confirm", unclear("SEV1", "SEV2")],
    ["Downgrade from SEV1 to SEV2 when you're ready to call it mitigated", unclear("SEV1", "SEV2")],
    ["Once you get a chance to confirm the fix works, downgrade SEV1 to SEV2", unclear("SEV1", "SEV2")],
    ["When you have a moment to check the error rate drops, move it from SEV2 to SEV3", unclear("SEV2", "SEV3")],
    ["Once ready, sev2 -> sev1", unclear("SEV1", "SEV2")],
    ["When ready, move from SEV1 to SEV2", unclear("SEV1", "SEV2")],
    // "please" or "thanks" counts only when it ends the clause too.
    ["Move it from SEV1 to SEV2 once you can please verify recovery", unclear("SEV1", "SEV2")],
    ["Downgrade from SEV1 to SEV2 when you can please confirm the fix first", unclear("SEV1", "SEV2")],
    ["Once you can please confirm recovery, then move from SEV1 to SEV2", unclear("SEV1", "SEV2")],
    ["When you can please check errors dropped and then sev1 -> sev2", unclear("SEV1", "SEV2")],
    ["Downgrade from SEV1 to SEV2 when you can thanks for checking payments recovered", unclear("SEV1", "SEV2")],
    ["Downgrade from SEV1 to SEV2 when you can please", level("SEV2")],
    ["sev1 -> sev2 once you get a chance, thank you", level("SEV2")],
    // A conditional or future change, a guess or a range is still two levels.
    ["We'll downgrade from SEV1 to SEV2 once payments recover", unclear("SEV1", "SEV2")],
    ["If checkout recovers, move it from SEV1 to SEV2", unclear("SEV1", "SEV2")],
    ["We might move from SEV2 to SEV1", unclear("SEV1", "SEV2")],
    ["SEV1 to SEV2 if payments fail", unclear("SEV1", "SEV2")],
    ["could be anywhere between SEV1 and SEV2", unclear("SEV1", "SEV2")],
    ["Once the update is posted, move it from SEV1 to SEV2", unclear("SEV1", "SEV2")], // waits on an event
  ])("%j", (message, want) => expect(severitiesStated(message, "")).toEqual(want));
});

describe("severitiesStated: a clock time or a count of things after a level's dash describes it (#13)", () => {
  it.each<[string, SeverityStated]>([
    ["SEV1 - 3:05 onset", level("SEV1")],
    ["SEV2 - 2 pm start", level("SEV2")],
    ["SEV2 - 2pm start", level("SEV2")],
    // People aren't counted things: "sev 2 - 3 people think so" is a range and an opinion.
    ["SEV2 - 3 people paged", unclear("SEV2")],
    ["SEV1 - 1 person on call", unclear("SEV1")],
    ["sev 2 - 3 people think so", unclear("SEV2")],
    ["sev 2 - 3 people say", unclear("SEV2")],
    ["sev 1 - 2 engineers disagree", unclear("SEV1")],
    ["sev 2 - 3 folks agree", unclear("SEV2")],
    ["sev 2 - 3 responders think", unclear("SEV2")],
    ["sev 2 - 3 people probably", unclear("SEV2")],
    ["SEV2 / 2:30 start", level("SEV2")],
    // A spaced "am" may be the verb, so it isn't a clock time.
    ["sev 2 - 3 am not sure", unclear("SEV2")],
    ["sev 2 - 3 am thinking", unclear("SEV2")],
    ["sev 2 - 3 am guessing", unclear("SEV2")],
    ["SEV1 - 3:05 am onset", level("SEV1")],
    ["sev 2 - 3", unclear("SEV2")],
    ["sev 2 - 3 seems right", unclear("SEV2")],
    ["sev 2 - 1 please", unclear("SEV2")],
    ["sev 2 - 3 probably", unclear("SEV2")],
    ["sev 1 or 2", unclear("SEV1")],
    ["sev1 -> 2", unclear("SEV1")],
    ["sev1 -> 2 now", unclear("SEV1")],
    ["SEV1 to 2 regions", unclear("SEV1")],
  ])("%j", (message, want) => expect(severitiesStated(message, "")).toEqual(want));
});

describe("severitiesStated: a past or rejected level off the scale doesn't block a clear level (#13)", () => {
  it.each<[string, SeverityStated]>([
    ["Last year's outage was a P0. This one is SEV2.", level("SEV2")],
    ["Last year's outage was a SEV1. This one is SEV2.", level("SEV2")],
    ["make it SEV2 instead of SEV0", level("SEV2")],
    ["SEV0", unclear()],
    ["SEV4", unclear()],
    ["P0", unclear()],
    ["SEV1 or SEV0", unclear("SEV1")],
    ["sev1 -> sev0", unclear("SEV1")], // a change to a level off the scale
    ["It was SEV0 all along, SEV1 was an overreaction", unclear("SEV1")], // no level is marked as the new one
    // A change's old level off the scale still counts, as "Downgrade from P0 to P1" above pins.
    ["downgrade from SEV0 to SEV1", unclear("SEV1")],
    ["Don't downgrade from P0 to P1", NONE],
  ])("%j", (message, want) => expect(severitiesStated(message, "")).toEqual(want));
});
