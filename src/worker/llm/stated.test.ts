import { describe, expect, it } from "vitest";
import type { SuspectedChange } from "../../shared/incident";
import {
  actionItemStated,
  clockTimeStated,
  impactStated,
  roleStated,
  severitiesStated,
  statedButUnrecorded,
  statusesStated,
  suspectDecisionStated,
} from "./stated";

const suggestion = "I'd call this SEV1: every customer is affected. Who is running the incident?";
const askIc = "Who is running the incident?";

describe("severitiesStated", () => {
  it.each([
    ["Checkout is down, SEV2, I'm IC.", { kind: "level", level: "SEV2" }],
    ["sev 1, all hands", { kind: "level", level: "SEV1" }],
    ["severity two", { kind: "level", level: "SEV2" }],
    ["it's a sev-two", { kind: "level", level: "SEV2" }],
    ["Treat it as P1", { kind: "level", level: "SEV1" }],
    ["Sev3 for now", { kind: "level", level: "SEV3" }],
  ])("reads the severity in %j", (message, want) => {
    expect(severitiesStated(message, "")).toEqual(want);
  });

  it.each([
    "The payments page is down for everyone.",
    "SEV12 is not a thing, p2p is fine",
  ])("finds none in %j", (message) => {
    expect(severitiesStated(message, "")).toEqual({ kind: "none" });
  });

  it.each([
    ["Not a SEV1", { kind: "none" }],
    ["don't set SEV1 yet", { kind: "none" }],
    ["It isn\u2019t a sev 1, more like sev 2", { kind: "level", level: "SEV2" }],
    ["I don't think it's a SEV1", { kind: "none" }],
    ["not SEV1 but SEV2", { kind: "level", level: "SEV2" }],
    ["SEV1, not SEV2", { kind: "level", level: "SEV1" }],
    ["No, SEV2", { kind: "level", level: "SEV2" }],
    ["not a P1", { kind: "none" }],
  ])("leaves out negated severities in %j", (message, want) => {
    expect(severitiesStated(message, "")).toEqual(want);
  });

  it.each(["yes", "Yes, set it", "Sounds good", "Right.", "that's correct"])(
    "takes the Guide's suggestion when the reply %j agrees",
    (message) => {
      expect(severitiesStated(message, suggestion)).toEqual({ kind: "level", level: "SEV1" });
    },
  );

  it.each(["No, it's only some users", "Right now checkout is down too", "Logins are failing as well"])(
    "doesn't take the suggestion from %j",
    (message) => {
      expect(severitiesStated(message, suggestion)).toEqual({ kind: "none" });
    },
  );

  it.each([
    ["Is this a SEV1?", { kind: "none" }],
    ["Should we call it sev 2?", { kind: "none" }],
    ["SEV1? No, let's call it SEV2.", { kind: "level", level: "SEV2" }],
  ])("leaves out severities the message only asks about in %j", (message, want) => {
    expect(severitiesStated(message, "")).toEqual(want);
  });

  it("still takes a suggestion the Guide phrased as a question", () => {
    expect(severitiesStated("yes", "Every customer is affected. Should I set SEV1?")).toEqual({ kind: "level", level: "SEV1" });
  });

  it("prefers what the message says over the suggestion", () => {
    expect(severitiesStated("Make it SEV2 instead", suggestion)).toEqual({ kind: "level", level: "SEV2" });
  });

  it("takes only the suggestion the Guide made, not one it ruled out", () => {
    expect(severitiesStated("yes", "I'd call this SEV2, not SEV1: half of searches fail.")).toEqual({ kind: "level", level: "SEV2" });
  });
});

