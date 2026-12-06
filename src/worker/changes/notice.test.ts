import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { blankIncident, type SuspectedChange } from "../../shared/incident";
import { fallbackReason } from "../llm/change-reasons";
import { simulatedJira, simulatedSlack } from "../channels/simulated";
import { slackOutbound } from "../channels/slack";
import { changesNotice } from "./notice";

afterEach(() => vi.unstubAllGlobals());

/** The feed renders notices and posts as the web app does (react-markdown with remark-gfm, src/client/Markdown.tsx). */
function links(markdown: string): string[] {
  const html = renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, markdown));
  return [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]!);
}

const WORD_JOINER = String.fromCodePoint(0x2060);
const AUDIT_URL = "https://dash.cloudflare.com/acct/audit-log";
// A Cloudflare audit description is account text: the config change's title copies it, and the
// code-written reason (when the model's line is rejected or the call fails) repeats it.
const title = "Updated route https://x.example/login and www.x.example";
const config: SuspectedChange = {
  source: "cloudflare",
  where: "acme-checkout",
  kind: "config",
  ref: "config a1b2c3d",
  title,
  url: AUDIT_URL,
  at: "2026-12-06T13:55:00.000Z",
  score: 0.64,
  reason: fallbackReason({ repo: "acme-checkout", kind: "config", ref: "config a1b2c3d", title, description: "", url: AUDIT_URL, at: "", files: null, origin: "cloudflare" }),
  status: "suspected",
};
const incident = { ...blankIncident("inc-links"), links: { slackChannelId: "C_TEST", jiraKey: "INC-12", jiraUrl: "https://jira.example/browse/INC-12" } };

describe("change titles and reasons from outside text", () => {
  it("are code's reason with the audit text in it", () => {
    expect(config.reason).toContain("https://x.example/login");
  });

  it("link nothing in the feed notice but the change itself", () => {
    expect(links(changesNotice([config], "2026-12-06T14:00:00.000Z", "acme-checkout"))).toEqual([AUDIT_URL]);
    // A title with no https link to sit in is plain text, and links nothing either.
    const unlinked = { ...config, url: "not a url" };
    expect(links(changesNotice([unlinked], "2026-12-06T14:00:00.000Z", "acme-checkout"))).toEqual([]);
  });

  it.each([
    { name: "simulated Slack", createAdapter: simulatedSlack },
    { name: "simulated Jira", createAdapter: simulatedJira },
  ])("link nothing in $name's posts but the change itself", async ({ createAdapter }) => {
    for (const change of [config, { ...config, url: "not a url" }]) {
      const post = vi.fn();
      await createAdapter({ post }).deliver(incident, { type: "suspect_found", change }, { id: 1, attempt: 1 });
      const posted = post.mock.calls[0]![0] as string;
      expect(links(posted)).toEqual(change.url === AUDIT_URL ? [AUDIT_URL] : []);
      // The text still reads the same once the invisible word joiners are removed.
      expect(posted.replaceAll(WORD_JOINER, "")).toContain("www.x.example");
    }
  });

  it("can't become links in Slack, outside the change's own link", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ ok: true, ts: "1234.56" }));
    vi.stubGlobal("fetch", fetcher);
    const slack = slackOutbound("fake-slack-token");
    for (const change of [config, { ...config, url: "not a url" }]) {
      fetcher.mockClear();
      await slack.deliver(incident, { type: "suspect_found", change }, { id: 1, attempt: 1 });
      const { text } = JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body)) as { text: string };
      // Inside <url|label> Slack links nothing more; anywhere else, a bare URL or www. host would be.
      const outside = text.replace(/<[^>|]*\|[^>]*>/g, "");
      expect(outside).not.toMatch(/https?:\/\/x|www\.x/i);
      expect(outside.replaceAll(WORD_JOINER, "")).toContain("www.x.example");
    }
  });
});
