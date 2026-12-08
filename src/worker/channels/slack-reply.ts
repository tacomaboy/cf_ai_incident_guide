import { SLACK_MESSAGE_LIMIT, slackMarkdown } from "./slack";

/** Fit complete hold summaries and the count of any omitted holds into the Slack reply. */
export function slackReply(
  answer: string | undefined,
  held: readonly { id: string; summary: string }[],
  asked: Set<string>,
  mentioned: boolean,
): { text: string; holdIds: string[] } {
  if (held.length === 0) return { text: slackReplyText(answer, [], asked, mentioned), holdIds: [] };

  for (let count = held.length; count > 0; count -= 1) {
    const shown = held.slice(0, count);
    const reply = slackReplyText(answer, shown.map(({ summary }) => summary), asked, mentioned);
    const remaining = held.length - count;
    const text = remaining ? `${reply}\n\n${remainingText(remaining)}` : reply;
    if (slackMarkdown(text).length <= SLACK_MESSAGE_LIMIT) return { text, holdIds: shown.map(({ id }) => id) };
  }

  // An escaped answer or rejected-change list can fill the reply on its own. Keep the notice.
  const notice = remainingText(held.length);
  const reply = slackReplyText(answer, [], asked, mentioned);
  let end = reply.length;
  while (end > 0) {
    const excerpt = reply.slice(0, end).trimEnd() + (end < reply.length ? "…" : "");
    const text = `${excerpt}\n\n${notice}`;
    const overflow = slackMarkdown(text).length - SLACK_MESSAGE_LIMIT;
    if (overflow <= 0) return { text, holdIds: [] };
    // One raw character can expand to five characters, for example & becomes &amp;.
    end -= Math.ceil(overflow / 5);
  }
  return { text: notice, holdIds: [] };
}

function remainingText(count: number): string {
  return `${count} more ${count === 1 ? "change is" : "changes are"} waiting on the incident page.`;
}

/** The answer to a mention, followed by the held changes and any changes the judge rejected. */
function slackReplyText(answer: string | undefined, held: string[], asked: Set<string>, mentioned: boolean): string {
  const parts = answer ? [answer] : [];
  const list = (changes: Iterable<string>) => [...changes].map((change) => `${change.charAt(0).toLowerCase()}${change.slice(1)}`).join("; ");
  if (held.length > 0) {
    const one = held.length === 1;
    parts.push(
      `Not recorded yet, since it isn't clear the message asks for it: ${list(held)}. Reply \`@Incident Guide confirm\` in this thread to make ${one ? "this change" : "these changes"}, or \`@Incident Guide dismiss\` to drop ${one ? "it" : "them"}.`,
    );
  }
  if (mentioned && asked.size > 0) {
    parts.push(`Not recorded, since your message doesn't say to: ${list(asked)}. Say so plainly here if you want ${asked.size === 1 ? "it" : "them"} recorded.`);
  }
  return parts.join("\n\n");
}