describe("roleStated", () => {
  it.each([
    ["commander", "Priya", "Checkout is down, SEV2, I'm IC."],
    ["commander", "Priya", "I'm running this"],
    ["commander", "Priya", "I'll run the incident"],
    ["commander", "Priya", "Priya is taking point"],
    ["comms", "Ana", "Ana is on comms, Sam is on ops"],
    ["ops", "Sam", "Ana is on comms, Sam is on ops"],
    ["comms", "Sam", "Sam is handling comms"],
    ["ops", "Sam", "Sam is hands on"],
    ["ops", "Sam", "Sam is hands-on"],
  ] as const)("allows %s for %s when the message says %j", (role, person, message) => {
    expect(roleStated(role, person, message, "", "Priya")).toBe(true);
  });

  it.each([
    ["commander", "Priya", "The payments page is down for everyone."],
    ["commander", "Priya", "Deploy rolled back"],
    ["comms", "Priya", "Checkout is down, SEV2, I'm IC."],
    ["commander", "Priya", "Who is IC?"],
    ["commander", "Priya", "Is anyone in charge?"],
    ["comms", "Priya", "Who’s on comms?"],
    ["commander", "Priya", "I'm not IC"],
    ["commander", "Priya", "I'm not running this, just reporting it"],
    ["commander", "Priya", "Nobody is IC yet"],
    ["commander", "Priya", "Sam is IC"],
    ["commander", "Sam", "I'm IC"],
    // Two people in one sentence: each role goes only to its own subject.
    ["commander", "Priya", "sev 1, Sam is IC and I'm on comms"],
    ["comms", "Sam", "sev 1, Sam is IC and I'm on comms"],
    ["commander", "Priya", "I'm on comms and Sam is IC"],
    ["comms", "Sam", "I'm on comms and Sam is IC"],
    ["commander", "Priya", "I think Sam is IC"],
    ["commander", "Priya", "sam is IC and I'm on comms"],
    // Roles joined by "and" go to the first role's subject, not to someone else.
    ["comms", "Sam", "I'm IC and on comms"],
    ["comms", "Priya", "Sam is IC and on comms"],
    ["ops", "Priya", "IC is me and Sam is on ops"],
    ["commander", "Sam", "IC is me and Sam is on ops"],
    // Words between a person and the role don't make anyone else the subject.
    ["commander", "Sam", "I'm taking over as IC"],
    ["comms", "Priya", "Sam is responsible for comms"],
    ["commander", "Priya", "sam will take point"],
    ["commander", "Priya", "priya thinks Sam is IC"],
    ["commander", "Priya", "ic is sam"],
    // A role-first assignment keeps its own person out of the next one.
    ["comms", "Sam", "IC is Sam and comms is Priya"],
    ["commander", "Priya", "IC is Sam and comms is Priya"],
    ["ops", "Sam", "IC and comms: Sam, ops is Priya"],
    // A joined role that names its own person right after it doesn't take the one before.
    ["comms", "Sam", "Sam is IC and comms is Priya"],
    ["commander", "Priya", "Sam is IC and comms is Priya"],
    ["comms", "Sam", "Sam is IC, comms is Priya"],
    ["comms", "Priya", "I'm IC and comms is still open"],
    // A word that only describes the role ("Current", "New") isn't its person.
    ["commander", "Priya", "Current IC is Sam"],
    // People after a role share it only while they don't start a clause of their own.
    ["commander", "Priya", "IC is Sam and Priya is on comms"],
    ["comms", "Sam", "IC is Sam and Priya is on comms"],
    ["commander", "Priya", "IC is Sam and I'm on comms"],
    // A surname doesn't hide the clause its person starts.
    ["commander", "Priya Shah", "IC is Sam and Priya Shah is on comms"],
    ["comms", "Sam", "IC is Sam and Priya Shah is on comms"],
    // A correction keeps its person for the second role, not the negation for the first.
    ["commander", "Priya", "I'm not IC, just on comms"],
    ["commander", "Priya", "I'm not IC but on comms"],
    ["comms", "Priya", "I'm IC but not on comms"],
    ["comms", "Priya", "Sam isn't IC, just on comms"],
    ["comms", "Sam", "Sam is IC but comms is Priya"],
    // A role and its short form side by side are one mention.
    ["commander", "Priya", "Sam is incident commander (IC) and I'm on comms"],
    ["comms", "Sam", "Sam is incident commander (IC) and I'm on comms"],
    // A handed-off role goes to whoever receives it, not the one handing it over.
    ["commander", "Priya", "I'm handing IC over to Sam"],
    ["commander", "Priya", "I've handed off IC to Sam"],
    ["comms", "Priya", "I'll pass comms to Ana"],
    ["commander", "Sam", "Sam handed IC to me"],
    ["comms", "Priya", "I'm handing IC and comms to Sam"],
    // In a takeover, the person the role passes from isn't its holder.
    ["commander", "Priya", "Sam has taken over from me as IC"],
    ["commander", "Priya", "Sam is replacing me as IC"],
    ["commander", "Priya", "Sam is covering for me as IC"],
    ["commander", "Sam", "I'm standing in for Sam as IC"],
    ["commander", "Priya Shah", "Ana is replacing Priya Shah as IC"],
    // Looking after a role stops at the next clause's person, even past a lowercase name.
    ["commander", "Priya", "IC is sam and I'm on comms"],
    ["comms", "Sam", "IC is sam and I'm on comms"],
    ["commander", "Priya", "IC is sam so I'm on comms"],
    ["commander", "Priya", "IC is sam and priya is on comms"],
    // A "not" between a role and the person after it denies them the role.
    ["commander", "Priya", "IC isn't me, I'm on comms"],
    ["commander", "Priya", "IC is not Priya"],
    ["commander", "Sam", "IC isn't Sam"],
    ["commander", "Sam", "Current IC isn't Sam"],
    ["commander", "Priya", "IC is Sam, not me"],
    // A comma joins people only in a list that ends with "and"; otherwise it may just address someone.
    ["comms", "Priya", "Priya, Sam is on comms"],
    ["comms", "Sam", "Comms is Priya, Sam"],
    ["comms", "Priya", "Checkout is down, Sam and Ana are on comms"],
    // A person who starts a clause of their own isn't added to the role before.
    ["commander", "Priya", "IC is Sam and I handle comms"],
    ["commander", "Priya", "IC is Sam and Priya handles comms"],
    ["commander", "Priya", "IC is Sam and Priya on comms"],
    ["comms", "Sam", "IC is Sam and I handle comms"],
    // After a handoff, the next role belongs to whoever handed it over.
    ["comms", "Sam", "I'm handing IC to Sam and taking comms"],
    ["comms", "Priya", "I'm assigning IC to Sam and comms to Ana"],
    ["commander", "Priya", "I'm assigning IC to Sam and comms to Ana"],
    ["ops", "Priya", "I'm handing IC to Sam, comms to Ana and ops to Bo"],
    // A role someone held in the past isn't theirs now.
    ["commander", "Priya", "I was IC yesterday. Sam is IC now."],
    ["commander", "Priya", "I used to be IC"],
    ["comms", "Sam", "Sam was on comms earlier"],
    ["commander", "Priya", "IC was me yesterday"],
    // Asking for someone to take a role isn't taking it.
    ["commander", "Priya", "I'm looking for an IC"],
    ["commander", "Sam", "Sam needs an IC"],
    ["comms", "Priya", "I'm waiting for someone on comms"],
    ["comms", "Priya", "I'm IC and looking for someone on comms"],
    // An opening "As IC," belongs to the clause's own person.
    ["commander", "Sam", "As IC, I'm coordinating the response"],
    ["commander", "Priya", "As IC, Sam is coordinating"],
    ["ops", "Priya", "Sam is on comms & ops"],
    ["comms", "Priya", "Sam & Ana are on comms"],
    // Talking to or working with a role holder isn't holding the role.
    ["commander", "Priya", "I'm talking to the IC"],
    ["commander", "Priya", "I'm coordinating with the IC"],
    ["commander", "Priya", "I'm paging the IC"],
    ["comms", "Priya", "I'll ping comms"],
    ["commander", "Priya", "I'm on comms with the IC"],
    ["commander", "Priya", "IC is talking to me"],
    // A joined role keeps the first role's past tense unless it says "now".
    ["commander", "Priya", "I was IC and now on comms"],
    ["comms", "Priya", "I was IC and comms"],
    ["comms", "Priya", "I'm IC and was on comms"],
    ["commander", "Priya", "I'm on a call with the IC"],
    ["commander", "Priya", "I'm looping in the IC"],
    ["commander", "Sam", "Sam reports to the IC"],
    ["comms", "Ana", "Comms update from Ana"],
    ["commander", "Priya", "I'll update the IC"],
    ["commander", "Priya", "I'm checking in with the IC"],
    ["commander", "Priya", "IC is coordinating with me"],
    ["comms", "Priya", "I'm IC and support handles comms"],
    ["comms", "Priya", "I'm IC and coordinating with comms"],
    ["comms", "Priya", "I'm IC and Sam is coordinating comms"],
    ["comms", "Priya", "I was IC and coordinating comms"],
    // "The IC's assistant" is someone else's; "IC's Sam" is "IC is Sam".
    ["commander", "Priya", "I'm the IC's assistant"],
    ["commander", "Priya", "I'm the IC's backup"],
    ["commander", "Priya", "The IC's backup is me"],
    ["commander", "Priya", "I'm on the incident commander's call"],
    ["commander", "Priya", "IC's Sam"],
    // "In charge of comms" is about comms, not command.
    ["commander", "Priya", "I'm in charge of comms"],
    ["commander", "Priya", "I'm taking the lead on comms"],
    ["commander", "Sam", "Sam is taking point on ops"],
    // A role offered on a condition isn't given yet.
    ["commander", "Priya", "I'll be IC if Sam is unavailable."],
    ["commander", "Priya", "If Sam is out, I'm IC"],
    ["commander", "Priya", "I can take IC unless Sam wants it"],
    ["commander", "Priya", "I'm IC in case Sam drops"],
    ["commander", "Sam", "Sam is IC when I'm out"],
    ["comms", "Priya", "Sam is IC and if needed I'll take comms"],
    ["comms", "Priya", "I'll be IC and on comms if Sam is out"],
    ["commander", "Priya", "I'll be IC and on comms if Sam is out"],
    ["commander", "Priya", "IC for this incident is Sam"],
    ["comms", "Priya", "Comms owner is Sam"],
    ["commander", "Priya", "Sam, the IC, is investigating"],
    ["commander", "Sam", "Sam, the IC, and Ana are on the call"],
    ["commander", "Ana", "Sam, the IC, and Ana are on the call"],
    ["commander", "Priya", "I report to Sam, the IC."],
    // Said to Sam, about the IC.
    ["commander", "Sam", "Sam, the IC is out"],
    ["commander", "Sam", "Sam, the IC will page you"],
    // A role handed to someone isn't the hander's, even when the recipient can't be read.
    ["commander", "Priya", "I'm assigning IC to Will Smith"],
    ["commander", "Will Smith", "Taking over from Will Smith as IC"],
    ["commander", "Priya", "I'm passing IC to whoever is free"],
    ["commander", "Priya", "I'm passing IC to the next person on the rota"],
    ["comms", "Priya", "I'm handing IC to Sam and comms to the next person"],
    ["comms", "Priya", "I'm handing IC to Sam and comms to whoever is free"],
  ] as const)("refuses %s for %s when the message %j doesn't give it to them", (role, person, message) => {
    expect(roleStated(role, person, message, "", "Priya")).toBe(false);
  });

  it.each([
    ["commander", "Sam", "Sam is IC"],
    ["commander", "Sam", "Sam is IC and I'm on comms"],
    ["comms", "Priya", "Sam is IC and I'm on comms"],
    ["commander", "Priya", "Who is IC? I am, I'm running this."],
    ["commander", "Sam", "I'm on comms and Sam is IC"],
    ["comms", "Priya", "I'm on comms and Sam is IC"],
    ["commander", "Sam", "I think Sam is IC"],
    ["comms", "Sam", "Sam and Ana are on comms"],
    ["comms", "Ana", "Sam and Ana are on comms"],
    ["comms", "Priya", "I'm handling comms"],
    ["commander", "Priya", "I'm the IC"],
    ["commander", "Sam", "Sam's our IC"],
    ["commander", "Sam", "IC is Sam"],
    ["commander", "Priya", "IC: Priya"],
    ["commander", "Priya", "IC is me, Sam is on ops"],
    ["ops", "Sam", "IC is me, Sam is on ops"],
    ["commander", "Priya", "I'm IC and on comms"],
    ["comms", "Priya", "I'm IC and on comms"],
    ["comms", "Sam", "Sam is on comms and ops"],
    ["ops", "Sam", "Sam is on comms and ops"],
    ["commander", "Priya", "IC is me and Sam is on ops"],
    ["ops", "Sam", "IC is me and Sam is on ops"],
    ["comms", "Priya", "sev 1, Sam and I are on comms"],
    ["comms", "Sam", "sev 1, Sam and I are on comms"],
    ["commander", "Priya", "I'm taking over as IC"],
    ["comms", "Sam", "Sam is responsible for comms"],
    ["comms", "Sam", "sam is responsible for comms"],
    ["commander", "Sam", "Sam will take point"],
    ["commander", "Priya", "I'm the one running this"],
    ["commander", "Priya", "I'm taking over as IC and on comms"],
    ["comms", "Priya", "I'm taking over as IC and on comms"],
    ["ops", "Priya", "Payments are down and I'm hands-on"],
    ["commander", "Sam", "IC is Sam and comms is Priya"],
    ["comms", "Priya", "IC is Sam and comms is Priya"],
    ["commander", "Sam", "IC and comms: Sam, ops is Priya"],
    ["comms", "Sam", "IC and comms: Sam, ops is Priya"],
    ["ops", "Priya", "IC and comms: Sam, ops is Priya"],
    ["commander", "Priya", "IC and comms is me"],
    ["comms", "Priya", "IC and comms is me"],
    ["commander", "Sam", "Sam is IC and comms is Priya"],
    ["comms", "Priya", "Sam is IC and comms is Priya"],
    ["comms", "Priya", "Sam is IC, comms is Priya"],
    ["commander", "Priya", "I'm IC and comms is mine"],
    ["comms", "Priya", "I'm IC and comms is mine"],
    // A list of roles separated by commas keeps one person.
    ["commander", "Priya", "I'm IC, comms and ops"],
    ["comms", "Priya", "I'm IC, comms and ops"],
    ["ops", "Priya", "I'm IC, comms and ops"],
    ["comms", "Sam", "Sam is on comms, ops and IC"],
    ["commander", "Sam", "Sam is on comms, ops and IC"],
    ["commander", "Sam", "IC, comms and ops: Sam"],
    ["ops", "Sam", "IC, comms and ops: Sam"],
    ["commander", "Sam", "Current IC is Sam"],
    ["commander", "Sam", "New IC: Sam"],
    ["commander", "Priya", "New IC is me"],
    ["comms", "Sam", "Comms: Sam and Priya"],
    ["comms", "Priya", "Comms: Sam and Priya"],
    ["comms", "Priya", "Comms is Sam and Priya"],
    ["comms", "Priya", "IC is Sam and Priya is on comms"],
    ["comms", "Priya", "IC is Sam and I'm on comms"],
    ["ops", "Ana", "Comms is Sam and Priya, ops is Ana"],
    // Names of more than one word.
    ["comms", "Sam", "Sam and Priya Shah are on comms"],
    ["comms", "Priya Shah", "Sam and Priya Shah are on comms"],
    ["comms", "Sam Lee", "Sam Lee and Priya Shah are on comms"],
    ["comms", "Priya Shah", "Sam Lee and Priya Shah are on comms"],
    ["comms", "Sam", "Comms: Priya Shah and Sam"],
    ["comms", "Priya Shah", "Comms: Priya Shah and Sam"],
    ["commander", "Sam", "IC is Sam and Priya Shah is on comms"],
    ["comms", "Priya Shah", "IC is Sam and Priya Shah is on comms"],
    // Corrections that contrast two roles.
    ["comms", "Priya", "I'm not IC, just on comms"],
    ["comms", "Priya", "I'm not IC but on comms"],
    ["comms", "Priya", "I'm not IC, only comms"],
    ["comms", "Sam", "Sam isn't IC, just on comms"],
    ["commander", "Priya", "I'm IC but not on comms"],
    ["comms", "Priya", "Sam is IC but comms is Priya"],
    ["commander", "Sam", "Sam is incident commander (IC) and I'm on comms"],
    ["comms", "Priya", "Sam is incident commander (IC) and I'm on comms"],
    ["commander", "Sam", "Incident commander (IC) is Sam"],
    ["commander", "Sam", "Sam is IC/incident commander"],
    ["commander", "Sam", "I'm handing IC over to Sam"],
    ["commander", "Sam", "I've handed off IC to Sam"],
    ["comms", "Ana", "I'll pass comms to Ana"],
    ["commander", "Priya", "Sam handed IC to me"],
    ["commander", "Sam", "I'm handing IC and comms to Sam"],
    ["comms", "Sam", "I'm handing IC and comms to Sam"],
    ["comms", "Ana", "Sam is IC, I'm handing comms to Ana"],
    ["commander", "Sam", "I'm handing over to Sam as IC"],
    ["commander", "Priya", "I'm taking IC from Sam"],
    ["commander", "Sam", "Sam has taken over from me as IC"],
    ["commander", "Sam", "Sam is replacing me as IC"],
    ["commander", "Sam", "Sam is covering for me as IC"],
    ["commander", "Priya", "I'm standing in for Sam as IC"],
    ["commander", "Ana", "Ana is replacing Priya Shah as IC"],
    ["commander", "Sam", "Sam relieved me as IC"],
    ["commander", "Sam", "IC is sam and I'm on comms"],
    ["comms", "Priya", "IC is sam and I'm on comms"],
    ["commander", "Priya", "IC: I'm on it"],
    ["commander", "Sam", "IC will be handled by Sam"],
    ["comms", "Priya", "IC isn't me, I'm on comms"],
    ["commander", "Sam", "IC is Sam, not me"],
    // Lists of people separated by commas.
    ["comms", "Priya", "Priya, Sam and Ana are on comms"],
    ["comms", "Sam", "Priya, Sam and Ana are on comms"],
    ["comms", "Ana", "Priya, Sam and Ana are on comms"],
    ["comms", "Priya", "Priya, Sam, and Ana are on comms"],
    ["comms", "Priya", "Comms: Priya, Sam and Ana"],
    ["comms", "Sam", "Comms: Priya, Sam and Ana"],
    ["comms", "Ana", "Comms: Priya, Sam, and Ana"],
    ["comms", "Sam", "Priya, Sam is on comms"],
    ["commander", "Sam", "IC is Sam and I handle comms"],
    ["comms", "Priya", "IC is Sam and I handle comms"],
    ["comms", "Priya", "IC is Sam and Priya handles comms"],
    ["comms", "Priya", "IC is Sam and Priya on comms"],
    ["comms", "Priya", "Comms: Sam and Priya for now"],
    ["comms", "Priya", "Comms: Sam and I"],
    ["commander", "Sam", "I'm handing IC to Sam and taking comms"],
    ["comms", "Priya", "I'm handing IC to Sam and taking comms"],
    ["comms", "Ana", "I'm handing IC to Sam and comms is Ana"],
    ["commander", "Sam", "I'm assigning IC to Sam and comms to Ana"],
    ["comms", "Ana", "I'm assigning IC to Sam and comms to Ana"],
    ["comms", "Ana", "I'm handing IC to Sam, comms to Ana and ops to Bo"],
    ["ops", "Bo", "I'm handing IC to Sam, comms to Ana and ops to Bo"],
    ["commander", "Sam", "I was IC yesterday. Sam is IC now."],
    ["commander", "Sam", "Sam was made IC"],
    ["commander", "Sam", "Sam was named IC an hour ago"],
    ["commander", "Sam", "IC was given to Sam"],
    ["commander", "Priya", "I'm IC and looking for someone on comms"],
    ["commander", "Priya", "As IC, I'm coordinating the response"],
    ["commander", "Sam", "As IC, Sam is coordinating"],
    ["commander", "Sam", "Sam, as IC, is coordinating"],
    ["commander", "Priya", "As the IC for this incident, I'm coordinating"],
    // "&" and "/" join roles and people like "and".
    ["comms", "Priya", "I'm IC & on comms"],
    ["comms", "Priya", "I'm IC/comms"],
    ["commander", "Priya", "I'm IC/comms"],
    ["ops", "Sam", "Sam is on comms & ops"],
    ["commander", "Sam", "IC & comms: Sam"],
    ["comms", "Sam", "Sam & Ana are on comms"],
    ["comms", "Ana", "Sam & Ana are on comms"],
    ["comms", "Ana", "Comms: Sam & Ana"],
    ["comms", "Priya", "I'm on comms with the IC"],
    ["comms", "Priya", "I'm assigned to comms"],
    ["comms", "Ana", "Comms goes to Ana"],
    ["comms", "Priya", "I was IC and now on comms"],
    ["commander", "Priya", "I'm IC and was on comms"],
    ["comms", "Priya", "I'll deal with comms"],
    ["comms", "Priya", "I'll stay with comms"],
    ["commander", "Priya", "I'm the on-call IC"],
    ["commander", "Sam", "Sam checked in as IC"],
    ["commander", "Priya", "I was asked to be IC"],
    // Coordinating or checking a role's work, with no "with" or "the", is doing it.
    ["comms", "Priya", "I'm coordinating comms"],
    ["ops", "Sam", "Sam is coordinating ops"],
    ["comms", "Priya", "I'll be updating comms"],
    // A responsibility joined to a role keeps that role's person.
    ["comms", "Priya", "I'm IC and coordinating comms"],
    ["comms", "Priya", "I'm IC and responsible for comms"],
    ["comms", "Sam", "Sam is IC and driving comms"],
    ["ops", "Priya", "I'm not IC, just coordinating ops"],
    ["comms", "Sam", "I'm IC and Sam is coordinating comms"],
    ["commander", "Sam", "IC's Sam"],
    ["commander", "Priya", "IC's me"],
    ["commander", "Sam", "The IC's still Sam"],
    ["commander", "Sam", "IC's now Sam Lee"],
    ["comms", "Priya", "I'm in charge of comms"],
    ["comms", "Priya", "I'm taking the lead on comms"],
    ["ops", "Sam", "Sam is taking point on ops"],
    ["comms", "Priya", "I'm in charge of the comms"],
    ["ops", "Priya", "I'm in charge of comms and ops"],
    ["commander", "Priya", "I'm in charge, Sam is on comms"],
    ["comms", "Sam", "I'm in charge, Sam is on comms"],
    ["commander", "Priya", "I'm IC, let me know if you need anything"],
    ["commander", "Priya", "I'm IC and will page Sam if needed"],
    ["commander", "Sam", "Sam is IC and if needed I'll take comms"],
    // A lower-case word after the role that describes it isn't the holder.
    ["commander", "Sam", "IC for this incident is Sam"],
    ["comms", "Sam", "Comms owner is Sam"],
    ["comms", "Priya", "Comms owner is me"],
    ["ops", "Ana", "Ops on-call is Ana"],
    ["commander", "Sam", "IC this time is Sam"],
    // A role set off by commas after a person is theirs.
    ["commander", "Sam", "Sam, the IC, is investigating"],
    ["commander", "Priya", "I, the IC, am investigating"],
    ["commander", "Sam", "Sam, our acting IC, is investigating"],
    ["comms", "Ana", "Ana, the comms lead, is drafting the update"],
    ["commander", "Sam", "Sam Lee, the IC for today, is on the bridge"],
    ["commander", "Sam", "I report to Sam, the IC."],
    ["commander", "Sam", "Thanks Sam, the IC for this incident"],
    ["commander", "Will Smith", "I'm assigning IC to Will Smith"],
    ["commander", "Will Smith", "Will Smith is IC"],
    ["commander", "Will Smith", "IC is Will Smith"],
    ["comms", "Priya", "Now I'm on comms"],
  ] as const)("gives %s to %s, the person %j names", (role, person, message) => {
    expect(roleStated(role, person, message, "", "Priya")).toBe(true);
  });

  it("gives a role to an unnamed writer who claims it", () => {
    expect(roleStated("commander", "the reporter", "I'm IC", "")).toBe(true);
  });

  describe("a short answer to the Guide's question", () => {
    it.each([
      ["Priya", "Priya is"],
      ["Priya", "priya"],
      ["Priya Shah", "Priya"],
      ["Sam", "Sam\u2019s on it"],
      ["Sam", "SEV1, and Sam is"],
      ["Priya", "me"],
      ["Priya", "Yes, me"],
      ["Priya", "I'll take it for now"],
      ["Priya", "it's me"],
    ])("gives commander to %s for %j", (person, message) => {
      expect(roleStated("commander", person, message, askIc, "Priya")).toBe(true);
    });

    it.each([
      ["Priya", "Still checking the logs"],
      ["Priya", "No, it's just staging"],
      ["Priya", "I'm not sure"],
      ["Priya", "Yes, SEV1"],
      ["Priya", "yes"],
      ["Priya", "Sam is"],
      ["Sam", "me"],
      ["Priya", "The payments page is down for everyone, errors started at 3pm in us-east"],
    ])("doesn't give commander to %s for %j", (person, message) => {
      expect(roleStated("commander", person, message, askIc, "Priya")).toBe(false);
    });

    it("needs the Guide to have asked about that role", () => {
      expect(roleStated("comms", "Priya", "Priya is", askIc, "Priya")).toBe(false);
    });

    it.each([
      ["Sam is IC. Who is on comms?", "comms"],
      ["Sam is IC, who is on comms?", "comms"],
      ["Sam is IC and who is on comms?", "comms"],
      ["Who is IC, and who is on comms?", "commander"],
      ["Who is IC, and who is on comms?", "comms"],
      ["Who is on comms and ops?", "ops"],
      ["Is Sam IC, or are you?", "commander"],
      ["Are you on comms?", "comms"],
      ["Let me know who is on comms.", "comms"],
    ] as const)("counts a role the Guide asked about: %j asks about %s", (reply, role) => {
      expect(roleStated(role, "Priya", "me", reply, "Priya")).toBe(true);
    });

    it.each([
      ["Sam is IC. Who is on comms?", "commander"],
      ["Sam is IC, who is on comms?", "commander"],
      ["Sam is IC and who is on comms?", "commander"],
      ["Noted, Sam is running the incident.", "commander"],
    ] as const)("doesn't count a role the Guide only stated: %j doesn't ask about %s", (reply, role) => {
      expect(roleStated(role, "Priya", "me", reply, "Priya")).toBe(false);
    });

    it("calls an unnamed writer what the prompt calls them", () => {
      expect(roleStated("commander", "the reporter", "me", askIc)).toBe(true);
    });
  });
});

