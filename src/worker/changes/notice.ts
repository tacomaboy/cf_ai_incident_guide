import type { SuspectedChange } from "../../shared/incident";
import { changeTiming, escapeMarkdown } from "../../shared/suspects";
import { signalMarkdown } from "../signals/findings";

const CHANGE_KIND_WORDS: Record<SuspectedChange["kind"], string> = {
  deploy: "deploy",
  pr: "pull request",
  commit: "commit",
  release: "release",
  config: "config change",
};

/** A link target that can't break out of a Markdown link. */
const SAFE_LINK = /^https:\/\/[^\s()<>\\]+$/;

/**
 * The feed notice for changes a scan added: leads, never causes. Titles and reasons come from
 * GitHub, Cloudflare (an audit-log description) and the model, so they are escaped, and outside
 * the change's own link they can't become links either (signalMarkdown): remark-gfm links a bare
 * URL or www. host anywhere else. The timing is computed here, from the start. It names each
 * source the scan read, and whether it was a stand-in, as the scan's `where` does: one change can
 * hold both (a Worker deploy folded into its pull request).
 */
export function changesNotice(added: readonly SuspectedChange[], startedAt: string, where: string): string {
  const lines = added.map((change) => {
    const link = SAFE_LINK.test(change.url) ? `[${escapeMarkdown(change.title)}](${change.url})` : signalMarkdown(change.title);
    const timing = changeTiming(change.at, startedAt);
    const reason = change.reason ? `\n  ${signalMarkdown(change.reason)}` : "";
    return `- **${escapeMarkdown(change.ref)}** ${link} · ${CHANGE_KIND_WORDS[change.kind]} in ${escapeMarkdown(change.where)}${timing ? `, ${timing}` : ""}${reason}`;
  });
  return [
    `Changes worth a look (leads to check, not confirmed causes)${where ? ` from ${escapeMarkdown(where)}` : ""}:`,
    ...lines,
    "Confirm or rule them out under Changes worth a look.",
  ].join("\n");
}
