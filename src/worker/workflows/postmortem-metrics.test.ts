import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";
import { blankIncident, type ImpactMetrics, type Incident, type MetricsCheck, type SuspectedChange } from "../../shared/incident";
import { SIMULATED_FIXTURE_URL } from "../signals/links";
import { assemblePostmortem, responseTimes } from "./postmortem-doc";

const start = "2026-12-06T14:01:00.000Z";
const recovery = "2026-12-06T14:22:00.000Z";
const incident: Incident = {
  ...blankIncident("inc-test", new Date(start)),
  number: 12,
  title: "Checkout errors",
  timeZone: "America/Los_Angeles",
  status: "resolved",
  detectedAt: "2026-12-06T14:05:00.000Z",
  mitigatedAt: "2026-12-06T14:20:00.000Z",
  resolvedAt: "2026-12-06T14:30:00.000Z",
};
const metrics: MetricsCheck = {
  status: "done", at: recovery, detail: "Back at baseline", checks: 2, source: "metrics", onset: start, recoveredAt: recovery,
};
const impact: ImpactMetrics = {
  failedRequests: 1240, requests: 6880, percentAffected: 18, minutes: 21, from: start, to: recovery,
  worker: "acme-checkout", source: "logs", sampled: true, simulated: true,
};

function document(fields: Partial<Incident> = {}): string {
  const record = { ...incident, ...fields };
  return assemblePostmortem(record, responseTimes(record), "## Summary\nCheckout failed.", []);
}

