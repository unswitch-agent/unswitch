import { Button, IconButton, Menu, MenuItem, MenuLabel, StatusPill } from "@/design/ui";
import { api as runtime } from "@/lib/api";
import { attempt, useApp } from "@/lib/store";
import { DockviewDefaultTab, DockviewReact, type DockviewApi, type IDockviewHeaderActionsProps, type IDockviewPanelHeaderProps, type IDockviewPanelProps } from "dockview-react";
import { ChevronDown, Maximize2, Minimize2, Move, Square, Undo2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CHAT, useDock, visibleLayout } from "./dock-store.ts";
import { fromDockview, groupsOf, sameArrangement, toDockview, type LayoutNode, type Side } from "./layout.ts";
import { PanelLayer, PanelSlot, placePanels } from "./panel-layer.tsx";
import { PanelBody } from "./panels.tsx";

/** `layer` is the proposed design. The other two let Dockview mount the panels, for comparison. */
export type Host = "layer" | "always" | "onlyWhenVisible";
const requested = new URLSearchParams(window.location.search).get("host");
const HOST: Host = requested === "always" || requested === "onlyWhenVisible" ? requested : "layer";

const SIDES: [Side, string][] = [["left", "Left of"], ["right", "Right of"], ["above", "Above"], ["below", "Below"], ["tabs", "Into tabs with"]];

function Mounted({ id }: { id: string }) {
  const panel = useDock(s => s.panels[id]);
  return panel ? <PanelBody panel={panel} /> : null;
}
function Content({ id }: { id: string }) {
  return HOST === "layer" ? <PanelSlot id={id} /> : <section data-panel={id} tabIndex={-1} className="flex h-full flex-col bg-surface outline-none"><Mounted id={id} /></section>;
}

/** Moving a panel redraws its header, so the button that opened the menu is gone. Focus goes to its replacement. */
function focusMoveButton(title: string) {
  const wait = () => {
    if (document.querySelector('[role="menu"]')) requestAnimationFrame(wait);
    else setTimeout(() => document.querySelector<HTMLElement>(`[aria-label="${CSS.escape(`Move ${title}`)}"]`)?.focus());
  };
  requestAnimationFrame(wait);
}

function MoveMenu({ panelId }: { panelId: string }) {
  const panels = useDock(s => s.panels);
  const layout = useDock(s => s.layout);
  const collapsed = useDock(s => s.chatCollapsed);
  const targets = groupsOf(visibleLayout(layout, collapsed)).map(group => group.active === panelId ? group.panels.find(id => id !== panelId) : group.active)
    .filter((id): id is string => !!id);
  const title = panels[panelId]?.title ?? "";
  if (!targets.length) return null;
  return (
    <Menu align="end" trigger={<IconButton label={`Move ${title}`} tip={false} size="sm"><Move className="size-4" /></IconButton>}>
      {SIDES.map(([side, label]) => (
        <div key={side} role="group" aria-label={label}>
          <MenuLabel>{label}</MenuLabel>
          {targets.map(id => <MenuItem key={id} onSelect={() => { useDock.getState().move(panelId, side, id); focusMoveButton(title); }}>{panels[id]?.title}</MenuItem>)}
        </div>
      ))}
    </Menu>
  );
}

