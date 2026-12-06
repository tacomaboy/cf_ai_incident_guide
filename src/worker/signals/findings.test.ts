import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";
import { blankIncident } from "../../shared/incident";
import type { Signal } from "../../shared/incident";
import {
  alreadyElevatedSummary, clock, metricsAnswer, noSpikeSummary, onsetSummary, percent,
  recoveryAdvice, recoverySummary, redactLogText, signalNotice, steadySummary,
} from "./findings";
import type { SummaryContext } from "./findings";
import type { Breakdown, ImpactResult, OnsetFound } from "./types";

const at = (minutes: number) => new Date(Date.parse("2026-12-06T22:00:00Z") + minutes * 60_000).toISOString();
const context: SummaryContext = { worker: "acme-checkout", timeZone: "America/Los_Angeles", source: "metrics", simulated: false };
const impact: ImpactResult = { from: at(1), to: at(22), failedRequests: 1240, requests: 6880, percentAffected: 18, minutes: 21 };
const onset: OnsetFound = {
  kind: "onset", at: at(1), rate: 0.1823, baselineRate: 0.001, baselineRequestsPerMin: 300, peakRate: 0.183, peakAt: at(3),
};
/** The feed's renderer (src/client/Markdown.tsx): react-markdown with remark-gfm. */
function rendered(markdown: string): { html: string; hrefs: string[] } {
  const html = renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm], children: markdown }));
  return { html, hrefs: [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]) };
}

const breakdown: Breakdown = {
  from: at(1), to: at(22),
  paths: [{ path: "/checkout", failed: 450, requests: 1000 }, { path: "/cart", failed: 14, requests: 1000 }],
  versions: [{ id: "7f3a9c1-bad", requests: 1000, failed: 450 }],
  locations: [], statuses: [],
  exceptions: [{ message: "failure for name@example.test <script>", count: 2 }], missing: ["locations"],
};

