import { describe, expect, it } from "vitest";
import type { SuspectedChange } from "../../shared/incident";
import {
  actionItemStated,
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
    ["Checkout is down, SEV2, I'm IC.", ["SEV2"]],
    ["sev 1, all hands", ["SEV1"]],
    ["severity two", ["SEV2"]],
    ["it's a sev-two", ["SEV2"]],
    ["Treat it as P1", ["SEV1"]],
    ["Sev3 for now", ["SEV3"]],
  ])("reads the severity in %j", (message, want) => {
    expect(severitiesStated(message, "")).toEqual(want);
  });

  it.each([
    "The payments page is down for everyone.",
    "SEV12 is not a thing, p2p is fine",
  ])("finds none in %j", (message) => {
    expect(severitiesStated(message, "")).toEqual([]);
  });

  it.each([
    ["Not a SEV1", []],
    ["don't set SEV1 yet", []],
    ["It isn\u2019t a sev 1, more like sev 2", ["SEV2"]],
    ["I don't think it's a SEV1", []],
    ["not SEV1 but SEV2", ["SEV2"]],
    ["SEV1, not SEV2", ["SEV1"]],
    ["No, SEV2", ["SEV2"]],
    ["not a P1", []],
  ])("leaves out negated severities in %j", (message, want) => {
    expect(severitiesStated(message, "")).toEqual(want);
  });

  it.each(["yes", "Yes, set it", "Sounds good", "Right.", "that's correct"])(
    "takes the Guide's suggestion when the reply %j agrees",
    (message) => {
      expect(severitiesStated(message, suggestion)).toEqual(["SEV1"]);
    },
  );

  it.each(["No, it's only some users", "Right now checkout is down too", "Logins are failing as well"])(
    "doesn't take the suggestion from %j",
    (message) => {
      expect(severitiesStated(message, suggestion)).toEqual([]);
    },
  );

  it.each([
    ["Is this a SEV1?", []],
    ["Should we call it sev 2?", []],
    ["SEV1? No, let's call it SEV2.", ["SEV2"]],
  ])("leaves out severities the message only asks about in %j", (message, want) => {
    expect(severitiesStated(message, "")).toEqual(want);
  });

  it("still takes a suggestion the Guide phrased as a question", () => {
    expect(severitiesStated("yes", "Every customer is affected. Should I set SEV1?")).toEqual(["SEV1"]);
  });

  it("prefers what the message says over the suggestion", () => {
    expect(severitiesStated("Make it SEV2 instead", suggestion)).toEqual(["SEV2"]);
  });

  it("takes only the suggestion the Guide made, not one it ruled out", () => {
    expect(severitiesStated("yes", "I'd call this SEV2, not SEV1: half of searches fail.")).toEqual(["SEV2"]);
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
  ])("reads %j as confirming", (message, change) => {
    expect(stated(message, change)).toBe("confirmed");
  });

  it.each([
    ["put PR 48 back on the list", pr48],
    ["reopen commit 3f9a2c1", health],
    ["PR 48 isn't ruled out yet", pr48],
    ["3f9a2c1 is still a suspect", health],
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
  ])("reads no decision about PR 48 in %j", (message) => {
    expect(stated(message, pr48)).toBeNull();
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
  });

  it("takes a later sentence over an earlier one", () => {
    expect(stated("PR 48 isn't it. Actually PR 48 was the cause.", pr48)).toBe("confirmed");
  });

  it("takes yes after the Guide asked to confirm or rule out one change", () => {
    const askConfirm = "PR #48 lowered the payment provider timeout 2 min before the start. Should I confirm it as a cause?";
    expect(stated("yes", pr48, askConfirm)).toBe("confirmed");
    expect(stated("Yes, go ahead", pr48, askConfirm)).toBe("confirmed");
    expect(stated("yes", health, askConfirm)).toBeNull();
    expect(stated("yes", health, "Commit 3f9a2c1 only touched /health. Want me to rule it out?")).toBe("ruled_out");
    expect(stated("yes", pr48, "Was PR #48 the cause?")).toBe("confirmed");
  });

  it("takes no yes after an unrelated or open question", () => {
    expect(stated("yes", pr48, "Who is running the incident?")).toBeNull();
    expect(stated("yes", pr48, "PR #48 landed 2 min before the start. Does that line up with what you see?")).toBeNull();
    expect(stated("yes", pr48, "Should I confirm PR #48 as a cause, or rule it out?")).toBeNull();
    expect(stated("yes", pr48, "Should I confirm PR #48 or commit 3f9a2c1 as the cause?")).toBeNull();
    expect(stated("yes, I'm not sure", pr48, "Should I confirm PR #48 as a cause?")).toBeNull();
    expect(stated("maybe", pr48, "Should I confirm PR #48 as a cause?")).toBeNull();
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
