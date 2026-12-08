import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PendingChange } from "../shared/pending";
import { AlertBar } from "./AlertBar";

const slackChange: PendingChange = {
  id: "status",
  tool: "set_status",
  input: { status: "monitoring", at: null },
  summary: "Move the status to monitoring",
  at: "2026-12-07T19:49:00Z",
  source: "slack",
  author: "Sam",
  basis: "identified",
};

const webChange: PendingChange = {
  id: "resolve",
  tool: "resolve_incident",
  input: { at: null },
  summary: "Resolve the incident",
  at: "2026-12-07T19:50:00Z",
  source: "web",
  basis: "identified",
};

describe("pending changes in the alert bar", () => {
  it("offers both decisions and credits the source of each proposal", () => {
    const html = renderToStaticMarkup(createElement(AlertBar, {
      incidentId: "incident",
      alerts: {},
      pendingChanges: [slackChange, webChange],
      pendingDecider: { busy: null, problem: null, settle: vi.fn() },
    }));

    expect(html).toContain("Move the status to monitoring?");
    expect(html).toContain("From Sam&#x27;s message in Slack. Confirm to make this change.");
    expect(html).toContain(`dateTime="${slackChange.at}"`);
    expect(html).toContain("Resolve the incident?");
    expect(html).toContain("From a message in the chat. Confirm to make this change.");
    expect(html).toContain(`dateTime="${webChange.at}"`);
    expect(html.match(/>Confirm<\/button>/g)).toHaveLength(2);
    expect(html.match(/>Dismiss<\/button>/g)).toHaveLength(2);
    expect(html).not.toContain("alert-item urgent");
  });
});