describe("metrics finding text", () => {
  it("formats zero, small and fractional percentages explicitly", () => {
    expect(percent(0)).toBe("0.0%");
    expect(percent(0.00099)).toBe("<0.1%");
    expect(percent(0.001)).toBe("0.1%");
    expect(percent(0.1823)).toBe("18.2%");
    expect(percent(1)).toBe("100.0%");
    expect(percent(NaN)).toBe("0.0%");
  });

  it("uses 24-hour local time with a zone and defaults to UTC", () => {
    expect(clock(at(1), context.timeZone)).toBe("14:01 PST");
    expect(clock(at(1), "invalid")).toBe("22:01 UTC");
    expect(clock(at(1))).toBe("22:01 UTC");
  });

  it("names the onset, rates, scope, unavailable data and updated start", () => {
    const text = onsetSummary(context, { onset, breakdown, startMoved: { from: at(5), to: at(1) } });
    for (const fragment of ["acme-checkout", "0.1% to 18.2%", "14:01 PST", "14:22 PST", "Workers metrics",
      "/checkout, 45%", "97% of failures", "Version 7f3a9c1", "100% of failures", "14:05 PST to 14:01 PST",
      "locations", "from Workers Logs", "[redacted]", "<script>"]) {
      expect(text).toContain(fragment);
    }
    expect(text).not.toContain("name@example.test");
  });

  it("words the scope as whole sentences, open-ended while errors are still elevated", () => {
    const text = onsetSummary(context, { onset, breakdown });
    expect(text).toContain(
      "Elevated since 14:01 PST (read through 14:22 PST). Failing path: /checkout, 45% of its requests (97% of failures). " +
        "Version 7f3a9c1 carries 100% of failures. Top exception (from Workers Logs): “failure for [redacted] <script>”, 2 times.",
    );
    // The end of the read isn't the end of the failures.
    expect(text).not.toContain("Failures from");
    expect(text).not.toMatch(/\. [a-z]/);
  });

  it("dates the window from the onset, and says where the breakdown's read began when that differs", () => {
    // Only Workers Logs saw the 5xx, so the breakdown covers the whole read, from two hours before.
    const wide = { ...breakdown, from: at(-120) };
    expect(onsetSummary(context, { onset, breakdown: wide })).toContain(
      "Elevated since 14:01 PST (read through 14:22 PST). The breakdown covers 12:00 PST to 14:22 PST. Failing path: /checkout",
    );
    expect(onsetSummary(context, { onset, breakdown: wide, recoveredAt: at(15) })).toContain(
      "Failures from 14:01 PST to 14:15 PST. The breakdown covers 12:00 PST to 14:22 PST. Failing path: /checkout",
    );
  });

  it("closes the window at a recovery the same read found, and says the breakdown runs past it", () => {
    // The shares count the healthy minutes after the recovery too: the text says so.
    const text = onsetSummary(context, { onset, breakdown, recoveredAt: at(15) });
    expect(text).toContain("Failures from 14:01 PST to 14:15 PST. The breakdown covers 14:01 PST to 14:22 PST. Failing path: /checkout");
    expect(text).not.toContain("read through");
    // A breakdown over exactly the failures' window needs no second range.
    const exact = onsetSummary(context, { onset, breakdown: { ...breakdown, to: at(15) }, recoveredAt: at(15) });
    expect(exact).toContain("Failures from 14:01 PST to 14:15 PST. Failing path: /checkout");
  });

  it("lists up to three exceptions in one sentence", () => {
    const exceptions = [{ message: "timeout", count: 12 }, { message: "reset", count: 1 }];
    expect(onsetSummary(context, { onset, breakdown: { ...breakdown, exceptions } })).toContain(
      "Top exceptions (from Workers Logs): “timeout”, 12 times; “reset”, once.",
    );
  });

  it("names everything the parsers can report missing in words, once each", () => {
    // Every MissingPart that graphql.ts and telemetry.ts produce; both can report statuses.
    const missing = ["versions", "locations", "statuses", "latency", "wall time", "paths", "statuses", "exceptions"];
    expect(onsetSummary(context, { onset, breakdown: { ...breakdown, missing } })).toContain(
      "Unavailable: Worker versions, locations, status breakdown, CPU time, wall time, request paths, exception messages.",
    );
  });

  it("stores exception text unescaped, since Slack, Jira, the web app and the feed each escape it", () => {
    const text = onsetSummary(context, {
      onset, breakdown: { ...breakdown, exceptions: [{ message: "Unexpected token < in JSON & more", count: 1 }] },
    });
    expect(text).toContain("“Unexpected token < in JSON & more”, once");
    expect(text).not.toMatch(/&(?:lt|gt|amp);/);
    expect(rendered(signalNotice({
      kind: "onset", at: at(1), metric: "error rate", baseline: 0, value: 0.1, summary: text, dashboardUrl: "https://example.test/m",
    })).html).toContain("“Unexpected token &lt; in JSON &amp; more”, once");
  });

  it("reports how much earlier the stated start was and attributes Logs fallback", () => {
    const text = onsetSummary({ ...context, source: "logs", simulated: true }, { onset, breakdown, statedStart: at(-2) });
    expect(text).toContain("3 min earlier");
    expect(text).toContain("13:58 PST");
    expect(text).toContain("Workers Logs, simulated");
  });

  it("reports recovery, peak, impact, rollback and relevant suggestion", () => {
    const input = {
      recoveredAt: at(22), baselineRate: 0.001, peakRate: 0.182, peakAt: at(3), impact,
      rollback: { at: at(20), versionId: "good", versionNumber: 41 },
    };
    const finding = recoverySummary(context, input);
    for (const fragment of ["0.1%", "14:22 PST", "18.2% at 14:03 PST", "1,240 of 6,880", "18.0%", "21 min", "14:20 PST", "version 41"]) {
      expect(finding).toContain(fragment);
    }
    // The finding itself suggests nothing: the timeline and the postmortem keep it as it is.
    expect(finding).not.toMatch(/Resolve|Monitoring/);
    expect(recoveryAdvice("monitoring")).toBe("Resolve once you're sure it holds.");
    for (const status of ["investigating", "identified"] as const) {
      expect(recoveryAdvice(status)).toBe("If a fix or rollback is in place, say so and the status moves to Monitoring.");
    }
    expect(recoveryAdvice("resolved")).toBe("");
  });

  it("states the baseline, highest minute, and already-elevated window start", () => {
    const flat = noSpikeSummary(context, { kind: "no_spike", baselineRate: 0.001, peakRate: 0.01, peakAt: at(3) }, impact);
    expect(flat).toContain("Baseline 0.1%. Highest minute was 1.0% at 14:03 PST.");
    expect(alreadyElevatedSummary(context, { kind: "already_elevated", at: at(1), rate: 0.03 })).toContain(
      "already elevated at 14:01 PST, the earliest minute read",
    );
    expect(steadySummary(context, { recoveredAt: at(22), minutes: 30, currentRate: 0.001, baselineRate: 0.001, impact }))
      .toContain("30 min since 14:22 PST");
  });

  it("answers from recorded numbers and timestamps", () => {
    const incident = blankIncident("test", new Date(at(0)));
    expect(metricsAnswer(incident)).toContain("haven't been checked");
    const answer = metricsAnswer({
      ...incident, timeZone: context.timeZone,
      metrics: {
        status: "done", at: at(25), detail: "Read complete.", checks: 1, phase: "recovered",
        worker: context.worker, source: "metrics", onset: at(1), recoveredAt: at(22),
        currentRate: 0.001, baselineRate: 0.001, peakRate: 0.182, peakAt: at(3),
      },
    });
    for (const fragment of ["Errors recovered", "14:25 PST", "14:01 PST", "14:22 PST", "0.1%", "18.2% at 14:03 PST"]) {
      expect(answer).toContain(fragment);
    }
  });
});

