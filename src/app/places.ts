import type { TileTone } from "@unswitch/cards/tiles";
import { Brain, CalendarClock, CalendarDays, Files, FolderClosed, Hammer, Inbox, LayoutGrid, ListChecks, type LucideIcon, NotebookPen, PanelsTopLeft, Plug, Settings, SquarePen, Sun, Sunrise, Target, Wand } from "lucide-react";
import { type AppTabName, type AppTileName, readStart, START_TILES, STARTER_LAYOUT, type StartLayout, type StartTab, type StartTileName, writeStart } from "@shared/start-layout";
import { isTileId, type SavedTile } from "@shared/tiles";
import { type MessageKey, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { TYPE_ICONS, tilePath, useTileName } from "@/features/tiles/savedTiles";

interface Place { label: MessageKey; icon: LucideIcon; to: string; tone: TileTone }

/** Every page and app tile, with one name, icon and address wherever it is shown. */
export const PLACES: Record<AppTileName | AppTabName, Place> = {
  start: { label: "nav.start", icon: LayoutGrid, to: "/start", tone: "accent" },
  brief: { label: "today.item.brief", icon: Sunrise, to: "/today", tone: "accent" },
  goals: { label: "start.goals", icon: Target, to: "/today", tone: "paper" },
  jobs: { label: "start.jobs", icon: Hammer, to: "/today", tone: "deep" },
  chat: { label: "nav.newChat", icon: SquarePen, to: "/", tone: "tint" },
  today: { label: "nav.today", icon: Sun, to: "/today", tone: "deep" },
  projects: { label: "nav.projects", icon: FolderClosed, to: "/projects", tone: "tint" },
  schedules: { label: "nav.schedules", icon: CalendarClock, to: "/schedules", tone: "paper" },
  memory: { label: "nav.memory", icon: Brain, to: "/memory", tone: "deep" },
  canvas: { label: "nav.canvas", icon: PanelsTopLeft, to: "/canvas", tone: "accent" },
  files: { label: "nav.files", icon: Files, to: "/files", tone: "accent" },
  notes: { label: "nav.notes", icon: NotebookPen, to: "/notes", tone: "deep" },
  connections: { label: "nav.connections", icon: Plug, to: "/connections", tone: "deep" },
  skills: { label: "nav.skills", icon: Wand, to: "/skills", tone: "tint" },
  settings: { label: "nav.settings", icon: Settings, to: "/settings", tone: "deep" },
};
const TILE_ICONS: Partial<Record<string, LucideIcon>> = { tile_calendar: CalendarDays, tile_tasks: ListChecks, tile_inbox: Inbox };

/** A live tile shows content. A shortcut shows a name and, at most, a count. */
export const isLive = (name: StartTileName) => isTileId(name) || START_TILES[name].some(size => size === "wide");

export interface Found { name: string; icon: LucideIcon; to: string; saved?: SavedTile }

/** The name, icon and address of a tab or tile. Nothing comes back for one that is turned off or was removed, and its place in the Start file stays. */
export function usePlaces(): (name: StartTab | StartTileName) => Found | null {
  const t = useT();
  const tiles = useApp(s => s.tiles);
  const canvas = useApp(s => s.settings.canvas === true);
  const notion = useApp(s => s.settings.notes?.provider === "notion");
  const nameOf = useTileName();
  return name => {
    if (isTileId(name)) {
      const saved = tiles.find(tile => tile.id === name);
      return saved ? { name: nameOf(saved), icon: TILE_ICONS[name] ?? TYPE_ICONS[saved.content.type], to: tilePath(name), saved } : null;
    }
    if ((name === "canvas" && !canvas) || (name === "notes" && notion)) return null;
    const { label, icon, to } = PLACES[name];
    return { name: t(label), icon, to };
  };
}

/** The Start file as it is now. A damaged one shows the original set and is never saved over without a reset. */
export function useStartLayout(): { layout: StartLayout; broken: boolean; save: (layout: StartLayout) => Promise<void> } {
  const file = useApp(s => s.settings.startLayout);
  const read = file ? readStart(file) : null;
  return {
    layout: read ?? STARTER_LAYOUT,
    broken: !!file && !read,
    save: layout => useApp.getState().patchSettings({ startLayout: writeStart(layout) }),
  };
}
