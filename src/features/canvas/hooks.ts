// What the Canvas page does over time: opening a dock, following changes, and telling the runtime what is being edited.
import type { Dock, DockSummary } from "@shared/docks";
import { isRecord } from "@shared/record";
import type { NoteTreeNode } from "@shared/types";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useLocation, useNavigate } from "react-router";
import { api } from "@/lib/api";
import { linkDock, useDockHere } from "@/lib/dock-link";
import { useApp } from "@/lib/store";
import { dockChanged, openDock, setEditing, settleDock, showHere, takeUsed, useDock } from "./dock-store";

/** Opens a dock and keeps it up to date with the assistant and other windows. */
export function useOpenDock(id: string): void {
  const revisions = useApp(s => s.dockRevisions);
  useEffect(() => openDock(id), [id]);
  const seen = useRef(revisions);
  useEffect(() => {
    const before = seen.current;
    seen.current = revisions;
    if (before === revisions) return;
    // An emptied list means the live connection was lost for a while, so anything may have changed.
    if (!(id in revisions)) { if (id in before || !Object.keys(revisions).length) dockChanged(undefined); }
    else if (revisions[id] !== before[id]) dockChanged(revisions[id]);
  }, [id, revisions]);
}

/** The assistant leaves a panel alone while someone is changing it here. */
export function useEditing(panelId: string, active: boolean): void {
  useEffect(() => { setEditing(panelId, active); }, [panelId, active]);
  useEffect(() => () => setEditing(panelId, false), [panelId]);
}

/** Messages from this page say which panel the person used since the one before. Leaving the dock ends that. */
export function useDockFocus(dockId: string, chatId: string | null): void {
  useEffect(() => chatId ? linkDock({ chatId, focus: () => ({ dockId, ...takeUsed() }), settle: settleDock }) : undefined, [chatId, dockId]);
}

/** Lets the chat open its results and notes as panels here, and brings in one carried over from another page. */
export function useResultsHere(dock: Dock): void {
  const { panels } = dock;
  useEffect(() => {
    const files = new Map(panels.flatMap(panel => panel.type === "file" && panel.artifactId ? [[panel.id, panel.artifactId] as const] : []));
    const shown = useDockHere.getState().dock?.files;
    // Most changes to a dock leave its files alone, and then the cards in the chat have nothing to redraw.
    if (shown?.size !== files.size || [...files].some(([id, file]) => shown.get(id) !== file)) useDockHere.setState({ dock: { files, show: showHere } });
  }, [panels]);
  useEffect(() => () => useDockHere.setState({ dock: null }), []);
  const { state, pathname } = useLocation();
  const navigate = useNavigate();
  const brought: unknown = isRecord(state) ? state.artifactId : undefined;
  useEffect(() => {
    if (typeof brought !== "string") return;
    // Forgotten first, so reloading the page doesn't open a panel the person has closed.
    void navigate(pathname, { replace: true });
    useApp.getState().openArtifact(brought);
  }, [brought, navigate, pathname]);
}

/** The notice about a new panel goes away once that panel has been in view for a moment. */
export function useAddedNotice(inView: boolean): void {
  useEffect(() => {
    if (!inView) return;
    const timer = window.setTimeout(() => useDock.setState({ added: null }), 4_000);
    return () => window.clearTimeout(timer);
  }, [inView]);
}

export type Shape = "wide" | "narrow" | "phone";
const shapeOf = (width: number, height: number): Shape => width < 640 || height < 400 ? "phone" : width < 1024 ? "narrow" : "wide";

/** Decides by the space the dock has, not the window, because the sidebar takes some of it. */
export function useShape(ref: RefObject<HTMLElement | null>): Shape {
  const [shape, setShape] = useState<Shape>(() => shapeOf(window.innerWidth, Infinity));
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(() => { if (element.clientWidth) setShape(shapeOf(element.clientWidth, element.clientHeight)); });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return shape;
}

/** Scrolls the phone switcher so the current panel's button can be seen. */
export function useInView(current: string): RefObject<HTMLButtonElement | null> {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => { void ref.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [current]);
  return ref;
}

export function useDocks(): { docks: DockSummary[] | null; failed: boolean; reload: () => void } {
  const revisions = useApp(s => s.dockRevisions);
  // The switch shows as on before the runtime has saved it, and until then the list is refused. The saved settings are a new object.
  const settings = useApp(s => s.settings);
  const [docks, setDocks] = useState<DockSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  const reload = useCallback(() => {
    const request = ++latest.current;
    useApp.getState().listDocks().then(list => { if (request === latest.current) { setDocks(list); setFailed(false); } },
      () => { if (request === latest.current) setFailed(true); });
  }, []);
  useEffect(reload, [reload, revisions, settings]);
  return { docks, failed, reload };
}

const notesIn = (nodes: NoteTreeNode[]): string[] => nodes.flatMap(node => node.kind === "note" ? [node.path] : notesIn(node.children ?? []));

/** Paths of every note, or null while they load. */
export function useNotePaths(): { paths: string[] | null; failed: boolean } {
  const [paths, setPaths] = useState<string[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let shown = true;
    api.getNotes().then(({ workspace }) => {
      if (!shown) return;
      setFailed(Boolean(workspace.vaultIssue));
      setPaths(notesIn(workspace.tree));
    }, () => { if (shown) setFailed(true); });
    return () => { shown = false; };
  }, []);
  return { paths, failed };
}
