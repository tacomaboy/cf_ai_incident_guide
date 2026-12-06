import { afterEach, describe, expect, it, vi } from "vitest";
import type { Incident } from "../../shared/incident";
import { metricsInputs, metricsPlan, parseWorkers, tokenProblem } from "./config";
import type { LiveCloudflareTarget } from "./types";

const WORKSPACE = "test-workspace";
const ACCOUNT = "a".repeat(32);
const TOKEN = "fake-read-token";
const env = (settings: Record<string, string>) => settings as unknown as Env;
const live = {
  CHANNELS_WORKSPACE: WORKSPACE,
  CLOUDFLARE_READ_ACCOUNT_ID: ACCOUNT,
  CLOUDFLARE_READ_TOKEN: TOKEN,
  CLOUDFLARE_WORKERS: "checkout=acme-checkout; Payments API=acme-payments",
};
const checkout = { service: "checkout", workspace: WORKSPACE };
const simulated = { source: "simulated", service: "checkout", worker: "acme-checkout" } as const;
const target: LiveCloudflareTarget = {
  source: "cloudflare",
  service: "checkout",
  worker: "acme-checkout",
  accountId: ACCOUNT,
  token: TOKEN,
};

afterEach(() => vi.restoreAllMocks());

describe("metricsPlan", () => {
  it("waits for the affected service", () => {
    expect(metricsPlan(env(live), { workspace: WORKSPACE })).toEqual({ skip: "Waiting for the affected service" });
  });

  it("chooses live settings for a mapped service in the configured workspace", () => {
    const setup = env({
      ...live,
      CLOUDFLARE_READ_ACCOUNT_ID: ` ${ACCOUNT.toUpperCase()} `,
      CLOUDFLARE_READ_TOKEN: ` ${TOKEN} `,
      SIMULATED_CHANNELS: "cloudflare",
    });
    expect(metricsPlan(setup, checkout)).toEqual(target);
    expect(metricsPlan(setup, { ...checkout, service: "Payments_API" })).toEqual({
      ...target, service: "payments-api", worker: "acme-payments",
    });
  });

  it("skips an unmapped live service even when simulation is enabled", () => {
    const setup = env({ ...live, CLOUDFLARE_WORKERS: "", SIMULATED_CHANNELS: "cloudflare" });
    expect(metricsPlan(setup, checkout)).toEqual({ skip: "No Worker is mapped to checkout" });
  });

  it("reports a bad account only in the live workspace", () => {
    const setup = env({ ...live, CLOUDFLARE_READ_ACCOUNT_ID: "invalid", SIMULATED_CHANNELS: "cloudflare" });
    expect(metricsPlan(setup, checkout)).toEqual({ skip: "CLOUDFLARE_READ_ACCOUNT_ID isn't a 32-character account id" });
    expect(metricsPlan(setup, { ...checkout, workspace: "public" })).toEqual(simulated);
  });

  it("uses simulated checkout for public workspaces", () => {
    const setup = env({ ...live, SIMULATED_CHANNELS: "slack, cloudflare" });
    expect(metricsPlan(setup, { ...checkout, workspace: "public" })).toEqual(simulated);
    expect(metricsPlan(setup, { service: "checkout" })).toEqual(simulated);
  });

  it.each(["CLOUDFLARE_READ_ACCOUNT_ID", "CLOUDFLARE_READ_TOKEN", "CHANNELS_WORKSPACE"])(
    "uses simulation when %s is missing",
    (setting) => {
      const setup: Record<string, string> = { ...live };
      delete setup[setting];
      expect(metricsPlan(env({ ...setup, SIMULATED_CHANNELS: "cloudflare" }), checkout)).toEqual(simulated);
      expect(metricsPlan(env(setup), checkout)).toEqual({ skip: "Cloudflare isn't connected" });
    },
  );

  it("reports the one service covered by simulated Cloudflare", () => {
    expect(metricsPlan(env({ SIMULATED_CHANNELS: "cloudflare" }), { service: "payments" })).toEqual({
      skip: "No Worker is mapped to payments (simulated Cloudflare covers checkout)",
    });
  });

  it("skips when neither target is available", () => {
    expect(metricsPlan(env({}), checkout)).toEqual({ skip: "Cloudflare isn't connected" });
    expect(metricsPlan(env(live), { ...checkout, workspace: "public" })).toEqual({ skip: "Cloudflare isn't connected" });
  });

  it("never reads Wrangler's deploy credentials", () => {
    const settings = {
      CHANNELS_WORKSPACE: WORKSPACE,
      CLOUDFLARE_WORKERS: "checkout=acme-checkout",
      get CLOUDFLARE_API_TOKEN(): string {
        throw new Error("read the deploy token");
      },
      get CLOUDFLARE_ACCOUNT_ID(): string {
        throw new Error("read the deploy account");
      },
    };
    expect(metricsPlan(env(settings), checkout)).toEqual({ skip: "Cloudflare isn't connected" });
  });
});