describe("Cloudflare data in postmortems", () => {
  it("uses the recorded start and metric recovery with their sources and computed durations", () => {
    const record = { ...incident, metrics, detectedAt: start };
    expect(responseTimes(record)).toMatchObject({
      onset: start, onsetSource: "metrics", onsetKnown: true, mitigated: recovery, mitigatedSource: "metrics",
      minutesToDetect: 0, minutesToMitigate: 21, minutesTotal: 29,
    });
    const text = document(record);
    expect(text).toContain("| Onset | 2026-12-06 06:01 PST (from Cloudflare metrics) | |");
    expect(text).toContain("| Mitigated | 2026-12-06 06:22 PST (from Cloudflare metrics) | 21 min |");
  });

  it("names a simulated read as simulated in the onset and mitigation notes", () => {
    const text = document({ metrics: { ...metrics, simulated: true }, detectedAt: start });
    expect(text).toContain("| Onset | 2026-12-06 06:01 PST (from simulated Cloudflare metrics) | |");
    expect(text).toContain("| Mitigated | 2026-12-06 06:22 PST (from simulated Cloudflare metrics) | 21 min |");
    expect(document({ metrics: { ...metrics, source: "logs", simulated: true } })).toContain("06:22 PST (from simulated Workers Logs)");
  });

  it("keeps an earlier reported start and falls back to the stated or resolved time", () => {
    const read = { ...metrics, onset: "2026-12-06T14:06:00.000Z", recoveredAt: undefined };
    const record = { ...incident, metrics: read, detectedAt: start };
    expect(responseTimes(record)).toMatchObject({
      onset: start, onsetSource: "reported", onsetKnown: true, mitigated: incident.mitigatedAt, mitigatedSource: "stated",
    });
    expect(document(record)).toContain("| Onset | 2026-12-06 06:01 PST (reported) | |");
    expect(document(record)).toContain("| Mitigated | 2026-12-06 06:20 PST (stated) | 19 min |");
    const resolvedOnly = { ...record, mitigatedAt: undefined };
    expect(responseTimes(resolvedOnly)).toMatchObject({ mitigated: incident.resolvedAt, mitigatedSource: "resolved" });
    expect(document(resolvedOnly)).toContain("| Mitigated | 2026-12-06 06:30 PST (when resolved) | 29 min |");
  });

  it("writes the measured impact with exact numbers, the local window and source", () => {
    const text = document({ metrics: { ...metrics, source: "logs" }, impactMetrics: impact });
    expect(text).toContain("## Impact (from Cloudflare metrics)\n\n1,240 of 6,880 requests failed (18.0%) over 21 min.");
    expect(text).toContain("Worker acme-checkout · 2026-12-06 06:01 PST to 2026-12-06 06:22 PST · Workers Logs · simulated · sampled");
    expect(text).toContain("06:22 PST (from Workers Logs)");
  });

  it("says Not measured if the Cloudflare check supplied no impact", () => {
    expect(document({ metrics })).toContain("## Impact (from Cloudflare metrics)\n\nNot measured\n");
  });

  it("keeps the legacy Markdown when the Cloudflare check was skipped and read nothing", () => {
    const skipped: MetricsCheck = { status: "skipped", at: start, detail: "No Worker is mapped to payments", checks: 0 };
    expect(document({ metrics: skipped })).toBe(document());
    expect(document({ metrics: { ...skipped, status: "failed" } })).toContain("## Impact (from Cloudflare metrics)\n\nNot measured\n");
  });

  it("keeps the full legacy Markdown for a record without Cloudflare metrics", () => {
    expect(document()).toBe(`# INC-12: Checkout errors (postmortem draft)

*Blameless draft written by Incident Guide from the incident record. Review before sharing.*

**Severity:** not set · **Status:** resolved

## Response times

| Moment | Time | Since onset |
|---|---|---|
| Onset | 2026-12-06 06:01 PST | |
| Detected | 2026-12-06 06:05 PST | 4 min |
| Mitigated | 2026-12-06 06:20 PST | 19 min |
| Resolved | 2026-12-06 06:30 PST | 29 min |

Time to detect: **4 min** · Time to mitigate: **19 min**

## Summary
Checkout failed.

## Timeline

No timeline entries were recorded.

## Action items

No action items yet.
`);
  });

  it("links the Cloudflare dashboard and the simulation fixture in the changes table", () => {
    const deploy: SuspectedChange = {
      source: "cloudflare", where: "acme-checkout", kind: "deploy", ref: "deploy abc1234", title: "Deployed version 42",
      url: "https://dash.cloudflare.com/workers/deployments#example", at: start, score: 1, reason: "Deployed at onset", status: "suspected",
    };
    const simulated: SuspectedChange = { ...deploy, url: SIMULATED_FIXTURE_URL, simulated: true };
    const text = document({ suspectedChanges: [deploy, simulated] });
    expect(text).toContain(`[deploy abc1234 Deployed version 42](${deploy.url})`);
    expect(text).toContain(`[deploy abc1234 Deployed version 42](${SIMULATED_FIXTURE_URL})`);
  });

  it("keeps a Cloudflare finding's log text from becoming a link or an image", () => {
    // Exception messages and request paths come from Workers Logs: anyone can put text in them.
    const text = "Errors on acme-checkout rose. Failing path: /go/https://x.example, 40% of its requests. " +
      "Top exception (from Workers Logs): “Invalid redirect [a](https://x.example) ![i](https://x.example/p.png) | www.x.example”, once.";
    const record = { ...incident, timeline: [{ at: start, kind: "finding" as const, source: "cloudflare" as const, text }] };
    const markdown = assemblePostmortem(record, responseTimes(record), "## Summary\nCheckout failed.", []);
    // As the Record tab renders it (src/client/Markdown.tsx: react-markdown with remark-gfm).
    const html = renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm], children: markdown }));
    expect(html).not.toMatch(/<a |<img /);
    expect(html.replaceAll("⁠", "")).toContain("[a](https://x.example) ![i](https://x.example/p.png) | www.x.example");
    // Still one table row.
    expect(markdown.split("\n").filter((line) => line.includes("Errors on acme-checkout"))).toHaveLength(1);
    expect(html).toContain("<td>cloudflare</td>");
  });

  it("percent-encodes parentheses so an unbalanced one can't end the link early", () => {
    // Git allows ")" in a tag name, and GitHub's release url keeps it as it is.
    const release: SuspectedChange = {
      source: "github", where: "acme/checkout", kind: "release", ref: "v1)", title: "Release",
      url: "https://github.com/acme/checkout/releases/tag/v1)", at: start, score: 1, reason: "Released", status: "suspected",
    };
    expect(document({ suspectedChanges: [release] }))
      .toContain("[v1\\) Release](https://github.com/acme/checkout/releases/tag/v1%29)");
  });
});