describe("untrusted findings", () => {
  it("escapes summaries and labels, and only turns HTTPS destinations into links", () => {
    const signal: Signal = {
      kind: "onset", at: at(1), metric: "error rate", baseline: 0, value: 0.1,
      summary: "Error *here* <script> [click](http://example.test)",
      dashboardUrl: "https://example.test/metrics",
      links: [
        { label: "Logs [detail]", url: "https://example.test/logs/(current)" },
        { label: "Invalid", url: "javascript:alert(0)" },
      ],
    };
    const notice = signalNotice(signal);
    expect(notice).toContain(String.raw`\*here\* \<script\> \[click\]\(http:`);
    expect(notice).toContain("[Metrics](https://example.test/metrics)");
    expect(notice).toContain(String.raw`[Logs \[detail\]](https://example.test/logs/%28current%29)`);
    expect(notice).not.toContain("javascript:");
    expect(signalNotice({ ...signal, simulated: true })).toContain(String.raw`Metrics \(simulated\)`);
    expect(rendered(notice).hrefs).toEqual(["https://example.test/metrics", "https://example.test/logs/%28current%29"]);
  });

  it("leaves no URL, email or entity in the summary for the feed's renderer to turn into a link", () => {
    // Request paths and exception messages come from Workers Logs, so anyone can put text in them.
    const summary = "Failing: /https://evil.example/a, 9% (2). “go to HTTP://evil.example or www.evil.example, " +
      "mail bob@evil.example, 1https://evil.example” /https&colon;//evil.example &#104;ttps://evil.example";
    const notice = signalNotice({
      kind: "onset", at: at(1), metric: "error rate", baseline: 0, value: 0.1, summary, dashboardUrl: "https://example.test/m",
    });
    const { html, hrefs } = rendered(notice);
    expect(hrefs).toEqual(["https://example.test/m"]);
    expect(html.replaceAll("\u2060", "")).toContain("go to HTTP://evil.example or www.evil.example, mail bob@evil.example");
    expect(html).toContain("/https&amp;colon;//evil.example &amp;#104;ttps://evil.example");
  });

  it("redacts log identifiers, normalizes line breaks and caps the excerpt", () => {
    const raw = "a+b@example.test 192.0.2.1 [2001:db8::1]:443 ::ffff:192.0.2.1 fe80::1%eth0 " +
      "ed9e99b2-5ecd-4a2e-ae82-b844c2ae0f93 12345678\nerror";
    const text = redactLogText(raw);
    expect(text.match(/\[redacted\]/g)).toHaveLength(7);
    expect(text).not.toMatch(/example|192\.0\.2|db8|eth0|ed9e99b2|12345678|\n/);
    expect(redactLogText(text)).toBe(text);
    expect(redactLogText("x".repeat(200))).toHaveLength(120);
    // Request paths go through it too, and keep the segments around an address.
    expect(redactLogText("/users/ann.lee+x@example.test/orders")).toBe("/users/[redacted]/orders");
  });

  it("redacts tokens, keys, card numbers and percent-encoded emails in exception text", () => {
    expect(redactLogText("bad token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.abcDEF here")).toBe("bad token [redacted] here");
    expect(redactLogText("GET /api/charge?key=sk_live_51HxAbCdEfGh failed")).toBe("GET /api/charge?key=[redacted] failed");
    expect(redactLogText("Authorization: Bearer abc.DEF-ghi_jkl rejected")).toBe("Authorization: [redacted] rejected");
    expect(redactLogText("reset /reset/3fa9c1e2b7d84a6f9e0c5b1a2d3e4f5a expired")).toBe("reset /reset/[redacted] expired");
    expect(redactLogText("link Zx81kQpLm2RtY7vW9nB4 used")).toBe("link [redacted] used");
    expect(redactLogText("card 4111 1111 1111 1111 declined")).toBe("card [redacted] declined");
    expect(redactLogText("card 4111-1111-1111-1111 declined")).toBe("card [redacted] declined");
    expect(redactLogText("no user /api/users/jason.diaz%40example.com/orders")).toBe("no user /api/users/[redacted]/orders");
    // Words, clock times and short numbers stay readable.
    expect(redactLogText("TypeError: Cannot read properties of undefined at 14:01, code 503"))
      .toBe("TypeError: Cannot read properties of undefined at 14:01, code 503");
  });

  it("redacts an IPv6 address printed with a port or glued to a hex word", () => {
    // Node prints connection errors as `${address}:${port}`, without brackets.
    expect(redactLogText("connect ECONNREFUSED 2606:4700:3031:1:2:3:4:5:443")).toBe("connect ECONNREFUSED [redacted]");
    expect(redactLogText("IPv4 mapped ::ffff:10.0.0.1:443 refused")).toBe("IPv4 mapped [redacted] refused");
    expect(redactLogText("req cafebabe1:2001:db8::1 failed")).toBe("req [redacted] failed");
    expect(redactLogText("at 14:01:22.123 and 12:30 timeout")).toBe("at 14:01:22.123 and 12:30 timeout");
  });
});