describe("statedButUnrecorded", () => {
  const empty = { severity: null, roles: {} };

  it("lists what the message states and the record lacks", () => {
    expect(statedButUnrecorded(empty, "Checkout is down, SEV2, I'm IC.", "", "Priya")).toEqual([
      "severity SEV2",
      "Priya as incident commander",
    ]);
  });

  it("lists nothing while the writer is asked to confirm it (#37)", () => {
    const record = { severity: "SEV2" as const, roles: { commander: "Sam" }, proposedRoles: { commander: { person: "priya", at: "" } } };
    expect(statedButUnrecorded(record, "Checkout is down, SEV2, I'm IC.", "", "Priya")).toEqual([]);
  });

  it("lists nothing once the record holds it", () => {
    const record = { severity: "SEV2" as const, roles: { commander: "priya" } };
    expect(statedButUnrecorded(record, "Checkout is down, SEV2, I'm IC.", "", "Priya")).toEqual([]);
  });

  it("lists a short answer to the Guide's question", () => {
    expect(statedButUnrecorded(empty, "me", "Who is running this incident?", "Priya")).toEqual([
      "Priya as incident commander",
    ]);
  });

  it("lists a severity the person agreed to", () => {
    expect(statedButUnrecorded(empty, "yes", "Every customer is affected. Should I set SEV1?", "Priya")).toEqual([
      "severity SEV1",
    ]);
  });

  it("lists a change of severity", () => {
    expect(statedButUnrecorded({ severity: "SEV2", roles: {} }, "Make it SEV1 now", "", "Priya")).toEqual([
      "severity SEV1",
    ]);
  });

  it.each([
    ["nothing is stated", "The payments page is down for everyone."],
    ["the severity is a question", "Is this a SEV1?"],
    ["the role goes to someone else", "Sam is IC"],
    ["the writer denies the role", "I'm not IC"],
  ])("lists nothing when %s", (_, message) => {
    expect(statedButUnrecorded(empty, message, "", "Priya")).toEqual([]);
  });

  it("names an unnamed writer as the prompt does", () => {
    expect(statedButUnrecorded(empty, "I'm on comms", "")).toEqual(["the reporter on comms"]);
  });
});

describe("statedButUnrecorded with two people in one sentence", () => {
  const message = "sev 1, Sam is IC and I'm on comms";

  it("doesn't ask to replace a commander someone else was named as", () => {
    expect(statedButUnrecorded({ severity: "SEV1", roles: { commander: "Sam" } }, message, "", "Priya")).toEqual([
      "Priya on comms",
    ]);
  });

  it("lists nothing once the writer's own role is recorded", () => {
    const record = { severity: "SEV1" as const, roles: { commander: "Sam", comms: "Priya" } };
    expect(statedButUnrecorded(record, message, "", "Priya")).toEqual([]);
  });

  it("doesn't ask to replace the person a role was handed to", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "I'm handing IC over to Sam", "", "Priya")).toEqual([]);
  });

  it("doesn't ask to replace someone who took the role over from the writer", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "Sam has taken over from me as IC", "", "Priya")).toEqual([]);
  });

  it("doesn't take the next clause's person for a lowercase name after the role", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "IC is sam and I'm on comms", "", "Priya")).toEqual(["Priya on comms"]);
  });

  it("doesn't ask to record a role the writer denied after naming it", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "IC isn't me, I'm on comms", "", "Priya")).toEqual(["Priya on comms"]);
  });

  it("doesn't join a writer who starts their own clause to the role before", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "IC is Sam and I handle comms", "", "Priya")).toEqual(["Priya on comms"]);
  });

  it("keeps the writer's next role after handing one over", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "I'm handing IC to Sam and taking comms", "", "Priya")).toEqual([
      "Priya on comms",
    ]);
  });

  it("doesn't ask to replace people roles were handed to one after another", () => {
    const record = { severity: null, roles: { commander: "Sam", comms: "Ana" } };
    expect(statedButUnrecorded(record, "I'm assigning IC to Sam and comms to Ana", "", "Priya")).toEqual([]);
  });

  it("doesn't ask to record a role the writer only held before", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "I was IC yesterday. Sam is IC now.", "", "Priya")).toEqual([]);
  });

  it("doesn't ask to record a role the writer is looking for someone to fill", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "I'm looking for an IC", "", "Priya")).toEqual([]);
  });

  it("doesn't ask to record a role the writer only names someone else's thing by", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "I'm the IC's assistant", "", "Priya")).toEqual([]);
  });

  it("records the role a leadership phrase is about", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "I'm in charge of comms", "", "Priya")).toEqual(["Priya on comms"]);
  });

  it("answers the role a leadership question is about", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "me", "Who is in charge of comms?", "Priya")).toEqual(["Priya on comms"]);
  });

  it("doesn't ask to record a role offered on a condition", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "I'll be IC if Sam is unavailable.", "", "Priya")).toEqual([]);
  });

  it("doesn't ask to record a role the writer handed to someone", () => {
    const record = { severity: null, roles: { commander: "Will Smith" } };
    expect(statedButUnrecorded(record, "I'm assigning IC to Will Smith", "", "Priya")).toEqual([]);
  });

  it("doesn't ask to record a role the writer is only talking to", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "I'm talking to the IC", "", "Priya")).toEqual([]);
  });

  it("answers only the role the Guide asked about", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "me", "Sam is IC. Who is on comms?", "Priya")).toEqual(["Priya on comms"]);
  });

  it("reads a role and its short form in brackets as one", () => {
    const record = { severity: null, roles: { commander: "Sam" } };
    expect(statedButUnrecorded(record, "Sam is incident commander (IC) and I'm on comms", "", "Priya")).toEqual([
      "Priya on comms",
    ]);
  });
});

