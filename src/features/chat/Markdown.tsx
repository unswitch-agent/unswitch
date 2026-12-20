import clsx from "clsx";
import { memo, type ComponentPropsWithoutRef } from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";

import { isOutsideLink } from "../../lib/outside-link.ts";

function StaticLink({ node: _node, href, children, ...props }: ComponentPropsWithoutRef<"a"> & ExtraProps) {
  return isOutsideLink(href) ? (
    <a {...props} href={href} title={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  ) : (
    <span>{children}</span>
  );
}

function StaticTable({ node: _node, ...props }: ComponentPropsWithoutRef<"table"> & ExtraProps) {
  return (
    <div className="table-wrap">
      <table {...props} />
    </div>
  );
}

function SafeImage({ alt }: ComponentPropsWithoutRef<"img"> & ExtraProps) {
  return alt ? <span className="text-ink-3">[image: {alt}]</span> : null;
}

// Only a full web or mail address becomes a link. An address without a host ("/api/…",
// "settings") would point back into this app, where following it is an action the reply
// chose, not the person. Those are shown as plain text.
const STATIC_COMPONENTS: Components = {
  a: StaticLink,
  table: StaticTable,
  img: SafeImage,
};

/**
 * Renders model output as formatted text. Raw HTML is never rendered and images are not
 * loaded, so a reply cannot run scripts or fetch outside resources.
 */
export const Markdown = memo(function Markdown({
  text,
  className,
  streaming = false,
}: {
  text: string;
  className?: string;
  streaming?: boolean;
}) {
  return (
    <div className={clsx("prose-u", streaming && "streaming", className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={STATIC_COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
