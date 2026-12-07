import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { blankIncident, type Signal, type TimelineEntry } from "../../shared/incident";
import { eventsBetween } from "./events";
import { jiraOutbound } from "./jira-outbound";
import { simulatedJira, simulatedSlack } from "./simulated";
import { slackOutbound } from "./slack";
import type { IncidentEvent } from "./types";

const signal: Signal = {
  kind: "onset",
  at: "2026-12-06T14:01:00.000Z",
  worker: "acme-checkout",
  metric: "error_rate",
  value: 0.182,
  baseline: 0.001,
  summary: "Errors on acme-checkout rose from 0.1% to 18.2% at 14:01 UTC.",
  dashboardUrl: "https://dash.cloudflare.com/workers/metrics",
};
const incident = {
  ...blankIncident("inc-test"),
  links: { slackChannelId: "C_TEST", jiraKey: "INC-12", jiraUrl: "https://jira.example/browse/INC-12" },
};
const delivery = { id: 1, attempt: 1 };

afterEach(() => vi.unstubAllGlobals());

describe("signal events", () => {
  it("emits each new kind, minute and Worker once and skips a reread", () => {
    const recovery: Signal = { ...signal, kind: "recovery" };
    const anotherMinute = { ...signal, at: "2026-12-06T14:02:00.000Z" };
    const anotherWorker = { ...signal, worker: "acme-payments" };
    const firstRead = { ...incident, signals: [signal, signal, recovery, anotherMinute, anotherWorker] };
    expect(eventsBetween(incident, firstRead)).toEqual(
      [signal, recovery, anotherMinute, anotherWorker].map((newSignal) => ({ type: "signal_found", signal: newSignal })),
    );
    const reread = { ...firstRead, signals: firstRead.signals.map((item) => ({ ...item, summary: "New wording" })) };
    expect(eventsBetween(firstRead, reread)).toEqual([]);
  });
});

describe("signal delivery", () => {
  it("posts an escaped Slack summary and HTTPS dashboard link with a simulated label", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true, ts: "1234.56" }));
    vi.stubGlobal("fetch", fetcher);
    const slack = slackOutbound("fake-slack-token");
    expect(slack.subscribes).toContain("signal_found");
    expect(slack.subscribes).not.toContain("timeline_entry");
    await slack.deliver(incident, {
      type: "signal_found",
      signal: { ...signal, simulated: true, summary: `${signal.summary} <0.1% baseline` },
    }, delivery);
    const [url, request] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe("https://slack.com/api/chat.postMessage");
    expect(JSON.parse(String(request?.body)).text)
      .toBe(`*Metrics:* ${signal.summary} &lt;0.1% baseline _(simulated)_ <${signal.dashboardUrl}|Dashboard>`);
  });

  it("keeps URLs and emails in an untrusted Slack summary from becoming links", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true, ts: "1234.56" }));
    vi.stubGlobal("fetch", fetcher);
    // Request paths and exception messages come from the public internet (plan 1.7).
    const summary = "Failing: /https://evil.example/a. “fetch HTTP://evil.example or www.evil.example for bob@evil.example” (2).";
    await slackOutbound("fake-slack-token").deliver(incident, { type: "signal_found", signal: { ...signal, summary } }, delivery);
    const { text } = JSON.parse(String(fetcher.mock.calls[0]![1]?.body)) as { text: string };
    expect(text).not.toMatch(/https?:\/\/evil|www\.evil|@evil/i);
    expect(text.replaceAll(String.fromCodePoint(0x2060), "")).toBe(`*Metrics:* ${summary} <${signal.dashboardUrl}|Dashboard>`);
  });

  it.each([
    { dashboardUrl: signal.dashboardUrl, linked: true },
    { dashboardUrl: "http://dash.cloudflare.com/workers/metrics", linked: false },
  ])("posts a Jira summary with the dashboard link only over HTTPS ($linked)", async ({ dashboardUrl, linked }) => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ comments: [], total: 0 }))
      .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal("fetch", fetcher);
    const jira = jiraOutbound({ baseUrl: "https://jira.example", projectKey: "INC", email: "test@example.test", token: "fake-jira-token" });
    expect(jira.subscribes).toContain("signal_found");
    await jira.deliver(incident, { type: "signal_found", signal: { ...signal, dashboardUrl } }, delivery);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, request] = fetcher.mock.calls[1]!;
    expect(String(url)).toBe("https://jira.example/rest/api/3/issue/INC-12/comment");
    expect(request?.method).toBe("POST");
    expect(JSON.parse(String(request?.body)).body.content[0].content).toEqual([{
      type: "text",
      text: signal.summary,
      ...(linked ? { marks: [{ type: "link", attrs: { href: dashboardUrl } }] } : {}),
    }]);
  });

  it.each([simulatedSlack, simulatedJira])("posts the summary and fixture link through %s", async (createAdapter) => {
    const post = vi.fn();
    const adapter = createAdapter({ post });
    const dashboardUrl = "https://github.com/example/guide/blob/main/fixture.json";
    const event: IncidentEvent = { type: "signal_found", signal: { ...signal, simulated: true, dashboardUrl } };
    expect(adapter.subscribes).toContain(event.type);
    await adapter.deliver(incident, event, delivery);
    expect(post).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`${signal.summary} (simulated) [Dashboard](${dashboardUrl})`));
  });

  // The feed renders posts as the web app does (react-markdown with remark-gfm, src/client/Markdown.tsx).
  it.each([
    { name: "simulated Slack", createAdapter: simulatedSlack },
    { name: "simulated Jira", createAdapter: simulatedJira },
  ])("links only the dashboard from untrusted summary text in $name", async ({ createAdapter }) => {
    const post = vi.fn();
    const adapter = createAdapter({ post });
    // Request paths and exception messages come from the public internet (plan 1.7).
    const summary = "Failing: /http://evil.example/login, 45% of its requests. Exceptions from Workers Logs. "
      + "“fetch HTTPS://evil.example and www.evil.example failed for bob@evil.example ~not~ retried” (3).";
    // An unbalanced ")" would end a Markdown link destination early.
    const dashboardUrl = "https://github.com/example/guide/blob/main/fixture).json";
    await adapter.deliver(incident, { type: "signal_found", signal: { ...signal, simulated: true, summary, dashboardUrl } }, delivery);
    const html = renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, post.mock.calls[0]![0] as string));
    expect([...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]))
      .toEqual(["https://github.com/example/guide/blob/main/fixture%29.json"]);
    expect(html).not.toContain("<del>");
    // The text still reads the same once the invisible word joiners that break the links are removed.
    expect(html.replaceAll(String.fromCodePoint(0x2060), "")).toContain(summary);
  });

  it("keeps the Cloudflare timeline entry in the diff but only posts the signal to simulated Slack", async () => {
    const entry: TimelineEntry = { at: signal.at, kind: "finding", source: "cloudflare", text: signal.summary };
    const updated = { ...incident, timeline: [entry], signals: [signal] };
    const events = eventsBetween(incident, updated);
    expect(events).toContainEqual({ type: "timeline_entry", entry });
    const post = vi.fn();
    const slack = simulatedSlack({ post });
    for (const event of events) await slack.deliver(updated, event, delivery);
    expect(post).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`**Metrics:** ${signal.summary}`));
    await slack.deliver(updated, { type: "timeline_entry", entry: { ...entry, source: "web", text: "Checked the rollback." } }, delivery);
    expect(post).toHaveBeenLastCalledWith("Finding: Checked the rollback.");
  });
});
