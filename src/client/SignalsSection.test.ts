import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ImpactMetrics, Incident, MetricsCheck } from "../shared/incident";
import { MeasuredImpactFact } from "./SignalsSection";

const impactMetrics: ImpactMetrics = {
  failedRequests: 71, requests: 390, percentAffected: 18.2, minutes: 13,
  from: "2026-12-06T19:34:00Z", to: "2026-12-06T19:47:00Z", worker: "acme-checkout", source: "metrics", simulated: true,
};
const metrics = (patch: Partial<MetricsCheck>): MetricsCheck => ({
  status: "done", at: "2026-12-06T19:49:00Z", detail: "", checks: 3, worker: "acme-checkout", ...patch,
});
const rendered = (check: MetricsCheck, status: Incident["status"] = "investigating") =>
  renderToStaticMarkup(createElement(MeasuredImpactFact, { metrics: check, impactMetrics, status }));

describe("the Record tab's measured impact (#19)", () => {
  it("says it is a total so far while errors are still elevated", () => {
    const html = rendered(metrics({ phase: "elevated", onset: "2026-12-06T19:34:00Z" }));
    expect(html).toContain("<dt>Measured impact so far</dt>");
    expect(html).toContain("71 of 390 requests failed (18.2%) over 13 min.");
  });

  it("reads as the total once the metrics found the recovery", () => {
    const html = rendered(metrics({ phase: "recovered", onset: "2026-12-06T19:34:00Z", recoveredAt: "2026-12-06T19:47:00Z" }));
    expect(html).toContain("<dt>Measured impact</dt>");
    expect(html).not.toContain("so far");
  });

  it("reads as the total once the incident is resolved, even if the metrics never showed the recovery", () => {
    const html = rendered(metrics({ phase: "elevated", onset: "2026-12-06T19:34:00Z" }), "resolved");
    expect(html).toContain("<dt>Measured impact</dt>");
    expect(html).not.toContain("so far");
  });

  it("shows nothing before anything was measured", () => {
    expect(renderToStaticMarkup(createElement(MeasuredImpactFact, { metrics: metrics({ phase: "elevated" }), status: "investigating" }))).toBe("");
  });
});