function HeaderActions({ activePanel, api, containerApi }: IDockviewHeaderActionsProps) {
  const [maximized, setMaximized] = useState(api.isMaximized());
  useEffect(() => {
    const change = containerApi.onDidMaximizedGroupChange(() => setMaximized(api.isMaximized()));
    return () => change.dispose();
  }, [api, containerApi]);
  if (!activePanel) return null;
  return (
    <div className="flex h-full items-center gap-0.5 pr-1">
      <MoveMenu panelId={activePanel.id} />
      <IconButton label={maximized ? "Restore" : "Maximize"} tip={false} size="sm" onClick={() => maximized ? api.exitMaximized() : api.maximize()}>
        {maximized ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
      </IconButton>
      {activePanel.id === CHAT && (
        <IconButton label="Collapse chat" tip={false} size="sm" onClick={() => useDock.getState().collapseChat(true)}><ChevronDown className="size-4" /></IconButton>
      )}
    </div>
  );
}

const Tab = (props: IDockviewPanelHeaderProps) => <DockviewDefaultTab {...props} hideClose />;
const COMPONENTS = { panel: ({ api }: IDockviewPanelProps) => <Content id={api.id} /> };
const THEME = { name: "unswitch", className: "canvas-dock" };
const same = (a: LayoutNode, b: LayoutNode) => sameArrangement(a, b) &&
  groupsOf(a).every((group, index) => group.active === groupsOf(b)[index]?.active);

const setDragging = (on: boolean) => { document.querySelector("[data-view]")?.toggleAttribute("data-dragging", on); };

function DesktopDock() {
  const saved = useDock(s => s.layout);
  const collapsed = useDock(s => s.chatCollapsed);
  const layout = useMemo(() => visibleLayout(saved, collapsed), [saved, collapsed]);
  const dockview = useRef<DockviewApi | null>(null);
  const drawn = useRef<LayoutNode | null>(null);
  const draw = useCallback((next: LayoutNode) => {
    const api = dockview.current;
    if (!api || (drawn.current && same(drawn.current, next))) return;
    drawn.current = next;
    const { panels, focused } = useDock.getState();
    const titles = Object.fromEntries(Object.values(panels).map(panel => [panel.id, panel.title]));
    api.fromJSON(toDockview(next, api.width || 1200, api.height || 800, titles, focused), { reuseExistingPanels: true });
    placePanels();
  }, []);
  useEffect(() => draw(layout), [draw, layout]);
  const maximized = useDock(s => s.maximized);
  useEffect(() => { if (!maximized && dockview.current?.hasMaximizedGroup()) dockview.current.exitMaximizedGroup(); }, [maximized]);
  useEffect(() => {
    // A mouse drag is native, and browsers cancel its pointer as soon as it starts. Touch drags only have the pointer.
    let native = false;
    const track = ({ type }: Event) => {
      if (type === "dragstart") native = true;
      else if (type === "dragend" || type === "drop") { native = false; setDragging(false); }
      else if (!native) setDragging(false);
    };
    const types = ["dragstart", "dragend", "drop", "pointerup", "pointercancel"];
    for (const type of types) document.addEventListener(type, track, true);
    return () => { for (const type of types) document.removeEventListener(type, track, true); setDragging(false); };
  }, []);
  return (
    <DockviewReact className="h-full" theme={THEME} components={COMPONENTS} defaultTabComponent={Tab} rightHeaderActionsComponent={HeaderActions}
      defaultRenderer={HOST === "always" ? "always" : "onlyWhenVisible"} disableFloatingGroups
      onReady={({ api }) => {
        dockview.current = api;
        drawn.current = null;
        draw(layout);
        // Dockview draws where a tab will land, so the panels sit behind it for as long as a drag lasts.
        api.onDidMaximizedGroupChange(({ isMaximized, group }) => {
          useDock.setState({ maximized: isMaximized ? group.activePanel?.id ?? null : null });
          if (isMaximized) return;
          // Dockview can come back with other sizes if the window or chat bar changed meanwhile, so draw the saved layout.
          drawn.current = null;
          queueMicrotask(() => { const state = useDock.getState(); draw(visibleLayout(state.layout, state.chatCollapsed)); });
        });
        api.onWillDragPanel(() => setDragging(true));
        api.onWillDragGroup(() => setDragging(true));
        api.onDidActivePanelChange(event => {
          const id = event.panel?.id;
          if (id && id !== useDock.getState().focused) useDock.setState(state => ({ focused: id, phonePanel: id, maximized: state.maximized && id }));
        });
        api.onDidLayoutChange(() => {
          placePanels();
          const next = api.hasMaximizedGroup() ? undefined : fromDockview(api.toJSON());
          if (!next || !drawn.current || same(drawn.current, next)) return;
          drawn.current = next;
          // A drag while the chat is collapsed would lose its place, so only a complete layout is saved.
          if (!useDock.getState().chatCollapsed) useDock.getState().arrange(next);
        });
      }} />
  );
}

function PhoneDock() {
  const panels = useDock(s => s.panels);
  const current = useDock(s => s.phonePanel);
  return (
    <div className="flex h-full flex-col">
      <nav aria-label="Panels" className="flex shrink-0 gap-1 overflow-x-auto border-b border-line bg-sunken px-2 py-1">
        {Object.values(panels).map(panel => (
          <button key={panel.id} type="button" aria-current={panel.id === current ? "true" : undefined} onClick={() => useDock.getState().show(panel.id)}
            className={`min-h-11 shrink-0 rounded-lg px-3 text-sm ${panel.id === current ? "bg-surface font-medium text-ink" : "text-ink-2"}`}>{panel.title}</button>
        ))}
      </nav>
      <div className="min-h-0 flex-1"><Content key={current} id={current} /></div>
    </div>
  );
}

/** The chat keeps its old scroll position, so Review has to go to the card. Focus follows, because this bar goes away. */
function openChat(review: boolean) {
  useDock.getState().show(CHAT);
  requestAnimationFrame(() => {
    const panel = document.querySelector<HTMLElement>(`[data-panel="${CHAT}"]`);
    panel?.focus({ preventScroll: true });
    if (!review) return;
    const card = [...panel?.querySelectorAll('article, [role="article"]') ?? []].at(-1);
    // The chat may be gliding to its end, and it only stops for a reader who scrolls up. Without this the text being
    // approved slides out of view and only the buttons are left. A real build needs a proper command for it.
    card?.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
    card?.scrollIntoView({ block: "start" });
  });
}

/** Shown whenever the chat itself is out of sight. Review and Stop stay one press away. */
function ChatBar() {
  const chat = useApp(s => s.chats[0]);
  if (!chat) return null;
  const review = chat.waiting === "approval";
  return (
    <div className="flex min-h-14 shrink-0 items-center gap-2 border-t border-line bg-surface px-3 py-1.5">
      <p role="status" className="min-w-0 flex-1 truncate text-sm text-ink-2">
        {review ? <StatusPill tone="warn">Review needed</StatusPill> : chat.running ? <StatusPill tone="accent">Working</StatusPill> : chat.title}
      </p>
      {chat.running && <Button className="min-h-11" icon={<Square className="size-3.5 fill-current" />} onClick={() => void attempt(() => runtime.stop(chat.id))}>Stop</Button>}
      <Button className="min-h-11" variant={review ? "primary" : "secondary"} onClick={() => openChat(review)}>{review ? "Review" : "Open chat"}</Button>
    </div>
  );
}

function usePhone(ref: React.RefObject<HTMLElement | null>) {
  const [phone, setPhone] = useState(window.innerWidth < 640);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setPhone(element.clientWidth < 640 || element.clientHeight < 400));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return phone;
}

