// Keeps Dockview and the saved layout in step. Dockview draws groups, tabs and drags. The dock store decides what is saved.
import { groupsOf, panelsOf, sameArrangement, type DockLayout } from "@shared/dock-layout";
import type { Dock } from "@shared/docks";
import type { DockviewApi, IDockviewHeaderActionsProps } from "dockview-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { arrange, chatPanelOf, showPanel, useDock } from "./dock-store";
import { fromDockview, toDockview, twoGroups, withChat, withoutChat } from "./layout-view";
import { placePanels } from "./panel-layer";

const same = (a: DockLayout, b: DockLayout) => sameArrangement(a, b) && groupsOf(a).every((group, index) => group.active === groupsOf(b)[index]?.active);
const setDragging = (on: boolean) => { document.querySelector("[data-dock-view]")?.toggleAttribute("data-dragging", on); };

const tabBars = () => document.querySelectorAll<HTMLElement>(".canvas-dock .dv-tabs-container");
/** With more tabs than fit, Dockview can leave the open one out of sight. */
const revealTabs = () => requestAnimationFrame(() => {
  for (const tabs of tabBars()) {
    const tab = tabs.querySelector(".dv-active-tab")?.getBoundingClientRect();
    const view = tabs.getBoundingClientRect();
    if (tab && tab.right > view.right) tabs.scrollLeft += tab.right - view.right;
    if (tab && tab.left < view.left) tabs.scrollLeft -= view.left - tab.left;
  }
});

/** Collapsing the chat hides it from the drawing. The saved layout keeps its place. */
export const visibleLayout = (dock: Dock, collapsed: boolean) =>
  collapsed && dock.panels.length > 1 ? withoutChat(dock.layout, chatPanelOf(dock)) : dock.layout;

export function useMaximized(group: IDockviewHeaderActionsProps["api"], container: DockviewApi): boolean {
  const [maximized, setMaximized] = useState(group.isMaximized());
  useEffect(() => {
    const change = container.onDidMaximizedGroupChange(() => setMaximized(group.isMaximized()));
    return () => change.dispose();
  }, [group, container]);
  return maximized;
}

function useDragEnd(): void {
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
}

/** Returns what to do once Dockview is ready. */
export function useDockview(dock: Dock, narrow: boolean): (api: DockviewApi) => void {
  const collapsed = useDock(s => s.chatCollapsed);
  const maximized = useDock(s => s.maximized);
  const focused = useDock(s => s.focused);
  const layout = useMemo(() => {
    const visible = visibleLayout(dock, collapsed);
    return narrow ? twoGroups(visible, chatPanelOf(dock), focused) : visible;
  }, [dock, collapsed, narrow, focused]);
  const dockview = useRef<DockviewApi | null>(null);
  const last = useRef<DockLayout | null>(null);
  const latest = useRef({ dock, collapsed, narrow, layout });
  latest.current = { dock, collapsed, narrow, layout };

  const draw = useCallback((next: DockLayout) => {
    const api = dockview.current;
    if (!api || (last.current && same(last.current, next))) return;
    // A maximized panel stays put while the assistant changes others. Leaving it draws the latest layout.
    const { maximized: only } = useDock.getState();
    if (only && api.hasMaximizedGroup() && panelsOf(next).includes(only)) return;
    last.current = next;
    api.fromJSON(toDockview(next, api.width || 1200, api.height || 800, useDock.getState().focused), { reuseExistingPanels: true });
    placePanels();
  }, []);
  useEffect(() => draw(layout), [draw, layout]);
  useEffect(() => {
    // The buttons beside the tabs appear a moment later and leave less room for them.
    const observer = new ResizeObserver(revealTabs);
    for (const tabs of tabBars()) observer.observe(tabs);
    return () => observer.disconnect();
  }, [layout]);
  useEffect(() => { if (!maximized && dockview.current?.hasMaximizedGroup()) dockview.current.exitMaximizedGroup(); }, [maximized]);

  useDragEnd();

  const changed = (api: DockviewApi) => {
    placePanels();
    const now = latest.current;
    const before = last.current;
    const next = api.hasMaximizedGroup() || !before ? undefined : fromDockview(api.toJSON(), panelsOf(before));
    if (!next || !before || same(before, next)) return;
    last.current = next;
    if (now.narrow && groupsOf(visibleLayout(now.dock, now.collapsed)).length > 2) {
      // Groups were joined to fit this window, so only the chosen tab carries over to the saved layout.
      const chosen = groupsOf(next).find(({ active }) => !groupsOf(before).some(group => group.active === active))?.active;
      if (chosen) showPanel(chosen);
      return;
    }
    if (!now.collapsed || now.dock.panels.length < 2) return arrange(next);
    if (!sameArrangement(before, next)) arrange(withChat(next, now.dock.layout, chatPanelOf(now.dock)));
  };

  return api => {
    dockview.current = api;
    last.current = null;
    draw(latest.current.layout);
    api.onDidMaximizedGroupChange(({ isMaximized, group }) => {
      useDock.setState({ maximized: isMaximized ? group.activePanel?.id ?? null : null });
      if (isMaximized) return;
      // Dockview can come back with other sizes if the window or chat bar changed meanwhile, so draw our layout again.
      last.current = null;
      queueMicrotask(() => draw(latest.current.layout));
    });
    // Dockview draws where a tab will land, so the panels sit behind it for as long as a drag lasts.
    api.onWillDragPanel(() => setDragging(true));
    api.onWillDragGroup(() => setDragging(true));
    api.onDidActivePanelChange(event => {
      const id = event.panel?.id;
      if (!id) return;
      revealTabs();
      useDock.setState(state => ({ phonePanel: id, maximized: state.maximized && id, ...(state.dock && id !== chatPanelOf(state.dock) ? { focused: id } : {}) }));
    });
    api.onDidLayoutChange(() => changed(api));
  };
}