describe("statedButUnrecorded with roles joined by \"and\"", () => {
  it("lists every role the writer takes", () => {
    expect(statedButUnrecorded({ severity: null, roles: {} }, "I'm IC and on comms", "", "Priya")).toEqual([
      "Priya as incident commander",
      "Priya on comms",
    ]);
  });
});

describe("statedButUnrecorded with a role-taking phrase", () => {
  it("lists a role the writer takes over", () => {
    expect(statedButUnrecorded({ severity: null, roles: {} }, "I'm taking over as IC", "", "Priya")).toEqual([
      "Priya as incident commander",
    ]);
  });
});

describe("suspectDecisionStated", () => {
  const base = { source: "github", where: "acme/checkout", at: "2026-12-05T10:00:00.000Z", score: 0.5, reason: "", status: "suspected" } as const;
  const pr48: SuspectedChange = {
    ...base,
    kind: "deploy",
    ref: "PR #48",
    title: "checkout: lower payment provider timeout to 2s",
    url: "https://github.com/acme/checkout/pull/48",
  };
  const health: SuspectedChange = {
    ...base,
    kind: "commit",
    ref: "commit 3f9a2c1",
    title: "Add cart item count to /health",
    url: "https://github.com/acme/checkout/commit/3f9a2c1d4e5f60718293a4b5c6d7e8f901234567",
  };
  const release: SuspectedChange = {
    ...base,
    kind: "release",
    ref: "v1.8.0",
    title: "Cart and pricing updates",
    url: "https://github.com/acme/checkout/releases/tag/v1.8.0",
  };
  const listed = [pr48, health, release];
  const stated = (message: string, change: SuspectedChange, previous = "") =>
    suspectDecisionStated(message, previous, change, listed);

  it.each([
    ["rule out commit 3f9a2c1", health],
    ["the health change is unrelated", health],
    ["PR 48 isn't it", pr48],
    ["PR #48 wasn't the cause.", pr48],
    ["3f9a2c1 has nothing to do with it", health],
    ["v1.8.0 is a red herring", release],
    ["Rule out commit 3f9a2c1, it's unrelated", health],
    ["pr#48 is not related", pr48],
    ["PR 48 didn't cause it", pr48],
    ["PR 48 didn't cause the 5xx errors", pr48],
    ["PR 48 is unrelated to the timeouts", pr48],
    ["PR 48 has nothing to do with the outage", pr48],
    ["PR 48 didn't cause anything", pr48],
    ["Rule out PR 48 for now", pr48],
    ["Rule out PR 48 as a cause", pr48],
    ["Rule out PR 48 please", pr48],
    ["Mark PR 48 as ruled out", pr48],
    ["We can safely rule out PR 48", pr48],
    ["The outage has nothing to do with PR 48", pr48],
    // A reason after a break, even one naming another time or place, is not what it is about.
    ["PR 48 isn't it — it shipped last week", pr48],
    ["PR 48 isn't it since it shipped last week", pr48],
    ["PR 48 didn't cause the outage — it went out last week", pr48],
    ["rule out PR 48 since it went out last Tuesday", pr48],
    ["Rule out PR 48: the errors started 2 days ago and it merged this morning", pr48],
    ["PR 48 went out last night so rule it out", pr48],
    ["PR 48 is unrelated because it was merged last week", pr48],
    ["Rule out PR 48 because the timeout change didn't touch payments", pr48],
    ["rule out PR 48 — it's only in staging", pr48],
    ["PR 48 has nothing to do with it since it never left staging", pr48],
    ["rule out v1.8.0 since it was released last week", release],
    ["the health change isn't it — it merged last week", health],
    ["PR 48 isn't it — we've seen this error before", pr48],
    ["PR 48 is unrelated to the errors on checkout since yesterday", pr48],
    ["PR 48 shipped last week and is unrelated", pr48],
    // Words people add, and everyday ways of pointing at this incident.
    ["PR 48 didn't cause it either", pr48],
    ["PR 48 is not the cause either", pr48],
    ["PR 48 is not the cause anymore", pr48],
    ["PR 48 wasn't the cause though", pr48],
    ["PR 48 is not the root cause imo", pr48],
    ["PR 48 didn't cause it in the end", pr48],
    ["PR 48 didn't cause the outage as far as I can tell", pr48],
    ["PR 48 is ruled out on timing", pr48],
    ["PR 48 is ruled out from the suspect list", pr48],
    ["Rule out PR 48 for the time being", pr48],
    ["PR 48 didn't cause any errors", pr48],
    ["PR 48 has nothing to do with any of this", pr48],
    ["PR 48 has nothing to do with what's happening", pr48],
    ["PR 48 didn't cause the problem we're having", pr48],
    ["PR 48 didn't cause the issue we're investigating", pr48],
    ["PR 48 isn't related to the issue at hand", pr48],
    ["PR 48 is a red herring for this one", pr48],
    ["PR 48 is a red herring in this case", pr48],
    ["PR 48 is unrelated to the root cause", pr48],
    ["PR 48 is not related to checkout being down", pr48],
    ["PR 48 is unrelated to the errors users are reporting", pr48],
    ["PR 48 didn't cause the slowdown", pr48],
    ["PR 48 is unrelated to the 502 Bad Gateway errors", pr48],
  ])("reads %j as ruling out", (message, change) => {
    expect(stated(message, change)).toBe("ruled_out");
  });

  it.each([
    ["PR 48 was the cause", pr48],
    ["the timeout deploy was the culprit", pr48],
    ["confirm PR #48", pr48],
    ["Confirmed: #48 caused it.", pr48],
    ["No, PR 48 was the cause", pr48],
    ["That's not it, PR 48 was the cause", pr48],
    ["Root cause is PR 48 (the timeout change)", pr48],
    ["https://github.com/acme/checkout/pull/48 is the cause", pr48],
    ["PR 48 is confirmed", pr48],
    ["Please confirm PR 48 as the root cause of the 5xx errors", pr48],
    ["Yes, we can confirm PR #48", pr48],
    ["mark the timeout deploy as confirmed", pr48],
    ["I confirmed PR #48 is the cause", pr48],
    ["PR 48 caused the 5xx errors", pr48],
    ["PR 48 caused the payment timeouts and we rolled back", pr48],
    ["The 5xx errors were caused by PR 48", pr48],
    ["PR 48 is the root cause of this incident", pr48],
    ["PR 48 caused 502s", pr48],
    // What it caused, in the words people use for an incident.
    ["PR 48 caused checkout to fail", pr48],
    ["PR 48 caused requests to time out", pr48],
    ["PR 48 caused the site to go down", pr48],
    ["PR 48 caused our p99 to jump", pr48],
    ["PR 48 caused it for sure", pr48],
    ["PR 48 caused it at 10:02", pr48],
    ["PR 48 caused the outage this morning", pr48],
    ["PR 48 was the cause all along", pr48],
    ["PR 48 caused the errors we're seeing", pr48],
    ["The 502s we're seeing are caused by PR 48", pr48],
    ["PR 48 caused the elevated error rate", pr48],
    ["PR 48 caused the 5xxs", pr48],
    ["PR 48 caused the SEV1", pr48],
    ["PR 48 caused the payment API errors in prod", pr48],
    ["PR 48 caused the 504s from the payment provider", pr48],
    ["Confirm PR 48 as the cause of the elevated error rate", pr48],
    ["Checkout is down, caused by PR 48", pr48],
    ["Yes, it was caused by PR 48", pr48],
    // A deploy time, a repro note or another failure set aside after a break.
    ["PR 48 is the cause, it was deployed yesterday", pr48],
    ["PR 48 caused the 5xx errors, I reproduced it in staging", pr48],
    ["Commit 3f9a2c1 is from yesterday and is unrelated; PR 48 caused the 502s", pr48],
    ["PR 48 caused it, the latency alert is a separate issue", pr48],
    ["PR 48 caused the outage. Last week's incident was different.", pr48],
    ["Mark PR 48 as the root cause", pr48],
    ["Confirm release v1.8.0", release],
    ["The outage was caused by PR 48", pr48],
    // A follow-up after a break.
    ["PR 48 confirmed, rolling back", pr48],
    ["PR 48 confirmed - rolling back now", pr48],
    ["Confirmed PR 48 so we're reverting", pr48],
    // The reason for it after a break (#55): what the change did, to this incident.
    ["Confirm PR #48 as the cause, the timeout change broke payments", pr48],
    ["Confirm PR 48 as the cause, it caused the 5xx errors", pr48],
    ["PR 48 confirmed, it broke checkout", pr48],
    ["Confirm PR 48 - it's what caused the 502s", pr48],
    ["Confirmed PR 48 as the culprit; it took down payments", pr48],
    ["Confirm PR 48 as the cause because it triggered the timeouts", pr48],
    ["Confirm PR 48 as the cause, which broke payments at 10:02", pr48],
    ["Confirm PR 48 as the cause, the timeout change broke payments, rolling back", pr48],
    ["Confirm PR 48. It's been causing the elevated error rate.", pr48],
    ["Confirm PR 48 as the cause, so it led to the outage", pr48],
    ["Confirm PR 48 as the cause, it broke payments and checkout", pr48],
    ["I confirmed PR #48, it caused the 5xx errors and we're rolling back", pr48],
    // The reason names the change again after "because", as it may after a comma.
    ["Confirm PR48 as the cause because the timeout change broke payments", pr48],
    ["Confirm PR 48 as the cause because PR 48 broke payments", pr48],
    ["PR 48 confirmed because the timeout change broke payments", pr48],
    // Naming the cause.
    ["Root cause confirmed: PR 48", pr48],
    ["PR 48 is the confirmed root cause", pr48],
    ["Mark PR 48 as the confirmed cause", pr48],
    ["Root cause is confirmed to be PR 48", pr48],
    ["Confirmed PR 48 is the problem", pr48],
    // Slack emoji, thanks and the like.
    ["PR 48 confirmed :white_check_mark:", pr48],
    ["+1 confirm PR 48", pr48],
    ["We've confirmed PR 48", pr48],
    ["Yup PR 48 confirmed", pr48],
    ["Confirm PR 48 pls", pr48],
    ["confirm PR 48 thanks", pr48],
    ["PR 48 is confirmed as well", pr48],
    // A rule-out of something else in the same sentence leaves the confirm standing.
    ["PR 48 caused the 5xx errors and the provider was a red herring", pr48],
    ["The provider is a red herring and PR 48 caused it", pr48],
    ["The provider is unrelated and PR 48 is the cause", pr48],
    ["PR 48 is the cause so rule out the provider", pr48],
    ["PR 48 caused it and the provider wasn't involved", pr48],
    ["PR 48 caused it and the cart change is unrelated", pr48],
    ["PR 48 caused the outage and an unrelated alert", pr48],
  ])("reads %j as confirming", (message, change) => {
    expect(stated(message, change)).toBe("confirmed");
  });

  it.each([
    ["put PR 48 back on the list", pr48],
    ["reopen commit 3f9a2c1", health],
    ["PR 48 isn't ruled out yet", pr48],
    ["3f9a2c1 is still a suspect", health],
    // Another place or time in the reason doesn't stop a reopen.
    ["PR 48 is still a suspect though it broke staging too", pr48],
    ["Put PR 48 back on the list since yesterday's rule-out was wrong", pr48],
    ["Put PR 48 back on the list since the canary result was bogus", pr48],
    ["Reopen PR 48 since it was deployed last night", pr48],
    ["PR 48 is still a suspect — it went out yesterday right before the errors", pr48],
    ["PR 48 hasn't been ruled out since it shipped yesterday", pr48],
    ["PR 48 is still suspected — we saw the same errors on canary", pr48],
  ])("reads %j as putting it back", (message, change) => {
    expect(stated(message, change)).toBe("suspected");
  });

  it.each([
    "Could PR 48 be it?",
    "Was it the timeout deploy",
    "maybe the timeout deploy",
    "maybe the timeout deploy was the cause",
    "not sure about PR 48",
    "I think PR 48 was the cause",
    "PR 48 might be the cause",
    "PR 48 isn't confirmed",
    "We can't confirm PR 48 yet",
    "can you check whether PR 48 was the cause",
    "if PR 48 was the cause we should roll back",
    "PR 48 landed 2 minutes before the start",
    "Don't reopen PR 48",
    "We can't rule out PR 48",
    // Confirming something other than a cause.
    "PR #48 is confirmed deployed",
    "I confirmed PR #48 is safe",
    "PR #48 deploy confirmed",
    "Sam confirmed PR 48",
    "PR 48 confirmed as deployed to production",
    // A cause of something other than this incident.
    "PR48 caused a build failure, not this incident",
    "PR48 was the cause of yesterday's incident",
    "PR 48 was the cause of last week's outage",
    "PR 48 caused the staging flake",
    "The build failure was caused by PR 48",
    "PR 48 is to blame for the build break",
    "confirm PR 48 as the cause of yesterday's outage",
    // Ruling a change out of some other failure isn't ruling it out here.
    "PR48 didn't cause the build failure",
    "PR48 is unrelated to yesterday's incident",
    "PR 48 didn't cause the 5xx errors when we tested in staging",
    "PR 48 is unrelated to failures which happened in staging",
    "PR 48 is unrelated, in staging",
    "PR 48 has nothing to do with the flaky tests",
    "PR 48 is not the cause of the lint errors",
    "PR 48 wasn't to blame for the staging outage",
    "PR 48 isn't related to the CI failures",
    "PR 48 was ruled out for the staging failure",
    "PR 48 is unrelated to PR 50",
    "PR 48 was ruled out during the last outage",
    "PR 48 was a red herring during the drill",
    "PR 48 wasn't the culprit that time",
    "PR 48 wasn't involved the first time",
    "PR 48 was unrelated the other day",
    "PR 48 was irrelevant at the time",
    "PR 48 was a red herring last incident",
    "PR 48 was ruled out by the last postmortem",
    "PR 48 wasn't involved at all in the memory leak",
    "PR 48 isn't related at all to the memory leak",
    "PR 48 is unrelated as far as the build goes",
    "PR 48 is irrelevant when it comes to the memory leak",
    "PR 48 is unrelated regarding the memory leak",
    "Rule out PR 48 as the cause of the memory leak",
    "PR 48 is ruled out as the cause of the memory leak",
    "PR 48 is unrelated, at least to the staging failure",
    "PR 48 is irrelevant, at least on canary",
    "PR 48 is unrelated, as far as the build failure goes",
    // A rule-out said of something else, or not said at all.
    "Confirm PR 48 and rule out the provider",
    "Confirm PR 48 since the provider wasn't involved",
    "PR 48 broke checkout and the DNS change had nothing to do with it",
    "The DNS idea is irrelevant now that PR 48 is confirmed as the cause",
    "PR 48 fixed an unrelated bug",
    "PR 48 bundles a lot of unrelated changes",
    "Unrelated to the outage: please review PR 48",
    "PR 48 isn't the one I meant",
    "Ruling out PR 48 would be premature",
    "It's too early to rule out PR 48",
    "Ruling out PR 48 was a mistake",
    "Ruling out PR 48 is the wrong call",
    "PR 48 was wrongly ruled out",
    "Hold off on ruling out PR 48",
    "Before ruling out PR 48 we need more data",
    "Let me rule out PR 48",
    "We'll rule out PR 48 once the rollback recovers",
    "I'll rule out PR 48 after the rollback",
    "PR 48 will be ruled out",
    "PR 48 is being ruled out",
    "Priya wants to rule out PR 48",
    "Sam ruled out PR 48",
    "PR 48 would be a red herring then",
    "PR 48 caused the build to fail",
    "PR 48 caused the errors we saw yesterday",
    "PR 48 is the culprit behind the flaky tests",
    "PR 48 was the cause in canary",
    "PR 48 was the culprit that time",
    "PR 48 was to blame back in March",
    "On canary, PR 48 caused errors",
    "Two weeks ago, PR 48 caused an outage",
    "During the load test, the timeouts were caused by PR 48",
    "Locally, PR 48 caused errors",
    "PR 48 caused errors when we deployed it to staging",
    "PR 48 caused an outage before",
    "PR 48 caused an outage which was in March",
    "The build failed, it was caused by PR 48",
    "Tests are failing, caused by PR 48",
    "The lint job fails, which was caused by PR 48",
    "The canary is unhealthy and it was caused by PR 48",
    "PR 48 caused errors, not the ones we're seeing now",
    "PR 48 caused errors, but not these ones",
    "PR 48 caused an outage, just not today's",
    "PR 48 caused the failures in PR 50",
    "PR 48 caused the regression in #50",
    "PR 48 rollback confirmed",
    "Confirmed PR 48 is rolled back",
    // The rest of the message says what was confirmed, or asks someone to.
    "Sam, please confirm PR 48",
    "@priya, can you confirm PR 48",
    "Checked the deploy logs, PR 48 is confirmed",
    "I confirmed PR #48, it's safe",
    "PR #48 is confirmed. It's deployed to production.",
    "commit 3f9a2c1 is deployed, PR 48 is confirmed too",
    "Confirmed PR 48 and commit 3f9a2c1 both went out at 10:02",
    "Confirmed PR 48 and the health change are in prod",
    "Confirming PR 48 as the root cause would be premature",
    "We'll confirm PR 48 as the cause once the rollback recovers",
    // A reason after the confirm that isn't what the change did to this incident (#55).
    "Confirm PR 48 as the cause, it caused yesterday's outage",
    "Confirm PR 48 as the cause, it broke the build",
    "Confirm PR 48 as the cause, it caused the test failures",
    "Confirm PR 48 as the cause, it broke payments on canary",
    "Confirm PR 48 as the cause, it broke payments last week",
    "Confirm PR 48 as the cause, it caused the failures in PR 50",
    "Confirm PR 48 as the cause, the health change broke payments",
    "Confirm PR 48, that health change broke payments",
    "Confirm PR 48 as the cause, it's commit 3f9a2c1 that broke payments",
    "Confirm PR 48 as the cause, Sam broke payments",
    "Confirm PR 48 as the cause, the provider broke payments",
    "Confirm PR 48 as the cause, it didn't break payments",
    "Confirm PR 48 as the cause, it never caused errors",
    "Confirm PR 48 as the cause, it was caused by the provider",
    "Confirm PR 48 as the cause, it took 10 minutes",
    "PR 48 confirmed, it broke",
    "Confirm PR 48 as the cause, it broke payments and the build",
    "Confirm PR 48 as the cause, it broke payments and the health change broke checkout",
    "Sam confirmed PR 48, it caused the 5xx errors",
    "Let me confirm PR 48, it caused the 5xx errors",
    "Confirm PR 48 because the provider wasn't involved",
    "Confirm PR 48 as the cause because the timeout change didn't break payments",
    "Confirm PR 48 as the cause because the timeout change broke the build",
    "Confirm PR 48 as the cause because the timeout change was reverted",
    "Sam confirmed PR 48 because the timeout change broke payments",
    "I confirmed PR #48 is deployed, it caused the 5xx errors",
    "PR #48 is confirmed. It caused the build to fail.",
    // Not confirmed yet.
    "Let me confirm PR 48",
    "I'll confirm PR 48",
    "Confirming PR 48 now",
    "PR #48 is being confirmed",
    "PR 48 will be confirmed",
    "Want me to confirm PR #48",
    "We cannot confirm PR 48 as the cause",
    "Nobody here has been able to confirm PR 48 as the root cause",
    "We cannot rule out PR 48",
    // Something else is the cause.
    "The cause is not PR 48",
    "The root cause is the payment provider not PR 48",
    "We know what caused it and it's not PR 48",
    "Root cause was the provider and PR 48 just exposed it",
    "PR 48 caused no errors in staging",
    "Reverting PR 48 caused a second spike",
    "That's it for PR 48, moving on to the health change",
    "Only PR 48 went out today and that's it",
    // A guess, or what someone else says.
    "Working theory: PR 48 is the cause",
    "Sam thinks PR 48 is the cause",
    "The vendor claims PR 48 is the culprit",
    "I doubt PR 48 was the cause",
    "We still need to confirm PR 48 is the cause",
  ])("reads no decision about PR 48 in %j", (message) => {
    expect(stated(message, pr48)).toBeNull();
  });

  it("takes a confirm of a change named as a deploy or release only as a command", () => {
    // "Deploy 3f9a2c1 confirmed" may say the deploy went out.
    expect(stated("Deploy 3f9a2c1 confirmed", health)).toBeNull();
    expect(stated("Release v1.8.0 confirmed", release)).toBeNull();
    expect(stated("The timeout deploy is confirmed", pr48)).toBeNull();
    expect(stated("confirm deploy 3f9a2c1", health)).toBe("confirmed");
  });

  it("needs the change named", () => {
    expect(stated("That was the cause", pr48)).toBeNull();
    expect(stated("It's unrelated", health)).toBeNull();
    // Only the service's name, or a title word with no "change" after it, names nothing.
    expect(stated("checkout was the cause", pr48)).toBeNull();
    expect(stated("the payment provider is down, that's the cause", pr48)).toBeNull();
    // Another change, not this one.
    expect(stated("PR 99 was the cause", pr48)).toBeNull();
  });

  it("gives each change in a message its own decision", () => {
    const message = "PR 48 was the cause. Commit 3f9a2c1 is unrelated.";
    expect(stated(message, pr48)).toBe("confirmed");
    expect(stated(message, health)).toBe("ruled_out");

    const oneSentence = "PR 48 isn't it, commit 3f9a2c1 was the cause";
    expect(stated(oneSentence, pr48)).toBe("ruled_out");
    expect(stated(oneSentence, health)).toBe("confirmed");

    const unknownFirst = "PR 99 is unrelated, PR 48 was the cause";
    expect(stated(unknownFirst, pr48)).toBe("confirmed");

    expect(stated("Confirm PR 48 and rule out commit 3f9a2c1", pr48)).toBe("confirmed");
    expect(stated("Confirm PR 48 and rule out commit 3f9a2c1", health)).toBe("ruled_out");
    expect(stated("PR 48 is fine but commit 3f9a2c1 was the cause", pr48)).toBeNull();
    expect(stated("PR 48 was the cause, not commit 3f9a2c1", health)).toBeNull();
    expect(stated("Not PR 48, commit 3f9a2c1 was the cause", pr48)).toBeNull();
  });

  it("shares one decision across changes listed together", () => {
    expect(stated("PR 48 and commit 3f9a2c1 are both unrelated", pr48)).toBe("ruled_out");
    expect(stated("Rule out commit 3f9a2c1 and v1.8.0", release)).toBe("ruled_out");
    expect(stated("Rule out v1.8.0, commit 3f9a2c1 and PR 48", pr48)).toBe("ruled_out");
    expect(stated("Rule out commit 3f9a2c1 and v1.8.0, PR 48 was the cause", pr48)).toBe("confirmed");
    expect(stated("confirm both PR 48 and v1.8.0", release)).toBe("confirmed");
    expect(stated("PR 48 and v1.8.0 are both confirmed", pr48)).toBe("confirmed");
    // What the second change's words say is about both.
    expect(stated("Confirmed PR 48 and 3f9a2c1 are safe", pr48)).toBeNull();
    // So is another failure named after both.
    for (const message of [
      "Rule out PR 48 and commit 3f9a2c1 for the staging failure",
      "Rule out PR 48 and commit 3f9a2c1 for the build failure",
      "Rule out commit 3f9a2c1 and PR 48 for the canary failures",
      "Rule out PR 48 and the health change for the canary failures",
    ]) {
      expect(stated(message, pr48)).toBeNull();
      expect(stated(message, health)).toBeNull();
    }
  });

  it("takes a later sentence over an earlier one", () => {
    expect(stated("PR 48 isn't it. Actually PR 48 was the cause.", pr48)).toBe("confirmed");
    // An earlier sentence about another failure doesn't stop a later confirm.
    expect(stated("PR 48 isn't related to the build failure; PR 48 caused the 502s", pr48)).toBe("confirmed");
    expect(stated("PR 48 wasn't the cause of yesterday's outage, but PR 48 is the cause this time", pr48)).toBe("confirmed");
    expect(stated("PR 48 was ruled out yesterday, but PR 48 is the cause after all", pr48)).toBe("confirmed");
    // A confirm about some other failure doesn't leave the earlier decision standing.
    expect(stated("PR 48 isn't it. PR 48 caused errors, but not these ones.", pr48)).toBeNull();
  });

  it("takes yes after the Guide asked to confirm or rule out one change", () => {
    const askConfirm = "PR #48 lowered the payment provider timeout 2 min before the start. Should I confirm it as a cause?";
    expect(stated("yes", pr48, askConfirm)).toBe("confirmed");
    expect(stated("Yes, go ahead", pr48, askConfirm)).toBe("confirmed");
    expect(stated("yes", health, askConfirm)).toBeNull();
    expect(stated("yes", health, "Commit 3f9a2c1 only touched /health. Want me to rule it out?")).toBe("ruled_out");
    expect(stated("yes", pr48, "Is PR #48 unrelated to the checkout timeouts?")).toBe("ruled_out");
    expect(stated("yes", pr48, "Was PR #48 the cause?")).toBe("confirmed");
    expect(stated("yes", pr48, "Would you like me to confirm PR #48?")).toBe("confirmed");
    expect(stated("yes", pr48, "Let me know if I should confirm PR #48.")).toBe("confirmed");
    expect(stated("yes", pr48, "Given the timing, should I confirm PR #48?")).toBe("confirmed");
    expect(stated("yes", pr48, "Is PR #48 the confirmed cause?")).toBe("confirmed");
    expect(stated("yes", pr48, "Should I mark PR #48 as the confirmed cause?")).toBe("confirmed");
  });

  it("takes no yes after an unrelated or open question", () => {
    expect(stated("yes", pr48, "Who is running the incident?")).toBeNull();
    expect(stated("yes", pr48, "PR #48 landed 2 min before the start. Does that line up with what you see?")).toBeNull();
    expect(stated("yes", pr48, "Should I confirm PR #48 as a cause, or rule it out?")).toBeNull();
    expect(stated("yes", pr48, "Should I confirm PR #48 or commit 3f9a2c1 as the cause?")).toBeNull();
    expect(stated("yes, I'm not sure", pr48, "Should I confirm PR #48 as a cause?")).toBeNull();
    expect(stated("maybe", pr48, "Should I confirm PR #48 as a cause?")).toBeNull();
    // A cause of another incident isn't this one's.
    expect(stated("yes", pr48, "Was PR #48 the cause of yesterday's outage?")).toBeNull();
    expect(stated("yes", pr48, "Should I rule out PR #48 for yesterday's outage?")).toBeNull();
    expect(stated("yes", pr48, "Is PR #48 unrelated to the flaky tests?")).toBeNull();
    expect(stated("yes", pr48, "Was PR #48 the cause of the 5xx errors?")).toBe("confirmed");
    expect(stated("yes", pr48, "Should I mark PR #48 as the cause of the test failures?")).toBeNull();
    expect(stated("yes", pr48, "Want me to record PR #48 as the culprit behind the lint errors?")).toBeNull();
    expect(stated("yes", pr48, "Was PR #48 the culprit on canary?")).toBeNull();
    expect(stated("yes", pr48, "Was PR #48 the cause last quarter?")).toBeNull();
    expect(stated("yes, that's right", pr48, "Was PR #48 the cause of the CI failures?")).toBeNull();
    expect(stated("PR 48 confirmed", pr48, "Was PR #48 the cause of the test failures?")).toBeNull();
    expect(stated("yes", pr48, "Should I confirm PR #48 as the cause of the elevated error rate?")).toBe("confirmed");
    expect(stated("yes", pr48, "Is PR #48 the culprit behind the checkout timeouts?")).toBe("confirmed");
    // A question about confirming something else isn't about a cause.
    expect(stated("yes", pr48, "Can you confirm PR #48 is deployed to production?")).toBeNull();
    expect(stated("yes", pr48, "Can you confirm PR #48 is deployed before I mark it as the cause?")).toBeNull();
    expect(stated("yes", pr48, "Do you want me to mark PR #48 as confirmed?")).toBe("confirmed");
    // A bare "confirm it" may point back at a fact, so it needs "as a cause".
    expect(stated("yes", pr48, "PR #48 went live at 10:02. Can you confirm?")).toBeNull();
    expect(stated("yes", pr48, "Sam says PR #48 is safe. Can you confirm?")).toBeNull();
    expect(stated("yes", pr48, "You said PR #48 was reverted at 10:15. Should I confirm that?")).toBeNull();
    expect(stated("yes", pr48, "Does PR #48 line up with what you see? Should I confirm it?")).toBeNull();
    // A question about another cause.
    expect(stated("yes", pr48, "PR #48 looks unrelated. Is the cause upstream?")).toBeNull();
    expect(stated("yes", pr48, "Is the root cause the provider rather than PR #48?")).toBeNull();
  });

  it("reads a bare confirm as answering what the Guide asked about the change", () => {
    expect(stated("Yes, PR #48 is confirmed", pr48, "Can you confirm PR #48 is deployed to production?")).toBeNull();
    expect(stated("Yes, confirmed PR #48", pr48, "PR #48 went out at 10:02. Can you confirm?")).toBeNull();
    expect(stated("PR 48 confirmed", pr48, "Did PR #48 reach production before 10:05?")).toBeNull();
    // Saying it is the cause still counts, and so does a confirm after an unrelated question.
    expect(stated("PR 48 was the cause", pr48, "Can you confirm PR #48 is deployed to production?")).toBe("confirmed");
    expect(stated("confirm PR 48", pr48, "PR #48 landed 2 min before the start. Does that line up with what you see?")).toBe(
      "confirmed",
    );
  });

  it("reads a tag in the Guide's question as one word", () => {
    expect(stated("yes", release, "Should I rule out v1.8.0?")).toBe("ruled_out");
  });

  it("takes a repository before a ref as part of it", () => {
    expect(stated("Rule out acme/checkout commit 3f9a2c1", health)).toBe("ruled_out");
    expect(stated("acme/checkout v1.8.0 is unrelated", release)).toBe("ruled_out");
    expect(stated("ACME/Checkout PR 48 was the cause", pr48)).toBe("confirmed");
    // Another repository's PR 48, not this one.
    expect(stated("acme/billing PR #48 was the cause", pr48)).toBeNull();
    // The repository's words aren't the decision: "confirm" here is part of its name.
    const confirmApi: SuspectedChange = { ...pr48, where: "acme/confirm-api", ref: "PR #7", url: "https://github.com/acme/confirm-api/pull/7" };
    expect(suspectDecisionStated("acme/confirm-api PR #7 is still deploying", "", confirmApi, [confirmApi])).toBeNull();
  });

  it("reads no repository in a date or at the end of a sentence", () => {
    expect(stated("12/05 deploy 3f9a2c1 was the cause", health)).toBe("confirmed");
    const reply = "Top change in acme/checkout.\nPR #48 merged 6 minutes before. Should I confirm it as a cause?";
    expect(stated("yes", pr48, reply)).toBe("confirmed");
    expect(stated("yes", pr48, reply.replace("\n", " "))).toBe("confirmed");
  });

  it("counts a title word and a ref that overlap only for a change both could be", () => {
    // "pricing" is only in v1.8.0's title, and the ref is PR 48: neither is named.
    expect(stated("the pricing PR 48 was the cause", pr48)).toBeNull();
    expect(stated("the pricing PR 48 was the cause", release)).toBeNull();
    expect(stated("the timeout PR 48 was the cause", pr48)).toBe("confirmed");
  });

  it("takes a listed change's link only whole", () => {
    const pr4: SuspectedChange = { ...pr48, ref: "PR #4", title: "Retry once", url: "https://github.com/acme/checkout/pull/4" };
    const only4 = (message: string) => suspectDecisionStated(message, "", pr4, [pr4]);
    expect(only4("https://github.com/acme/checkout/pull/48 was the cause")).toBeNull();
    expect(only4("https://github.com/acme/checkout/pull/4 was the cause")).toBe("confirmed");
    expect(only4("https://github.com/acme/checkout/pull/4/files was the cause")).toBe("confirmed");
  });

  describe("with the same PR number in two repositories", () => {
    // Its title has "checkout", the other repository's name, in it.
    const platform48: SuspectedChange = {
      ...pr48,
      where: "acme/platform",
      title: "Route checkout traffic through the new gateway",
      url: "https://github.com/acme/platform/pull/48",
    };
    const both = [pr48, platform48, health];
    const decided = (message: string, change: SuspectedChange, previous = "") =>
      suspectDecisionStated(message, previous, change, both);

    it("decides only for the repository named", () => {
      expect(decided("Confirm acme/checkout PR #48 as a cause", pr48)).toBe("confirmed");
      expect(decided("Confirm acme/checkout PR #48 as a cause", platform48)).toBeNull();

      const each = "Confirm acme/checkout PR #48 as a cause, rule out acme/platform PR #48";
      expect(decided(each, pr48)).toBe("confirmed");
      expect(decided(each, platform48)).toBe("ruled_out");

      expect(decided("acme/checkout#48 was the cause", pr48)).toBe("confirmed");
      expect(decided("acme/checkout#48 was the cause", platform48)).toBeNull();
      expect(decided("acme/platform #48 is unrelated", platform48)).toBe("ruled_out");
      expect(decided("acme/platform pr 48 is unrelated", pr48)).toBeNull();
    });

    it("decides nothing when the ref could be either", () => {
      expect(decided("Confirm PR #48 as a cause", pr48)).toBeNull();
      expect(decided("Confirm PR #48 as a cause", platform48)).toBeNull();
      expect(decided("Confirm acme/billing PR #48 as a cause", pr48)).toBeNull();
      expect(decided("Confirm acme/billing PR #48 as a cause", platform48)).toBeNull();
      // The change listed next to it still takes the shared words.
      expect(decided("Rule out PR 48 and commit 3f9a2c1", health)).toBe("ruled_out");
      expect(decided("Rule out PR 48 and commit 3f9a2c1", pr48)).toBeNull();
    });

    it("doesn't take another repository's name as a title word", () => {
      for (const message of [
        "acme/checkout's PR #48 was the cause",
        "acme/checkout: PR #48 was the cause",
        "Confirm the checkout PR #48 as a cause",
        "Rule out the checkout change",
      ]) {
        expect(decided(message, pr48)).toBeNull();
        expect(decided(message, platform48)).toBeNull();
      }
      expect(decided("yes", platform48, "Should I confirm the checkout PR #48 as a cause?")).toBeNull();
      // A word of its own title still narrows the ref to it.
      expect(decided("the gateway PR #48 was the cause", platform48)).toBe("confirmed");
      expect(decided("the gateway PR #48 was the cause", pr48)).toBeNull();
    });

    it("takes yes only when the Guide named the repository", () => {
      expect(decided("yes", pr48, "Should I confirm PR #48 as a cause?")).toBeNull();
      expect(decided("yes", platform48, "Should I confirm PR #48 as a cause?")).toBeNull();
      expect(decided("yes", pr48, "Should I confirm acme/checkout PR #48 as a cause?")).toBe("confirmed");
      expect(decided("yes", platform48, "Should I confirm acme/checkout PR #48 as a cause?")).toBeNull();
    });
  });

  describe("with Cloudflare changes (#19)", () => {
    const cloudflare = { ...base, source: "cloudflare", where: "acme-checkout" } as const;
    const deploy: SuspectedChange = {
      ...cloudflare,
      kind: "deploy",
      ref: "deploy 41a0000",
      title: "Deployed version 41 of acme-checkout",
      url: "https://dash.cloudflare.com/acct/workers/services/view/acme-checkout/production/deployments#41de0000",
    };
    const rollback: SuspectedChange = {
      ...deploy,
      ref: "rollback 41a0000",
      title: "Rolled back acme-checkout to version 41",
      url: "https://dash.cloudflare.com/acct/workers/services/view/acme-checkout/production/deployments#42de0000",
    };
    const config: SuspectedChange = {
      ...cloudflare,
      where: "Cloudflare account",
      kind: "config",
      ref: "config d05a000",
      title: "Updated WAF custom rules",
      url: "https://dash.cloudflare.com/acct/audit-log#d05a0000-0000-4000-8000-000000000001",
    };
    const digits: SuspectedChange = { ...deploy, ref: "deploy 4123456", title: "Deployed version 40 of acme-checkout", url: `${deploy.url}-40` };
    const all = [pr48, health, deploy, rollback, config, digits];
    const decided = (message: string, change: SuspectedChange, previous = "") =>
      suspectDecisionStated(message, previous, change, all);

    it("reads an audit-log change by its ref, or its id alone", () => {
      // Codex's review of #58: findSuspect found "config d05a000" but this guard refused it.
      expect(decided("Confirm config d05a000 as the cause", config)).toBe("confirmed");
      expect(decided("CONFIG  D05A000 is unrelated", config)).toBe("ruled_out");
      expect(decided("Rule out d05a000", config)).toBe("ruled_out");
      expect(decided("Confirm config d05a000 as the cause", deploy)).toBeNull();
      // Another audit entry, not this one.
      expect(decided("config d05a001 was the cause", config)).toBeNull();
      expect(decided("config d05a0001 was the cause", config)).toBeNull();
      expect(decided("yes", config, "Should I confirm config d05a000 as the cause?")).toBe("confirmed");
    });

    it("tells a rollback from the deploy that first shipped its version", () => {
      expect(decided("Rule out rollback 41a0000", rollback)).toBe("ruled_out");
      expect(decided("Rule out rollback 41a0000", deploy)).toBeNull();
      expect(decided("deploy 41a0000 was the cause", deploy)).toBe("confirmed");
      expect(decided("deploy 41a0000 was the cause", rollback)).toBeNull();
      const each = "Confirm deploy 41a0000 as the cause, rule out rollback 41a0000";
      expect(decided(each, deploy)).toBe("confirmed");
      expect(decided(each, rollback)).toBe("ruled_out");
    });

    it("decides nothing by the id alone when the rollback and the deploy are both listed", () => {
      for (const message of ["41a0000 was the cause", "the rollback to 41a0000 was the cause", "rollback (41a0000) is unrelated"]) {
        expect(decided(message, deploy)).toBeNull();
        expect(decided(message, rollback)).toBeNull();
      }
      // Answering the Guide's question about the rollback with the id they share (review of #58).
      expect(decided("41a0000 confirmed", deploy, "Did rollback 41a0000 finish?")).toBeNull();
      expect(decided("Yes, 41a0000 is confirmed", deploy, "Can you confirm rollback 41a0000 restored version 41?")).toBeNull();
      // With only the deploy listed, the id is the deploy's.
      expect(suspectDecisionStated("41a0000 was the cause", "", deploy, [pr48, deploy])).toBe("confirmed");
    });

    it("takes a rollback named as done for a report, not a cause", () => {
      // The Guide asks whether a fix or rollback is in place; "confirmed" here says it went out (review of #58).
      const asked = "Errors are back at baseline. Is a fix or rollback in place? Should I set the status to monitoring?";
      for (const message of ["Rollback 41a0000 confirmed", "Rollback 41a0000 is confirmed", "rollback 41a0000 confirmed, thanks"]) {
        expect(decided(message, rollback)).toBeNull();
        expect(decided(message, deploy)).toBeNull();
      }
      expect(decided("Yes, rollback 41a0000 is confirmed", rollback, asked)).toBeNull();
      // A command still confirms it.
      expect(decided("Confirm rollback 41a0000", rollback)).toBe("confirmed");
      expect(decided("rollback 41a0000 was the cause", rollback)).toBe("confirmed");
    });

    it("reads the Worker or account written before a ref", () => {
      // As the prompt names a Cloudflare change whose ref another shares (review of #58).
      expect(decided("Rule out acme-checkout rollback 41a0000", rollback)).toBe("ruled_out");
      expect(decided("Confirm acme-checkout deploy 41a0000 as the cause", deploy)).toBe("confirmed");
      expect(decided("Rule out Cloudflare account config d05a000", config)).toBe("ruled_out");
      expect(decided("Confirm acme-checkout's deploy 41a0000 as the cause", deploy)).toBe("confirmed");
      expect(decided("yes", config, "Should I confirm Cloudflare account config d05a000 as the cause?")).toBe("confirmed");
      // Another Worker's deploy isn't this one, and a Worker before a GitHub ref only says which service.
      expect(decided("Rule out Cloudflare account deploy 41a0000", deploy)).toBeNull();
      expect(decided("acme-checkout PR 48 was the cause", pr48)).toBe("confirmed");
    });

    it("takes a listed rollback named by its id alone for a report too", () => {
      // Its first deploy is older than the scan, so only the rollback has the id (review of #58).
      const onlyRollback = [pr48, rollback];
      const asked = "Errors are back at baseline. Is a fix or rollback in place? Should I set the status to monitoring?";
      expect(suspectDecisionStated("Yes, 41a0000 is confirmed", asked, rollback, onlyRollback)).toBeNull();
      expect(suspectDecisionStated("41a0000 confirmed", "", rollback, onlyRollback)).toBeNull();
      expect(suspectDecisionStated("Confirm 41a0000 as the cause", "", rollback, onlyRollback)).toBe("confirmed");
      expect(suspectDecisionStated("41a0000 was the cause", "", rollback, onlyRollback)).toBe("confirmed");
    });

    it("reads a kind word only in the ref, not in a Worker, repository or title", () => {
      const releaseApi: SuspectedChange = { ...config, where: "release-api", ref: "config e07b000", url: `${config.url}-e07b` };
      const list = [pr48, releaseApi, { ...deploy, where: "release-api" }];
      expect(suspectDecisionStated("release-api config e07b000 confirmed", "", releaseApi, list)).toBe("confirmed");
      expect(suspectDecisionStated("Yes, release-api config e07b000 is confirmed", "", releaseApi, list)).toBe("confirmed");
      const tagRepo: SuspectedChange = { ...pr48, where: "acme/tag-service", url: "https://github.com/acme/tag-service/pull/48" };
      expect(suspectDecisionStated("acme/tag-service PR #48 is confirmed", "", tagRepo, [tagRepo])).toBe("confirmed");
      // "rollback" in a GitHub change's title or repository isn't a rollback.
      const autoRollback: SuspectedChange = {
        ...pr48,
        ref: "PR #51",
        title: "Add automatic rollback on failed health probes",
        url: "https://github.com/acme/checkout/pull/51",
      };
      expect(suspectDecisionStated("the rollback change is confirmed", "", autoRollback, [pr48, autoRollback])).toBe("confirmed");
      const rollbackRepo: SuspectedChange = { ...pr48, where: "acme/rollback-svc", ref: "PR #9", url: "https://github.com/acme/rollback-svc/pull/9" };
      expect(suspectDecisionStated("acme/rollback-svc PR #9 is confirmed", "", rollbackRepo, [rollbackRepo])).toBe("confirmed");
      // The kind still counts where it is the ref.
      expect(suspectDecisionStated("release-api deploy 41a0000 confirmed", "", list[2]!, list)).toBeNull();
    });

    it("takes yes to a question that names only this change, whatever the Guide said before it", () => {
      const list = [pr48, health, rollback];
      const yes = (message: string, previous: string, change = pr48) => suspectDecisionStated(message, previous, change, list);
      // Once the rollback could be named, it counted as a second change in the Guide's reply (review of #58).
      expect(yes("yes", "Rollback 41a0000 is in place. Should I confirm PR #48 as the cause?")).toBe("confirmed");
      expect(yes("yes", "PR #48 and commit 3f9a2c1 both landed before the start. Should I confirm PR #48 as the cause?")).toBe("confirmed");
      // The question itself names another, or says "it" after naming two: still not for sure.
      expect(yes("yes", "PR #48 lines up. Should I confirm PR #48 as the cause, given rollback 41a0000 fixed it?")).toBeNull();
      expect(yes("yes", "PR #48 merged before the start, and so did commit 3f9a2c1. Should I confirm it as a cause?")).toBeNull();
      // The yes doesn't decide the rollback it mentions.
      expect(yes("Yes, rollback 41a0000 is confirmed", "Rollback 41a0000 is in place. Should I confirm PR #48 as the cause?", rollback)).toBeNull();
    });

    it("reads a folded deployment's own link as its PR", () => {
      const folded: SuspectedChange = { ...pr48, aliases: [deploy.url] };
      const list = [folded, health];
      expect(suspectDecisionStated(`${deploy.url} was the cause`, "", folded, list)).toBe("confirmed");
      expect(suspectDecisionStated(`Rule out ${deploy.url}`, "", folded, list)).toBe("ruled_out");
      expect(suspectDecisionStated(`${deploy.url} was the cause`, "", health, list)).toBeNull();
      // A partial scan can list the deployment on its own while its PR also carries its link: the
      // link names the deployment, as findSuspect does (review of #58).
      const both = [folded, deploy, health];
      expect(suspectDecisionStated(`Rule out ${deploy.url}`, "", deploy, both)).toBe("ruled_out");
      expect(suspectDecisionStated(`${deploy.url} was the cause`, "", deploy, both)).toBe("confirmed");
      expect(suspectDecisionStated(`${deploy.url} was the cause`, "", folded, both)).toBeNull();
    });

    it("reads a deploy whose short id is all digits", () => {
      expect(decided("deploy 4123456 was the cause", digits)).toBe("confirmed");
      // A bare number isn't a ref.
      expect(decided("4123456 was the cause", digits)).toBeNull();
    });

    it("leaves the word rollback and GitHub refs as they were", () => {
      expect(decided("The rollback is done. PR 48 was the cause", pr48)).toBe("confirmed");
      expect(decided("The rollback is done. PR 48 was the cause", rollback)).toBeNull();
      expect(decided("Rollback PR 48, it was the cause", pr48)).toBe(stated("Rollback PR 48, it was the cause", pr48));
      expect(decided("rule out commit 3f9a2c1", health)).toBe("ruled_out");
      // A Cloudflare id inside a link isn't the change named.
      expect(decided(`${config.url}0 was the cause`, config)).toBeNull();
    });
  });
});

