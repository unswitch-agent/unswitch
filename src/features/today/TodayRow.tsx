import "./today.css";
import { Check } from "lucide-react";
import type { ReactNode } from "react";

type Tone = "hot" | "accent" | "deep";

/** One thing on Today. */
export function TodayRow({ icon, tone, kind, unread, closed, title, meta, actions, children }: {
  icon: ReactNode; tone?: Tone; kind?: string; unread?: boolean; closed?: boolean;
  title: string; meta?: ReactNode; actions?: ReactNode; children?: ReactNode;
}) {
  return (
    <article className="today-row" data-today-item={kind} data-unread={unread || undefined} data-closed={closed || undefined}>
      <span className="today-mark" data-tone={tone} aria-hidden>{icon}</span>
      <div>
        <div><h3 className="today-title">{title}</h3>{meta && <p className="today-meta">{meta}</p>}</div>
        {children}
      </div>
      {actions && <div className="today-actions">{actions}</div>}
    </article>
  );
}

/** The same row while several are being chosen. */
export function TodayChoice({ checked, onToggle, title, meta, detail }: { checked: boolean; onToggle: (shift: boolean) => void; title: string; meta: ReactNode; detail?: string }) {
  return (
    <button type="button" role="checkbox" aria-checked={checked} onClick={event => onToggle(event.shiftKey)} className="today-row">
      <span className="today-tick" aria-hidden>{checked && <Check className="size-4" strokeWidth={2.6} />}</span>
      <span className="min-w-0">
        <span className="today-title block">{title}</span>
        <span className="today-meta">{meta}</span>
        {detail && <span className="mt-1 line-clamp-2">{detail}</span>}
      </span>
    </button>
  );
}
