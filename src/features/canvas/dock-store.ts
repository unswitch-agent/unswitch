// The dock open in this window: what the runtime has saved, changes that are not saved yet, and what this window shows.
// Unsaved changes are kept apart from the saved dock, so a change made elsewhere can never silently replace them.
import { sameArrangement, type DockLayout, groupsOf, panelsOf, activatePanel, placePanel, parseLayout, renamePanels, type DockSide } from "@shared/dock-layout";
import type { CostCalculator } from "@shared/cost-calculator";
import { MAX_DOCK_PANELS, type Dock, type DockChange, type DockPanel, type NewDockPanel } from "@shared/docks";
import { create } from "zustand";
import { api, ApiError } from "@/lib/api";
import { t } from "@/lib/i18n";
import { registerLogoutCleanup, useApp } from "@/lib/store";

const SAVE_MS = 500;
const RETRY_MS = 5_000;
const EDIT_RENEW_MS = 5_000;

export interface CalculatorChange { quantity?: number; selected?: string; calculator?: CostCalculator }
interface Pending {
  /** `base` is the revision a change was made from. The runtime refuses it if someone else got there first. */
  layout?: { tree: DockLayout; base: number; tabsOnly: boolean };
  values: Record<string, { base: number; change: CalculatorChange }>;
}
interface Session { id: string; saved: Dock | null; pending: Pending; timer?: number; queue: Promise<unknown>; signIn: number }

interface DockState {
  id: string | null;
  status: "loading" | "ready" | "failed" | "gone";
  /** The saved dock with this window's unsaved changes on top. */
  dock: Dock | null;
  save: "saved" | "saving" | "unsaved" | "conflict";
  /** The arrangement before the last one. It applies only while the layout is still `after`. */
  undo: { before: DockLayout; after: DockLayout } | null;
  /** The panel last used, not counting the chat. New panels open next to it. */
  focused: string | null;
  phonePanel: string | null;
  chatCollapsed: boolean;
  /** The panel filling the desktop dock. It is never saved with the layout. */
  maximized: string | null;
  /** A panel someone else just opened. */
  added: string | null;
}

const EMPTY: DockState = { id: null, status: "loading", dock: null, save: "saved", undo: null, focused: null, phonePanel: null, chatCollapsed: false, maximized: null, added: null };
export const useDock = create<DockState>(() => EMPTY);

let current: Session | null = null;
/** Goes up when the browser is locked. What was not saved before that is never sent after it. */
let signIn = 0;
/** The panel used since the last message. One used long before says nothing about what a new message means. */
let used: string | null = null;
const editing = new Set<string>();
const windowId = crypto.randomUUID();

export const chatPanelOf = (dock: Dock) => dock.panels.find(panel => panel.type === "chat")?.id ?? "";
const hasChanges = ({ layout, values }: Pending) => !!layout || Object.keys(values).length > 0;
const isStale = (saved: Dock, { layout, values }: Pending) => (!!layout && layout.base !== saved.layoutRevision) ||
  Object.entries(values).some(([id, { base }]) => saved.panels.find(panel => panel.id === id)?.revision !== base);
const samePanels = (a: Dock, b: Dock) => a.panels.length === b.panels.length && a.panels.every(panel => b.panels.some(({ id }) => id === panel.id));

function withValues(panel: DockPanel, change: CalculatorChange | undefined): DockPanel {
  if (panel.type !== "calculator" || !change) return panel;
  const base = change.calculator ?? panel.calculator;
  return { ...panel, calculator: { ...base, selected: change.selected ?? base.selected, quantity: { ...base.quantity, value: change.quantity ?? base.quantity.value } } };
}

function draw({ saved, pending }: Session): Dock | null {
  if (!saved) return null;
  const tree = pending.layout?.tree;
  const ids = saved.panels.map(({ id }) => id);
  const fits = tree && panelsOf(tree).length === ids.length && panelsOf(tree).every(id => ids.includes(id));
  return { ...saved, layout: fits ? tree : saved.layout, panels: saved.panels.map(panel => withValues(panel, pending.values[panel.id]?.change)) };
}

function show(session: Session, extra: Partial<DockState> = {}): void {
  if (current !== session) return;
  const dock = draw(session);
  if (!dock) return;
  const has = (id: string | null) => !!id && dock.panels.some(panel => panel.id === id);
  useDock.setState(state => {
    const next = { ...state, ...extra };
    return {
      ...next, status: "ready", dock,
      save: isStale(dock, session.pending) ? "conflict" : extra.save ?? (hasChanges(session.pending) ? "unsaved" : "saved"),
      focused: has(next.focused) ? next.focused : null,
      phonePanel: has(next.phonePanel) ? next.phonePanel : chatPanelOf(dock),
      maximized: has(next.maximized) ? next.maximized : null,
      added: has(next.added) ? next.added : null,
    };
  });
}