export function Dock() {
  const area = useRef<HTMLDivElement>(null);
  const phone = usePhone(area);
  const panels = useDock(s => s.panels);
  const layout = useDock(s => s.layout);
  const undo = useDock(s => s.undo);
  const collapsed = useDock(s => s.chatCollapsed);
  const phonePanel = useDock(s => s.phonePanel);
  const maximized = useDock(s => s.maximized);
  const ids = useMemo(() => Object.keys(panels), [panels]);
  const chatShown = phone ? phonePanel === CHAT : !collapsed && (maximized ? maximized === CHAT : groupsOf(layout).some(group => group.active === CHAT));
  const title = useCallback((id: string) => panels[id]?.title ?? id, [panels]);
  const body = useCallback((id: string) => <Mounted id={id} />, []);
  return (
    <main className="flex h-dvh flex-col bg-bg text-ink">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface px-4">
        <h1 className="min-w-0 flex-1 truncate text-[0.9375rem] font-medium">Lisbon</h1>
        {!phone && <Button size="sm" variant="ghost" icon={<Undo2 className="size-4" />} disabled={undo?.after !== layout} onClick={() => useDock.getState().undoLayout()}>Undo layout</Button>}
      </header>
      <div ref={area} data-view={phone ? "phone" : "desktop"} data-host={HOST} className="relative min-h-0 flex-1">
        {phone ? <PhoneDock /> : <DesktopDock />}
        {HOST === "layer" && <PanelLayer ids={ids} title={title}>{body}</PanelLayer>}
      </div>
      {!chatShown && <ChatBar />}
    </main>
  );
}
