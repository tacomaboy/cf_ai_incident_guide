import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ChangeScan } from "../shared/incident";
import { ChangeScanStatus } from "./RecordPanel";

const done = (patch: Partial<ChangeScan>): ChangeScan => ({
  status: "done", at: "2026-12-06T19:49:00Z", detail: "", repositories: ["acme/checkout", "acme-checkout"], ...patch,
});
const rendered = (scan: ChangeScan) => renderToStaticMarkup(createElement(ChangeScanStatus, { scan }));

describe("the Record tab's look for changes (#19)", () => {
  it("badges each source that was a stand-in on its own", () => {
    // GitHub's stand-in with a live Cloudflare account.
    const github = rendered(done({ githubSimulated: true }));
    expect(github).toContain("Simulated GitHub history");
    expect(github).not.toContain("Simulated Cloudflare changes");
    // GitHub not read, with the Cloudflare stand-in.
    const cloudflare = rendered(done({ repositories: ["acme-checkout"], cloudflareSimulated: true }));
    expect(cloudflare).not.toContain("Simulated GitHub history");
    expect(cloudflare).toContain("Simulated Cloudflare changes");
    // A record from before the two flags.
    expect(rendered(done({ simulated: true }))).toContain("Simulated GitHub history");
  });

  it("names the sources a running scan reads", () => {
    const html = rendered({ status: "running", at: "2026-12-06T19:49:00Z", detail: "Checking acme/checkout (simulated) and acme-checkout (simulated Cloudflare)" });
    expect(html).toContain("Checking acme/checkout (simulated) and acme-checkout (simulated Cloudflare)…");
    expect(html).not.toContain("Checking GitHub");
  });
});
