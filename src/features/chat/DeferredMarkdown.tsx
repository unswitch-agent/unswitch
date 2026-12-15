import { resolveLazyModule } from "@/lib/recovery";
import clsx from "clsx";
import { lazy, memo, Suspense, type ComponentProps, type ComponentType } from "react";
import type { Markdown } from "./Markdown";

type Props = ComponentProps<typeof Markdown>;

function PlainText({ text, className, streaming }: Props) {
  return <div className={clsx("prose-u whitespace-pre-wrap break-words", streaming && "chat-stream-block", className)}>{text}</div>;
}

// Only fetch the formatter for a reply or document. Keep the text readable even
// when a stale chunk still can't load after the app's guarded reload.
const Formatted = lazy<ComponentType<Props>>(() => resolveLazyModule(
  () => import("./Markdown"),
  m => m.Markdown,
).catch(() => ({ default: PlainText })));

export const DeferredMarkdown = memo(function DeferredMarkdown(props: Props) {
  return (
    <Suspense fallback={<PlainText {...props} />}>
      <Formatted {...props} />
    </Suspense>
  );
});