describe("parseWorkers", () => {
  it("normalizes services and keeps their first valid Workers", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const workers = parseWorkers(" Checkout API = acme-checkout ;\n payments=acme_payments\nCHECKOUT_API=other");
    expect([...workers]).toEqual([["checkout-api", "acme-checkout"], ["payments", "acme_payments"]]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("drops malformed entries without echoing their contents", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const workers = parseWorkers(`${TOKEN}; =missing-service; !bad! = worker; checkout = UpperCase; checkout=one,two;
      checkout=\ncheckout=acme-checkout; ignored=${"a".repeat(64)}`);
    expect([...workers]).toEqual([["checkout", "acme-checkout"]]);
    expect(warn).toHaveBeenCalledTimes(7);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
  });

  it("returns an empty map for unset or empty input", () => {
    expect(parseWorkers(undefined).size).toBe(0);
    expect(parseWorkers(" ;\n ").size).toBe(0);
  });
});

describe("tokenProblem", () => {
  it("checks shape without including the token in the message", () => {
    expect(tokenProblem(` ${TOKEN} `)).toBeNull();
    expect(tokenProblem(undefined)).toBe("CLOUDFLARE_READ_TOKEN isn't set");
    expect(tokenProblem(" ")).toBe("CLOUDFLARE_READ_TOKEN isn't set");
    const problem = tokenProblem(`Bearer ${TOKEN}`);
    expect(problem).toBe("CLOUDFLARE_READ_TOKEN contains invalid characters");
    expect(problem).not.toContain(TOKEN);
  });
});

describe("metricsInputs", () => {
  const incident = { startedAt: "2026-12-06T14:05:23.000Z" } as Incident;

  it("is stable within a minute and when metrics move the reported start to onset", () => {
    const key = metricsInputs(target, incident);
    expect(metricsInputs(target, { ...incident, startedAt: "2026-12-06T14:05:58.000Z" })).toBe(key);
    const onset = "2026-12-06T14:01:00.000Z";
    const metrics = { status: "done", at: onset, detail: "", checks: 1, onset, reportedStart: incident.startedAt } as const;
    expect(metricsInputs(target, { ...incident, startedAt: onset, metrics })).toBe(key);
    expect(metricsInputs(target, { ...incident, startedAt: "2026-12-06T14:02:00.000Z", metrics })).not.toBe(key);
  });

  it("distinguishes target changes without serializing credentials", () => {
    const key = metricsInputs(target, incident);
    expect(metricsInputs(simulated, incident)).not.toBe(key);
    expect(metricsInputs({ ...target, worker: "another-worker" }, incident)).not.toBe(key);
    expect(metricsInputs({ ...target, service: "payments" }, incident)).not.toBe(key);
    expect(key).not.toContain(TOKEN);
    expect(key).not.toContain(ACCOUNT);
  });
});
