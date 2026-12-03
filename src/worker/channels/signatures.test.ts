import { beforeAll, describe, expect, it } from "vitest";
import { verifySlackSignature, verifyJiraSignature, timingSafeEqual } from "./signatures";

/** Slack's v0 signature, computed here with Web Crypto directly so the test doesn't reuse the module's helper. */
async function slackSignature(secret: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${timestamp}:${body}`));
  const hex = Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
  return `v0=${hex}`;
}

describe("timingSafeEqual", () => {
  it("returns false for different lengths", () => {
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
    expect(timingSafeEqual("abcd", "abc")).toBe(false);
  });

  it("returns true for equal strings", () => {
    expect(timingSafeEqual("", "")).toBe(true);
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("a".repeat(100), "a".repeat(100))).toBe(true);
  });
});

describe("verifyJiraSignature", () => {
  const secret = "It's a Secret to Everybody";
  const body = "Hello World!";
  const correctHex = "a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9";
  const correctSignature = `sha256=${correctHex}`;

  it("validates correct signature", async () => {
    expect(await verifyJiraSignature({ body, signature: correctSignature, secret })).toBe(true);
  });

  it("rejects one hex char changed", async () => {
    const badHex = correctHex.slice(0, -1) + "0";
    expect(await verifyJiraSignature({ body, signature: `sha256=${badHex}`, secret })).toBe(false);
  });

  it("rejects wrong method", async () => {
    expect(await verifyJiraSignature({ body, signature: `sha1=${correctHex}`, secret })).toBe(false);
  });

  it("rejects null signature", async () => {
    expect(await verifyJiraSignature({ body, signature: null, secret })).toBe(false);
  });
});

describe("verifySlackSignature", () => {
  const secret = "8f742231b10e8888abcd99yyyzzz85a5";
  const timestamp = "1531420618";
  const body = "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J";
  let expected = "";
  beforeAll(async () => {
    expected = await slackSignature(secret, timestamp, body);
  });

  it("validates correct signature", async () => {
    const now = Number(timestamp) * 1000;
    expect(
      await verifySlackSignature({ body, timestamp, signature: expected, secret, now })
    ).toBe(true);
  });

  it("rejects wrong secret", async () => {
    const now = Number(timestamp) * 1000;
    expect(
      await verifySlackSignature({ body, timestamp, signature: expected, secret: "wrong", now })
    ).toBe(false);
  });

  it("rejects timestamp too old (301s)", async () => {
    const now = (Number(timestamp) + 301) * 1000;
    expect(
      await verifySlackSignature({ body, timestamp, signature: expected, secret, now })
    ).toBe(false);
  });

  it("accepts timestamp exactly 300s old", async () => {
    const now = (Number(timestamp) + 300) * 1000;
    expect(
      await verifySlackSignature({ body, timestamp, signature: expected, secret, now })
    ).toBe(true);
  });

  it("rejects null timestamp", async () => {
    expect(
      await verifySlackSignature({ body, timestamp: null, signature: expected, secret })
    ).toBe(false);
  });

  it("rejects null signature", async () => {
    expect(
      await verifySlackSignature({ body, timestamp, signature: null, secret })
    ).toBe(false);
  });

  it("rejects tampered body", async () => {
    const tamperedBody = body + "x";
    const now = Number(timestamp) * 1000;
    const badSig = await slackSignature(secret, timestamp, body);
    expect(
      await verifySlackSignature({ body: tamperedBody, timestamp, signature: badSig, secret, now })
    ).toBe(false);
  });

  it("rejects non-integer timestamp", async () => {
    expect(
      await verifySlackSignature({ body, timestamp: "abc", signature: expected, secret })
    ).toBe(false);
  });
});