describe("statusesStated (#53)", () => {
  it.each([
    // What testing showed on 2026-12-05: a cause stated, but no fix.
    ["Confirm PR #48 as the cause, the timeout change broke payments", ["identified"]],
    ["PR 48 was the cause", ["identified"]],
    ["Found it: the timeout change", ["identified"]],
    ["The root cause is the payment timeout", ["identified"]],
    ["Root cause: PR 48", ["identified"]],
    ["It was caused by the timeout change", ["identified"]],
    ["PR 48 broke checkout", ["identified"]],
    ["We know why: the timeout is 2s now", ["identified"]],
    ["Rolled back", ["monitoring"]],
    ["We rolled back PR 48 at 10:50", ["monitoring"]],
    ["the fix is out", ["monitoring"]],
    ["Errors stopped after the revert", ["monitoring"]],
    ["Rollback is in and we are monitoring", ["monitoring"]],
    ["Reverted PR 48, errors are back to normal", ["monitoring"]],
    ["Error rate dropped to zero", ["monitoring"]],
    ["5xx dropped back to baseline", ["monitoring"]],
    ["Mitigation is in place", ["monitoring"]],
    ["Deployed the hotfix", ["monitoring"]],
    ["Errors stopped when we reverted", ["monitoring"]],
    ["Rolled back, let me check the graphs", ["monitoring"]],
    ["Rolled back PR 48 because it caused the 5xx errors", ["identified", "monitoring"]],
    ["Move the status to identified", ["identified"]],
    ["Status: monitoring", ["monitoring"]],
    ["Can you move it to monitoring?", ["monitoring"]],
    ["Let's move to monitoring", ["monitoring"]],
    ["We should move to monitoring", ["monitoring"]],
  ])("reads %j as %j", (message, want) => {
    expect(statusesStated(message, "")).toEqual(want);
  });

  it.each([
    // What testing showed on 2026-12-05: a timing match isn't a known cause.
    "PR #48 lines up with when it started",
    "Working on a fix",
    "We're rolling back now",
    // Live on 2026-12-05, the model tried monitoring on this.
    "We are working on a fix, rolling back PR #48 now",
    "We'll roll back PR 48",
    "Let's roll back PR 48",
    "Roll back PR #48",
    "The fix should be out in 10 minutes",
    "We'll have the fix deployed by 11",
    "The fix is in progress",
    // Merged isn't running (Codex on PR #54).
    "Merged the fix, deployment is still pending",
    "The fix is merged but not deployed",
    // Fewer errors isn't recovery (Codex on PR #54).
    "Error rate dropped to 80%",
    "Errors are back to 30%",
    "Rollback in 5 minutes",
    "Checkout broke at 10:40",
    "Something broke checkout",
    "The payments page is down for everyone.",
  ])("reads no status in %j", (message) => {
    expect(statusesStated(message, "")).toEqual([]);
  });

  it.each([
    "We haven't rolled back yet",
    "Not rolled back yet",
    "The fix isn't out yet",
    "The fix is not out",
    "Errors haven't stopped",
    "PR 48 is not the cause",
    "PR 48 isn't the cause",
    "Rule out PR 48 as the cause",
    "We still don't know the cause",
    "No idea what caused it",
    "We haven't found it yet",
    "Don't move to monitoring yet",
    "The rollback didn't help",
    "Rolled back but errors are still happening",
  ])("reads no status in the negation %j", (message) => {
    expect(statusesStated(message, "")).toEqual([]);
  });

  it.each([
    "Is the fix out?",
    "Did the rollback finish",
    "Was PR 48 the cause?",
    "What caused it",
    "Should we move to monitoring?",
    "Is it fixed?",
  ])("reads no status in the question %j", (message) => {
    expect(statusesStated(message, "")).toEqual([]);
  });

  it.each([
    "Maybe PR 48 was the cause",
    "PR 48 might be the cause",
    "PR 48 could have caused it",
    "Probably the timeout change broke it",
    "I think the rollback worked",
    "Looks like errors stopped",
    "If the rollback works, move to monitoring",
    "Once the fix is out, we can move to monitoring",
    "Move to monitoring once errors stay down",
    "We're going to move to monitoring after the deploy finishes",
    "Move it to monitoring in 10 minutes",
  ])("reads no status in the hedge or condition %j", (message) => {
    expect(statusesStated(message, "")).toEqual([]);
  });

  it.each([
    ["Should I set the status to monitoring?", ["monitoring"]],
    ["Should the status be set to monitoring?", ["monitoring"]],
    ["Should I set the status to monitoring? When did the rollback take effect?", ["monitoring"]],
    ["PR #48 is confirmed. Should I set the status to identified?", ["identified"]],
    // Whether the fix took effect: a yes says it did.
    ["Is the fix out?", ["monitoring"]],
    ["Has the fix been deployed?", ["monitoring"]],
    ["Did the revert help?", ["monitoring"]],
    // Asked live on 2026-12-05 after a refused move.
    ["Is the rollback in place, and if so, when did it take effect?", ["monitoring"]],
  ])("takes yes after the Guide asked %j", (reply, want) => {
    expect(statusesStated("yes", reply)).toEqual(want);
    expect(statusesStated("Sounds good", reply)).toEqual(want);
  });

  it.each([
    ["yes", "Should I move to monitoring, or wait until errors stay down?"],
    // Asked live on 2026-12-05 after "rolling back PR #48 now": a move for later, not now.
    ["yes", "When the rollback of PR #48 takes effect, should the status be set to monitoring?"],
    ["yes", "Are you monitoring the error rate?"],
    ["yes", "Is anyone working on a fix?"],
    ["yes", "Is the fix ready?"],
    ["yes", "Is the rollback done, or still running?"],
    ["yes", "Do you know the cause?"],
    ["yes?", "Should I set the status to monitoring?"],
    ["Yes, but not yet", "Should I set the status to monitoring?"],
    // A yes on a condition, or for later, puts the move off like a request does (Codex on PR #54).
    ["Yes, after the deploy finishes", "Should I set the status to monitoring?"],
    ["Yes, once the rollback takes effect", "Should I set the status to monitoring?"],
    ["Yes, when the revert is out", "Is the rollback in place?"],
    ["Yes, we'll move it soon", "Should I set the status to identified?"],
    ["no", "Should I set the status to monitoring?"],
  ])("takes no %j after %j", (message, reply) => {
    expect(statusesStated(message, reply)).toEqual([]);
  });
});