/** Requests for one dock run one at a time, so each starts from the revision the last one returned. */
function enqueue<T>(session: Session, work: () => Promise<T>): Promise<T> {
  const run = session.queue.then(work, work);
  session.queue = run.catch(() => undefined);
  return run;
}

/** Takes in the dock as the runtime has it now, including changes made by the assistant or another window. */
async function pull(session: Session): Promise<void> {
  const before = session.saved;
  let next: Dock;
  try {
    next = await api.readDock(session.id);
  } catch (err) {
    if (current !== session) return;
    if (err instanceof ApiError && err.status === 404) useDock.setState({ status: "gone" });
    else if (!before) useDock.setState({ status: "failed" });
    return;
  }
  session.saved = next;
  const { pending } = session;
  // Switching tabs is not worth asking about, and a closed panel has no values left to save.
  if (pending.layout?.tabsOnly && pending.layout.base !== next.layoutRevision) pending.layout = undefined;
  for (const id of Object.keys(pending.values)) if (!next.panels.some(panel => panel.id === id)) delete pending.values[id];
  if (!before) return show(session, { phonePanel: next.panels.find(panel => panel.type !== "chat")?.id ?? null });
  const added = next.panels.findLast(panel => !before.panels.some(({ id }) => id === panel.id))?.id;
  const moved = before.layoutRevision !== next.layoutRevision && samePanels(before, next) && !sameArrangement(before.layout, next.layout);
  show(session, { ...(added ? { added } : {}), ...(moved ? { undo: { before: before.layout, after: next.layout } } : {}) });
}

async function push(session: Session): Promise<void> {
  window.clearTimeout(session.timer);
  const { saved, pending } = session;
  if (session.signIn !== signIn || !saved || !hasChanges(pending) || isStale(saved, pending)) return;
  const { layout } = pending;
  const values = Object.entries(pending.values);
  const changes: DockChange[] = values.map(([panelId, { base, change }]) => ({ op: "set", panelId, revision: base, ...change }));
  if (layout) changes.push({ op: "arrange", layout: layout.tree });
  show(session, { save: "saving" });
  try {
    const next = await api.changeDock(session.id, { changes, ...(layout ? { layoutRevision: layout.base } : {}) });
    session.saved = next;
    // Anything changed while this was being saved now builds on what was just saved.
    if (pending.layout === layout) pending.layout = undefined;
    else if (pending.layout) pending.layout.base = next.layoutRevision;
    for (const [id, sent] of values) {
      const later = pending.values[id];
      if (later === sent) delete pending.values[id];
      else if (later) later.base = next.panels.find(panel => panel.id === id)?.revision ?? later.base;
    }
    show(session);
    if (hasChanges(pending)) schedule(session);
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) return pull(session);
    if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
      // The change itself can't be saved, so go back to what is.
      useApp.getState().toast(err.message, "bad");
      session.pending = { values: {} };
      return pull(session);
    }
    show(session);
    schedule(session, RETRY_MS);
  }
}

const flush = (session: Session) => enqueue(session, () => push(session));
function schedule(session: Session, wait = SAVE_MS): void {
  window.clearTimeout(session.timer);
  if (session.signIn === signIn) session.timer = window.setTimeout(() => void flush(session), wait);
}

export function openDock(id: string): () => void {
  const session: Session = { id, saved: null, pending: { values: {} }, queue: Promise.resolve(), signIn };
  current = session;
  used = null;
  useDock.setState({ ...EMPTY, id });
  void enqueue(session, () => pull(session));
  const leaving = () => void flush(session);
  const renew = window.setInterval(() => { for (const panelId of editing) announce(session.id, panelId, true); }, EDIT_RENEW_MS);
  window.addEventListener("pagehide", leaving);
  return () => {
    window.removeEventListener("pagehide", leaving);
    window.clearInterval(renew);
    void flush(session);
    for (const panelId of editing) announce(session.id, panelId, false);
    editing.clear();
    if (current === session) { current = null; useDock.setState(EMPTY); }
  };
}
registerLogoutCleanup(() => { signIn++; current = null; editing.clear(); useDock.setState(EMPTY); });

