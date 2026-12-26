import "./pivot.css";
import { type KeyboardEvent, type ReactNode, useRef } from "react";
import { Link, type To } from "react-router";
import { useScreenPart } from "@/lib/screenParts";
import { TabContext } from "./ui";
import { usePivot } from "./usePivot";

export interface PivotTab {
  id: string;
  label: string;
  to: To;
  /** A name someone wrote, which keeps its capitals. */
  named?: boolean;
  /** Something to look at, such as a number. It is part of the link's name. */
  badge?: { count: number; label: string };
  /** Light enough to get ready while the tab beside it is open, so a swipe never shows an empty page. */
  ready?: boolean;
  page: () => ReactNode;
}

/** A picture behind the tabs that moves them itself, so nothing in it can fall behind what is drawn. See src/features/scene. */
interface PivotStage {
  behind: ReactNode;
  /** Gets the layer above the tabs. */
  above: (layer: HTMLDivElement | null) => void;
  /** A page is open above the tabs, and they wait. */
  covered: boolean;
}

/** Pages side by side under their names. Swipe, drag, use the arrow keys, or press a name. The address always says which one is open. */
export function Pivot({ title, label, tabs, current, replace, onSettle, actions, stage }: {
  /** The name of what the tabs belong to, when it is not one of them. */
  title?: string;
  label: string;
  tabs: readonly PivotTab[];
  current: string;
  /** Pressing a tab takes the place of the last one in the browser's history. */
  replace?: boolean;
  /** A swipe ended on another tab. */
  onSettle: (tab: PivotTab) => void;
  actions?: ReactNode;
  stage?: PivotStage;
}) {
  const index = Math.max(0, tabs.findIndex(tab => tab.id === current));
  const { strip, pages, shapes, seen, settled } = usePivot({
    index, count: tabs.length, layout: tabs.map(tab => `${tab.id}\n${tab.label}`).join("\n"),
    held: !!stage,
    onSettle: next => { const tab = tabs[next]; if (tab) onSettle(tab); },
  });
  const view = useRef<HTMLDivElement>(null);
  useScreenPart({
    root: () => view.current,
    places: () => tabs.map(tab => ({ words: [tab.label], open: () => onSettle(tab) })),
    tab: by => { const next = tabs[index + by]; if (next) onSettle(next); return next ? "done" : "not_found"; },
  });
  const step = (event: KeyboardEvent<HTMLElement>) => {
    const by = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!by || event.metaKey || event.ctrlKey || event.altKey) return;
    const links = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-tab]")];
    const next = links[links.findIndex(link => link === document.activeElement) + by];
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.click();
  };
  return (
    <div className="pivot-view" ref={view} data-stage={stage ? "" : undefined}>
      {stage ? stage.behind : <div className="pivot-shapes" ref={shapes} aria-hidden><span data-speed="0.2" /><span data-speed="0.42" /></div>}
      {title && <h1 className="pivot-title">{title}</h1>}
      <div className="pivot-head" inert={stage?.covered}>
        <nav className="pivot-names" aria-label={label} ref={strip} onKeyDown={step}>
          {tabs.map(({ id, label: name, to, named, badge }) => (
            <Link key={id} to={to} replace={replace} data-tab={id} data-named={named || undefined} aria-current={id === current ? "page" : undefined} draggable={false}>
              {name}
              {!!badge?.count && <><span className="pivot-badge" aria-hidden>{badge.count}</span><span className="sr-only">, {badge.label}</span></>}
            </Link>
          ))}
        </nav>
        {actions && <div className="pivot-actions">{actions}</div>}
      </div>
      <div className="pivot-pages" ref={pages} data-held={stage ? "" : undefined} inert={stage?.covered}>
        {tabs.map(({ id, page, ready }, at) => (
          <div key={id} className="pivot-page" data-page={id} inert={at !== index}>
            {(at === index || seen.includes(at) || (ready && settled && Math.abs(at - index) === 1)) && <TabContext value>{page()}</TabContext>}
          </div>
        ))}
        {stage && tabs.map(({ id }, at) => <span key={`stop ${id}`} className="pivot-stop" style={{ left: `${at * 100}%` }} aria-hidden />)}
      </div>
      {stage && <div className="scene-above" ref={stage.above} />}
    </div>
  );
}
