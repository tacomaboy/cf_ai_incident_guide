import { describe, expect, it } from "vitest";
import { slackMarkdown } from "./slack";
import { slackReply } from "./slack-reply";

describe("Slack hold replies", () => {
  it("drops whole summaries from the end when escaping makes the reply too long", () => {
    const answer = "x".repeat(1200);
    const held = ["First", "Second", "Third"].map((name) => ({
      id: name,
      summary: `${name} summary ${"<".repeat(150)} ${name} end`,
    }));

    const { text, holdIds } = slackReply(answer, held, new Set(), true);

    expect(holdIds).toEqual(["First", "Second"]);
    expect(text).toContain("First end");
    expect(text).toContain("Second end");
    expect(text).not.toContain("third summary");
    expect(text).toContain("1 more change is waiting on the incident page.");
    expect(slackMarkdown(text).length).toBeLessThanOrEqual(3000);
  });

  it("keeps the incident-page notice when escaped answer text alone exceeds Slack's limit", () => {
    const answer = "&".repeat(1200);
    const held = [{ id: "one", summary: "Set the severity to SEV2" }];

    const { text, holdIds } = slackReply(answer, held, new Set(), true);

    expect(holdIds).toEqual([]);
    expect(text).toContain("…\n\n1 more change is waiting on the incident page.");
    expect(text).not.toContain("@Incident Guide confirm");
    expect(slackMarkdown(text).length).toBeLessThanOrEqual(3000);
  });
});
