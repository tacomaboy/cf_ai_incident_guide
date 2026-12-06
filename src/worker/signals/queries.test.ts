import { describe, expect, it } from "vitest";
import * as script from "../../../scripts/check-cloudflare.mjs";
import { scopeQuery, seriesQuery } from "./graphql";
import { exceptionsBody, pathsBody, seriesBody } from "./telemetry";
import type { GraphQLFeatures, ReadWindow } from "./types";

// `npm run check:cloudflare` and `record:cloudflare` send copies of the Worker's queries
// (scripts/check-cloudflare.mjs), so a check passes only for what the Guide really asks.

/** Every combination of the optional fields, from all on to the documented set. */
const combinations: GraphQLFeatures[] = Array.from({ length: 16 }, (_, bits) => ({
  datetimeMinute: Boolean(bits & 1),
  scriptVersion: Boolean(bits & 2),
  coloCode: Boolean(bits & 4),
  wallTime: Boolean(bits & 8),
}));

const windows: ReadWindow[] = [
  { worker: "acme-checkout", from: "2026-12-06T14:00:00.000Z", to: "2026-12-06T14:30:00.000Z" },
  { worker: "acme-payments", from: "2026-12-06T13:59:30.000Z", to: "2026-12-06T16:00:00.000Z" },
];

describe("the scripts' copies of the query builders", () => {
  it("uses the same feature sets", () => {
    expect(script.FULL_FEATURES).toEqual(combinations[15]);
    expect(script.REDUCED_FEATURES).toEqual(combinations[0]);
  });

  it.each(combinations)("sends the same GraphQL text for %o", (features) => {
    expect(script.seriesQuery(features)).toBe(seriesQuery(features));
    expect(script.scopeQuery(features)).toBe(scopeQuery(features));
  });

  it.each(windows)("sends the same Workers Logs bodies for $worker from $from", (window) => {
    for (const [copy, original] of [
      [script.seriesBody, seriesBody],
      [script.pathsBody, pathsBody],
      [script.exceptionsBody, exceptionsBody],
    ] as const) {
      expect(JSON.stringify(copy(window))).toBe(JSON.stringify(original(window)));
    }
  });
});