/** Called when the runtime announces a change. Our own saves come back this way too and are already here. */
export function dockChanged(revision: number | undefined): void {
  const session = current;
  if (!session) return;
  if (revision === 0) return useDock.setState({ status: "gone" });
  void enqueue(session, async () => {
    if (revision === undefined || revision > (session.saved?.revision ?? 0)) await pull(session);
  });
}

export const settleDock = async () => { if (current) await flush(current); };

/** Drops this window's unsaved changes, or tries again after a failed load. */
export function reloadDock(): void {
  const session = current;
  if (!session) return;
  session.pending = { values: {} };
  void enqueue(session, () => pull(session));
}

/** Makes a change that needs no local preview. A layout that moved on in the meantime is read again once. */
export const changeDock = (changes: DockChange[]): Promise<Dock | null> => dockChanger()(changes);

/** Changes the dock that is open now, also when another one is open by the time the change is ready. */
export function dockChanger(): (changes: DockChange[]) => Promise<Dock | null> {
  const session = current;
  return async changes => session && session.signIn === signIn ? changeIn(session, changes) : null;
}

async function changeIn(session: Session, changes: DockChange[]): Promise<Dock | null> {
  await flush(session);
  return enqueue(session, async () => {
    for (let attempt = 0; session.saved; attempt++) {
      try {
        const next = await api.changeDock(session.id, { changes, layoutRevision: session.saved.layoutRevision });
        const { pending } = session;
        if (pending.layout) pending.layout = samePanels(session.saved, next) ? { ...pending.layout, base: next.layoutRevision } : undefined;
        session.saved = next;
        show(session);
        return next;
      } catch (err) {
        if (attempt === 0 && err instanceof ApiError && err.status === 409) { await pull(session); continue; }
        useApp.getState().toast(err instanceof Error ? err.message : t("canvas.changeFailed"), "bad");
        return null;
      }
    }
    return null;
  });
}

const shows = (item: DockPanel, panel: NewDockPanel) => (item.type === "note" && panel.type === "note" && item.path === panel.path) ||
  (item.type === "file" && panel.type === "file" && item.artifactId === panel.artifactId);

const COLUMN_PX = 400;

/** A new panel gets its own space while there is room to see it beside the others. After that it joins the panel last used. */
function placeFor(dock: Dock, focused: string | null): { side: DockSide; beside: string } {
  const chat = chatPanelOf(dock);
  const groups = groupsOf(dock.layout).filter(({ panels }) => !panels.includes(chat));
  const near = groups.find(({ panels }) => focused && panels.includes(focused)) ?? groups.at(-1);
  if (!near) return { side: "right", beside: chat };
  if (groups.length > 1) return { side: "tabs", beside: near.active };
  const width = document.querySelector("[data-dock-view]")?.clientWidth ?? 0;
  return { side: width >= 3 * COLUMN_PX ? "right" : "below", beside: near.active };
}

/** Opens a panel for the person and goes to it. */
export async function openPanel(panel: NewDockPanel): Promise<void> {
  const { dock, focused } = useDock.getState();
  if (!dock) return;
  const before = dock.panels.map(({ id }) => id);
  const next = await changeDock([{ op: "open", panel, ...placeFor(dock, focused) }]);
  const opened = next?.panels.find(({ id }) => !before.includes(id)) ?? next?.panels.find(item => shows(item, panel));
  if (opened) showPanel(opened.id);
}

/** Puts another file in a panel, in the same place. The panel remembers the one it showed. */
export async function putInPanel(panelId: string, artifactId: string): Promise<void> {
  if (await changeDock([{ op: "point", panelId, artifactId }])) showPanel(panelId);
}

/** Shows a result or note from the chat as a panel. False when this dock can't hold it, so it opens beside the dock. */
export function showHere(panel: NewDockPanel, into?: string): boolean {
  const { dock } = useDock.getState();
  if (!dock) return false;
  const open = dock.panels.find(item => shows(item, panel));
  if (open) { showPanel(open.id); return true; }
  const { artifacts, toast } = useApp.getState();
  if (panel.type === "file" && (artifacts.find(({ id }) => id === panel.artifactId)?.projectId ?? null) !== dock.projectId) return false;
  // Another version of what a panel shows goes back to that panel.
  if (panel.type === "file" && panel.artifactId && into && dock.panels.some(({ id, type }) => id === into && type === "file")) {
    void putInPanel(into, panel.artifactId);
    return true;
  }
  if (dock.panels.length >= MAX_DOCK_PANELS) { toast(t("canvas.fullHere", { count: MAX_DOCK_PANELS })); return false; }
  void openPanel(panel);
  return true;
}

