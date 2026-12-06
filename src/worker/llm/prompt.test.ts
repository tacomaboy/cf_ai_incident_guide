import { describe, expect, it } from "vitest";
import { blankIncident, type SuspectedChange } from "../../shared/incident";
import { incidentPromptContext } from "./prompt";

describe("incidentPromptContext", () => {
  const incident = blankIncident("inc", new Date("2026-12-05T10:00:00Z"));
  const change = (where: string, ref: string, url: string, extra: Partial<SuspectedChange> = {}): SuspectedChange => ({
    source: "github",
    where,
    kind: "pr",
    ref,
    title: `A change in ${where}`,
    url,
    at: "2026-12-05T09:58:00Z",
    score: 0.5,
    reason: "",
    status: "suspected",
    ...extra,
  });
  const refsShown = (suspectedChanges: SuspectedChange[]) => {
    const context = incidentPromptContext({ ...incident, suspectedChanges }, new Date("2026-12-05T10:05:00Z"), "UTC");
    const record = JSON.parse(context.slice(context.indexOf("{"))) as { changesWorthALook: { ref: string }[] };
    return record.changesWorthALook.map((shown) => shown.ref);
  };

  it("names the repository only for refs two changes share", () => {
    const checkout48 = change("acme/checkout", "PR #48", "https://github.com/acme/checkout/pull/48", { score: 0.9 });
    const platform48 = change("acme/platform", "PR #48", "https://github.com/acme/platform/pull/48", { score: 0.8 });
    const commit = change("acme/checkout", "commit 3f9a2c1", "https://github.com/acme/checkout/commit/3f9a2c1", { kind: "commit" });
    expect(refsShown([checkout48, platform48, commit])).toEqual(["acme/checkout PR #48", "acme/platform PR #48", "commit 3f9a2c1"]);
    expect(refsShown([checkout48, commit])).toEqual(["PR #48", "commit 3f9a2c1"]);
  });

  it("counts a change left out of the prompt, since mark_suspect looks in the whole list", () => {
    const checkout48 = change("acme/checkout", "PR #48", "https://github.com/acme/checkout/pull/48");
    const outdated = change("acme/platform", "PR #48", "https://github.com/acme/platform/pull/48", { outdated: true });
    expect(refsShown([checkout48, outdated])).toEqual(["acme/checkout PR #48"]);
  });
});
