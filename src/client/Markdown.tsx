import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Renders Markdown from the Guide (replies, the postmortem). react-markdown ignores raw HTML,
 * so text that people typed and the model repeated can't inject markup. Images are dropped: the
 * model's Markdown can repeat text from Workers Logs, and an image would load from any host for
 * everyone who opens the page.
 */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        disallowedElements={["img"]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