export function arrange(tree: DockLayout): void {
  const session = current;
  const { dock } = useDock.getState();
  if (!session?.saved || !dock) return;
  const tabsOnly = sameArrangement(dock.layout, tree);
  if (tabsOnly && groupsOf(tree).every(({ active }, index) => active === groupsOf(dock.layout)[index]?.active)) return;
  const { layout } = session.pending;
  session.pending.layout = { tree, base: layout?.base ?? session.saved.layoutRevision, tabsOnly: tabsOnly && (layout?.tabsOnly ?? true) };
  const { undo } = useDock.getState();
  show(session, { undo: tabsOnly ? undo && { ...undo, after: tree } : { before: dock.layout, after: tree } });
  schedule(session);
}

export function movePanel(panelId: string, side: DockSide, beside: string): void {
  const { dock } = useDock.getState();
  if (dock) arrange(placePanel(dock.layout, panelId, side, beside));
}

export function showPanel(panelId: string): void {
  const { dock, maximized } = useDock.getState();
  if (!dock) return;
  const chat = panelId === chatPanelOf(dock);
  useDock.setState(state => ({ phonePanel: panelId, added: state.added === panelId ? null : state.added, maximized: maximized === panelId ? panelId : null,
    ...(chat ? { chatCollapsed: false } : {}) }));
  markUsed(panelId);
  arrange(activatePanel(dock.layout, panelId));
}

/** Called when the person clicks, types in or opens a panel. */
export function markUsed(panelId: string): void {
  const { dock, focused } = useDock.getState();
  if (!dock || panelId === chatPanelOf(dock)) return;
  used = panelId;
  if (focused !== panelId) useDock.setState({ focused: panelId });
}

export function takeUsed(): { panelId?: string } {
  const panelId = used;
  used = null;
  return panelId ? { panelId } : {};
}

export const canUndo = ({ undo, dock }: DockState) => !!undo && !!dock && sameArrangement(undo.after, dock.layout);
export function undoLayout(): void {
  const state = useDock.getState();
  if (!state.undo || !canUndo(state)) return;
  arrange(state.undo.before);
  useDock.setState({ undo: null });
}

/** A value is saved as soon as it is let go. Until then it is only a preview inside its panel. */
export function setCalculator(panelId: string, change: CalculatorChange): void {
  const session = current;
  const panel = session?.saved?.panels.find(({ id }) => id === panelId);
  if (!session || !panel) return;
  const before = session.pending.values[panelId];
  session.pending.values[panelId] = { base: before?.base ?? panel.revision, change: change.calculator ? change : { ...before?.change, ...change } };
  show(session);
  void flush(session);
}

/** Keeps this window's unsaved changes in a new dock and leaves the original as the other person left it. */
export async function saveAsCopy(name: string): Promise<string | null> {
  const session = current;
  if (!session?.saved) return null;
  const { saved, pending } = session;
  try {
    const copy = await api.copyDock(session.id, { name, keepLinks: true, projectId: saved.projectId });
    const ids = new Map(saved.panels.map((panel, index) => [panel.id, copy.panels[index]?.id ?? ""]));
    const changes: DockChange[] = [];
    for (const [id, { change }] of Object.entries(pending.values)) {
      const panel = copy.panels.find(item => item.id === ids.get(id));
      if (panel) changes.push({ op: "set", panelId: panel.id, revision: panel.revision, ...change });
    }
    if (pending.layout) {
      const tree = renamePanels(pending.layout.tree, ids);
      try {
        changes.push({ op: "arrange", layout: parseLayout(tree, copy.panels.map(({ id }) => id)) });
      } catch {
        // Panels were opened or closed meanwhile, so the old arrangement no longer fits. The values still do.
      }
    }
    if (changes.length) await api.changeDock(copy.id, { changes, layoutRevision: copy.layoutRevision });
    session.pending = { values: {} };
    return copy.id;
  } catch (err) {
    useApp.getState().toast(err instanceof Error ? err.message : t("canvas.changeFailed"), "bad");
    return null;
  }
}

function announce(dockId: string, panelId: string, active: boolean): void {
  // The runtime forgets an edit by itself, so a lost message only means the assistant waits a little or not at all.
  void api.setDockEditing(dockId, { panelId, windowId, active }).catch(() => undefined);
}

/** Tells the assistant to leave a panel alone while something in it is unfinished. */
export function setEditing(panelId: string, active: boolean): void {
  if (!current || editing.has(panelId) === active) return;
  if (active) editing.add(panelId);
  else editing.delete(panelId);
  announce(current.id, panelId, active);
}