describe("actionItemStated (#53)", () => {
  it.each([
    "Action item: add retries to the payment client",
    "Add a follow-up to raise the payment timeout",
    "Can you add an action item for an alert on checkout errors?",
    "We need an alert on checkout errors so this doesn't happen again",
    "After the incident, add a canary stage to deploys",
    "File a ticket for the timeout config",
    "Sam will fix the timeout properly next week",
    "We need a proper fix for the timeout",
  ])("reads follow-up work in %j", (message) => {
    expect(actionItemStated(message, "")).toBe(true);
  });

  it.each([
    // What testing showed on 2026-12-05: confirming a cause names no follow-up work.
    "Confirm PR #48 as the cause, the timeout change broke payments",
    "Roll back PR #48",
    "We need to roll back PR 48",
    // Live on 2026-12-05, the model added "Roll back PR 48" and "Page the payments team" from this.
    "We should roll back PR 48 and page the payments team",
    "We are working on a fix, rolling back PR #48 now",
    "PR #48 lines up with when it started",
    "No action items for now",
    "No follow-up needed",
    "Action item not needed",
    "Should we add an action item?",
    "Is there a ticket for this?",
    "Maybe a follow-up to add retries",
    "What do we need to do next?",
  ])("reads no follow-up work in %j", (message) => {
    expect(actionItemStated(message, "")).toBe(false);
  });

  it.each([
    "Should I add \"Add an alert on checkout errors\" as an action item?",
    // Asked live on 2026-12-05 after its own item was refused.
    "Should paging the payments team be added as a follow-up action item?",
  ])("takes yes after the Guide asked %j", (reply) => {
    expect(actionItemStated("yes", reply)).toBe(true);
  });

  it.each([
    ["yes", "Should I add it as an action item, or leave it for the postmortem?"],
    ["yes", "Is checkout back?"],
    ["no thanks", "Should I add that as an action item?"],
  ])("takes no %j after %j", (message, reply) => {
    expect(actionItemStated(message, reply)).toBe(false);
  });
});

