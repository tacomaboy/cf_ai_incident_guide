import { describe, expect, it } from "vitest";
import { roleStated, severitiesStated } from "./stated";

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
    ["commander", "The payments page is down for everyone."],
    ["commander", "Deploy rolled back"],
    ["comms", "Checkout is down, SEV2, I'm IC."],
  ] as const)("refuses %s when the message %j doesn't give it", (role, message) => {
    expect(roleStated(role, "Priya", message, "", "Priya")).toBe(false);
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

    it("calls an unnamed writer what the prompt calls them", () => {
      expect(roleStated("commander", "the reporter", "me", askIc)).toBe(true);
    });
  });
});
