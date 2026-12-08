import { afterEach, describe, expect, it, vi } from "vitest";
import { hmacSha256Hex } from "./signatures";
import { slackEvents, slackInbound } from "./slack-inbound";

const message = {
  type: "message",
  channel: "CINCIDENT",
  user: "URESPONDER",
  ts: "1764770000.000100",
  thread_ts: "1764769999.000100",
  text: "<@UGUIDE> resolve",
};

function callback(event: Record<string, unknown>, isBot = true) {
  return {
    type: "event_callback",
    api_app_id: "AGUIDE",
    team_id: "TDEMO",
    authorizations: [{ user_id: isBot ? "UGUIDE" : "URESPONDER", is_bot: isBot }],
    event,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("Slack inbound", () => {
  it("gives both copies of a mention the same identity, command text, and reply thread", () => {
    const events = slackEvents(callback(message));
    expect(slackEvents(callback({ ...message, type: "app_mention" }))).toEqual(events);
    expect(events).toMatchObject([{
      id: "CINCIDENT:1764770000.000100",
      text: "<@UGUIDE> resolve",
      slack: { text: "resolve", mentioned: true, ts: message.ts, threadTs: "1764769999.000100", userId: "URESPONDER" },
    }]);
  });

  it("keeps mentions of other people distinct and recognizes a Guide bot post by its app id", () => {
    const events = slackEvents(callback({ ...message, text: "<@USAM> can you check?" }));
    expect(events).toMatchObject([{ self: false, slack: { text: "<@USAM> can you check?", mentioned: false } }]);

    const fromGuide = { ...message, app_id: "AGUIDE", user: undefined, subtype: "bot_message" };
    expect(slackEvents(callback(fromGuide, false))).toMatchObject([{ self: true }]);
  });

  it("retains a file share without a caption and skips message edits", () => {
    expect(slackEvents(callback({ ...message, subtype: "file_share", text: "" }))).toMatchObject([
      { text: "Shared a file in Slack.", slack: { mentioned: false } },
    ]);
    expect(slackEvents(callback({ ...message, subtype: "message_changed" }))).toEqual([]);
  });

  it("acknowledges before looking up the bot and the name when the authorization represents a user", async () => {
    const fetch = vi.fn(async (url: string | URL | Request) => {
      const address = new URL(url instanceof Request ? url.url : url);
      return address.pathname.endsWith("/auth.test")
        ? Response.json({ ok: true, user_id: "UGUIDE" })
        : Response.json({ ok: true, user: { profile: { display_name: "Sam" } } });
    });
    vi.stubGlobal("fetch", fetch);
    const body = JSON.stringify(callback(message, false));
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const secret = "test-signing-secret";
    const signature = await hmacSha256Hex(secret, `v0:${timestamp}:${body}`);
    const result = await slackInbound(secret, "test-bot-token").receive(new Request("https://guide.test/webhooks/slack", {
      method: "POST",
      headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${signature}` },
      body,
    }));

    expect(result.response.status).toBe(200);
    expect(fetch).not.toHaveBeenCalled();
    expect(await result.prepare?.(result.events)).toMatchObject([{
      author: "Sam",
      slack: { text: "resolve", mentioned: true },
    }]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