describe("impactStated (#19)", () => {
  it.each([
    ["What do the metrics say right now?", ""],
    ["Check the error rate again", "Errors are still elevated. Who is running the incident?"],
    // The Guide quoting the measured impact didn't ask about it.
    ["And now?", "The measured impact so far is 71 of 390 requests failed (18.2%). Who is running the incident?"],
  ])("finds no impact in %j", (message, reply) => {
    expect(impactStated(message, reply)).toBe(false);
  });

  it.each([
    ["Put the metrics in as the impact", ""],
    ["Customers can't check out", ""],
    ["About a fifth of checkouts fail", "What's the customer impact so far?"],
  ])("finds impact in %j", (message, reply) => {
    expect(impactStated(message, reply)).toBe(true);
  });
});

describe("clockTimeStated (#19)", () => {
  // 13:52 in Chicago (CST, UTC-6).
  const at = "2026-12-06T19:52:00.000Z";

  it.each(["We resolved it at 13:52", "resolved at 1:52 pm", "closed 01:52 PM", "fixed at 13.52."])("finds the time in %j", (message) => {
    expect(clockTimeStated(message, at, "America/Chicago")).toBe(true);
  });

  it.each(["Errors have held at baseline since the rollback. Resolve the incident.", "resolve it, 113:52 is not a time", "at 13:520"])(
    "finds no time in %j",
    (message) => {
      expect(clockTimeStated(message, at, "America/Chicago")).toBe(false);
    },
  );

  it("reads a whole hour said with am or pm, in the person's zone", () => {
    expect(clockTimeStated("resolved at 2 pm", "2026-12-06T20:00:00.000Z", "America/Chicago")).toBe(true);
    expect(clockTimeStated("resolved at 2 pm", "2026-12-06T20:00:00.000Z", "UTC")).toBe(false);
    expect(clockTimeStated("anything", "not a time", "UTC")).toBe(false);
  });

  it("reads a clock time in UTC when the message names UTC", () => {
    expect(clockTimeStated("It was resolved at 19:52 UTC, please resolve", at, "America/Chicago")).toBe(true);
    expect(clockTimeStated("fixed 19:52Z", at, "America/Chicago")).toBe(true);
    expect(clockTimeStated("fixed at 19:52 GMT", at, "America/Chicago")).toBe(true);
    // Without UTC named, 19:52 is Chicago's 19:52.
    expect(clockTimeStated("fixed at 19:52", at, "America/Chicago")).toBe(false);
  });

  it("reads a time some minutes or hours before the message", () => {
    const now = new Date("2026-12-06T20:12:30.000Z");
    expect(clockTimeStated("We fixed it 20 minutes ago, please resolve the incident", at, "America/Chicago", now)).toBe(true);
    expect(clockTimeStated("recovered about 21 mins ago", at, "America/Chicago", now)).toBe(true);
    expect(clockTimeStated("fixed an hour ago", "2026-12-06T19:12:00.000Z", "America/Chicago", now)).toBe(true);
    expect(clockTimeStated("We fixed it 5 minutes ago", at, "America/Chicago", now)).toBe(false);
    // With no clock to count from, a relative time isn't read.
    expect(clockTimeStated("We fixed it 20 minutes ago", at, "America/Chicago")).toBe(false);
  });
});
