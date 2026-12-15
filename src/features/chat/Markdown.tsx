import clsx from "clsx";
import { createContext, createElement, Fragment, memo, useContext, type ComponentPropsWithoutRef, type ReactNode } from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";

import { isOutsideLink } from "../../lib/outside-link.ts";
import { splitStreamTokens, useStreamingReveal, type StreamRevealTracker } from "./useStreamingReveal.ts";

const StreamRevealContext = createContext<StreamRevealTracker | null>(null);
const InsidePreContext = createContext(false);

function renderRevealString(text: string, tracker: StreamRevealTracker): ReactNode {
  const tokens = splitStreamTokens(text);
  return tokens.map((tok, idx) => {
    const start = tracker.advanceChars(tok.value.length);
    if (!tok.isWord) return <Fragment key={idx}>{tok.value}</Fragment>;
    const delay = tracker.claimDelay(start);
    if (delay === null) return <Fragment key={idx}>{tok.value}</Fragment>;
    return (
      <span
        key={idx}
        className="chat-stream-token"
        style={delay > 0 ? { animationDelay: `${delay}ms` } : undefined}
      >
        {tok.value}
      </span>
    );
  });
}

function renderRevealChildren(children: ReactNode, tracker: StreamRevealTracker | null): ReactNode {
  if (!tracker || !tracker.active) return children;
  if (typeof children === "string") {
    // Keep the exact same `[<Fragment key="s0">...</Fragment>]` shape as multi-child arrays so
    // adding inline formatting (bold/link/code) mid-paragraph never remounts prior word spans.
    return [<Fragment key="s0">{renderRevealString(children, tracker)}</Fragment>];
  }
  if (Array.isArray(children)) {
    return children.map((child, idx) =>
      typeof child === "string" ? <Fragment key={`s${idx}`}>{renderRevealString(child, tracker)}</Fragment> : child,
    );
  }
  return children;
}

function makeTextTag<T extends keyof HTMLElementTagNameMap>(Tag: T) {
  return function StreamTag({
    node: _node,
    children,
    ...props
  }: ComponentPropsWithoutRef<T> & ExtraProps) {
    const tracker = useContext(StreamRevealContext);
    return createElement(Tag, props, renderRevealChildren(children, tracker));
  };
}

function StaticLink({ node: _node, href, children, ...props }: ComponentPropsWithoutRef<"a"> & ExtraProps) {
  return isOutsideLink(href) ? (
    <a {...props} href={href} title={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  ) : (
    <span>{children}</span>
  );
}

function StreamLink({ node: _node, href, children, ...props }: ComponentPropsWithoutRef<"a"> & ExtraProps) {
  const tracker = useContext(StreamRevealContext);
  const content = renderRevealChildren(children, tracker);
  return isOutsideLink(href) ? (
    <a {...props} href={href} title={href} target="_blank" rel="noreferrer noopener">
      {content}
    </a>
  ) : (
    <span>{content}</span>
  );
}

function StaticTable({ node: _node, ...props }: ComponentPropsWithoutRef<"table"> & ExtraProps) {
  return (
    <div className="table-wrap">
      <table {...props} />
    </div>
  );
}

function StreamTable({ node: _node, ...props }: ComponentPropsWithoutRef<"table"> & ExtraProps) {
  return (
    <div className="table-wrap chat-stream-block">
      <table {...props} />
    </div>
  );
}

function SafeImage({ alt }: ComponentPropsWithoutRef<"img"> & ExtraProps) {
  return alt ? <span className="text-ink-3">[image: {alt}]</span> : null;
}

function StreamPre({ node: _node, children, className, ...props }: ComponentPropsWithoutRef<"pre"> & ExtraProps) {
  return (
    <InsidePreContext.Provider value={true}>
      <pre {...props} className={clsx(className, "chat-stream-block")}>
        {children}
      </pre>
    </InsidePreContext.Provider>
  );
}

function StreamCode({ node: _node, children, className, ...props }: ComponentPropsWithoutRef<"code"> & ExtraProps) {
  const insidePre = useContext(InsidePreContext);
  const tracker = useContext(StreamRevealContext);
  if (!tracker || !tracker.active) {
    return <code {...props} className={className}>{children}</code>;
  }
  if (insidePre) {
    const raw =
      typeof children === "string"
        ? children
        : Array.isArray(children)
          ? children.filter((c): c is string => typeof c === "string").join("")
          : "";
    if (!raw) return <code {...props} className={className}>{children}</code>;
    const lines = raw.split("\n");
    return (
      <code {...props} className={className}>
        {lines.map((line, idx) => {
          const full = idx < lines.length - 1 ? `${line}\n` : line;
          if (!full) return null;
          const start = tracker.advanceChars(full.length);
          const delay = tracker.claimDelay(start);
          if (delay === null) return <Fragment key={idx}>{full}</Fragment>;
          return (
            <span
              key={idx}
              className="chat-stream-line"
              style={delay > 0 ? { animationDelay: `${delay}ms` } : undefined}
            >
              {full}
            </span>
          );
        })}
      </code>
    );
  }
  const raw = typeof children === "string" ? children : "";
  const start = tracker.advanceChars(raw.length);
  const delay = tracker.claimDelay(start);
  return (
    <code
      {...props}
      className={clsx(className, delay !== null && "chat-stream-token")}
      style={delay !== null && delay > 0 ? { animationDelay: `${delay}ms` } : undefined}
    >
      {children}
    </code>
  );
}

function StreamHr({ node: _node, className, ...props }: ComponentPropsWithoutRef<"hr"> & ExtraProps) {
  return <hr {...props} className={clsx(className, "chat-stream-block")} />;
}

// Only a full web or mail address becomes a link. An address without a host ("/api/…",
// "settings") would point back into this app, where following it is an action the reply
// chose, not the person. Those are shown as plain text.
const STATIC_COMPONENTS: Components = {
  a: StaticLink,
  table: StaticTable,
  img: SafeImage,
};

// Module-scoped component table keeps React element types referentially stable across
// streaming deltas so already-revealed words keep their DOM nodes and never re-blur.
const STREAMING_COMPONENTS: Components = {
  a: StreamLink,
  table: StreamTable,
  img: SafeImage,
  p: makeTextTag("p"),
  h1: makeTextTag("h1"),
  h2: makeTextTag("h2"),
  h3: makeTextTag("h3"),
  h4: makeTextTag("h4"),
  h5: makeTextTag("h5"),
  h6: makeTextTag("h6"),
  li: makeTextTag("li"),
  blockquote: makeTextTag("blockquote"),
  strong: makeTextTag("strong"),
  em: makeTextTag("em"),
  del: makeTextTag("del"),
  td: makeTextTag("td"),
  th: makeTextTag("th"),
  pre: StreamPre,
  code: StreamCode,
  hr: StreamHr,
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
  const tracker = useStreamingReveal(text, streaming);
  if (tracker.active) tracker.beginRender();

  const content = (
    <div className={clsx("prose-u", className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={tracker.active ? STREAMING_COMPONENTS : STATIC_COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );

  return tracker.active ? <StreamRevealContext.Provider value={tracker}>{content}</StreamRevealContext.Provider> : content;
});
