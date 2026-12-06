import { describe, expect, it } from "vitest";
import { blankIncident, type Incident, type SuspectedChange } from "../../shared/incident";
import { assemblePostmortem, responseTimes } from "./postmortem-doc";

const START = new Date("2026-12-05T10:00:00Z");

function change(ref: string, fields: Partial<SuspectedChange> = {}): SuspectedChange {
  return {
    source: "github", where: "acme/checkout", kind: "deploy", ref, title: `Title ${ref}`,
    url: `https://github.com/acme/checkout/pull/${ref.replace(/\D/g, "")}`, at: "2026-12-05T09:58:00.000Z",
    score: 0.5, reason: "Touches the client.", status: "suspected", ...fields,
  };
}

function doc(changes: SuspectedChange[], fields: Partial<Incident> = {}): string {
  const incident: Incident = { ...blankIncident("inc", START), timeZone: "UTC", suspectedChanges: changes, ...fields };
  return assemblePostmortem(incident, responseTimes(incident), "## Summary\nText.", []);
}

describe("postmortem changes section", () => {
  it("lists confirmed causes first, then by score, with verdicts and who decided", () => {
    const text = doc([
      change("PR #1", { score: 0.9 }),
      change("PR #2", { status: "ruled_out", decidedBy: "Ana", score: 0.8 }),
      change("PR #3", { status: "confirmed", decidedBy: "Sam", simulated: true, score: 0.1 }),
    ]);
    const rows = text.split("## Changes looked at")[1]!.split("## Timeline")[0]!.trim().split("\n").slice(2);
    expect(rows).toEqual([
      "| [PR #3 Title PR #3](https://github.com/acme/checkout/pull/3) | acme/checkout | 2026-12-05 09:58 UTC | Confirmed cause (Sam) · simulated |",
      "| [PR #1 Title PR #1](https://github.com/acme/checkout/pull/1) | acme/checkout | 2026-12-05 09:58 UTC | Not checked |",
      "| [PR #2 Title PR #2](https://github.com/acme/checkout/pull/2) | acme/checkout | 2026-12-05 09:58 UTC | Ruled out (Ana) |",
    ]);
  });

  it("escapes titles, links only GitHub urls and skips outdated leads", () => {
    const text = doc([
      change("PR #1", { title: "a | b [x](http://evil)", url: "https://evil.example/x" }),
      change("PR #2", { outdated: true }),
    ]);
    expect(text).toContain(String.raw`| PR #1 a \| b \[x\]\(http://evil\) |`);
    expect(text).not.toContain("evil.example");
    expect(text).not.toContain("PR #2");
  });

  it("leaves the section out when there is nothing to list", () => {
    expect(doc([])).not.toContain("Changes looked at");
    expect(doc([change("PR #2", { outdated: true })])).not.toContain("Changes looked at");
  });

  it("adds a timeline row for each confirmed cause, in time order", () => {
    const text = doc(
      [change("PR #3", { status: "confirmed", at: "2026-12-05T09:50:00.000Z" }), change("PR #1")],
      { timeline: [{ at: "2026-12-05T10:00:00.000Z", kind: "detection", text: "Alert fired", source: "web" }] },
    );
    const timeline = text.split("## Timeline")[1]!.split("## Action items")[0]!;
    expect(timeline.indexOf("PR #3 deployed: Title PR")).toBeGreaterThan(-1);
    expect(timeline.indexOf("(confirmed as a cause)")).toBeLessThan(timeline.indexOf("Alert fired"));
    expect(timeline).not.toContain("PR #1 deployed");
  });

  it("escapes a confirmed cause's title in its timeline row", () => {
    const text = doc([
      change("PR #3", { status: "confirmed", title: "Raise timeout, see [runbook](https://attacker.example/sso) | *now*" }),
    ]);
    const timeline = text.split("## Timeline")[1]!.split("## Action items")[0]!;
    expect(timeline).toContain(
      String.raw`| PR #3 deployed: Raise timeout, see \[runbook\]\(https://attacker.example/sso\) \| \*now\* (confirmed as a cause) | github |`,
    );
    expect(timeline).not.toContain("[runbook](");
  });
});
