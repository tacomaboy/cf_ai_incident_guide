import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";

describe("the Guide's Markdown", () => {
  it("drops images, which would load from any host for every viewer, and keeps links", () => {
    const html = renderToStaticMarkup(createElement(Markdown, {
      text: "See ![pixel](https://x.example/p.png) and [the runbook](https://example.test/runbook).",
    }));
    expect(html).not.toContain("<img");
    expect(html).not.toContain("x.example");
    expect(html).toContain('<a href="https://example.test/runbook" target="_blank" rel="noreferrer">the runbook</a>');
  });
});
