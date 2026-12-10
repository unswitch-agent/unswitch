import clsx from "clsx";
import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { isOutsideLink } from "../../lib/outside-link.ts";

/**
 * Renders model output as formatted text. Raw HTML is never rendered and images are not
 * loaded, so a reply cannot run scripts or fetch outside resources.
 */
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={clsx("prose-u", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          // Only a full web or mail address becomes a link. An address without a host ("/api/…",
          // "settings") would point back into this app, where following it is an action the reply
          // chose, not the person. Those are shown as plain text.
          a: ({ node: _node, href, children, ...props }) =>
            isOutsideLink(href) ? (
              <a {...props} href={href} title={href} target="_blank" rel="noreferrer noopener">
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
          table: ({ node: _node, ...props }) => (
            <div className="table-wrap">
              <table {...props} />
            </div>
          ),
          img: ({ alt }) => (alt ? <span className="text-ink-3">[image: {alt}]</span> : null),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
