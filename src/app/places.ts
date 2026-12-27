import type { TileTone } from "@unswitch/cards/tiles";
import { Brain, CalendarClock, CalendarDays, Files, FolderClosed, Hammer, Inbox, LayoutGrid, ListChecks, type LucideIcon, NotebookPen, PanelsTopLeft, Plug, Settings, SquarePen, Sun, Sunrise, Target, Wand } from "lucide-react";
import { brandCopy } from "@shared/brand";
import { PIN_ICONS, type PinIcon } from "@shared/pins";
import { type AppTabName, type AppTileName, isAppTab, readStart, STARTER_LAYOUT, type StartLayout, type StartTab, type StartTileName, writeStart } from "@shared/start-layout";
import { BUILT_IN_TILES, isBuiltInTile, isTileId, type SavedTile, typeOfTile } from "@shared/tiles";
import { type MessageKey, useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { TYPE_ICONS, tilePath, useTileName } from "@/features/tiles/savedTiles";

interface Place { label: MessageKey; icon: LucideIcon; to: string; tone: TileTone }

/** Every page and app tile, with one name, icon and address wherever it is shown. */
export const PLACES: Record<AppTileName | AppTabName, Place> = {
  start: { label: "nav.start", icon: LayoutGrid, to: "/start", tone: "accent" },
  brief: { label: "today.item.brief", icon: Sunrise, to: "/today", tone: "accent" },
  goals: { label: "start.goals", icon: Target, to: "/today", tone: "paper" },
  jobs: { label: "start.jobs", icon: Hammer, to: "/today", tone: "deep" },
  chat: { label: "start.chats", icon: SquarePen, to: "/", tone: "tint" },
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

export interface Found { name: string; icon: LucideIcon; to: string; saved?: SavedTile }

/** The name, icon and address of a tab or tile. Nothing comes back for one that is turned off or was removed, and its place in the Start file stays. */
export function usePlaces(): (name: StartTab | StartTileName) => Found | null {
  const t = useT();
  const tiles = useApp(s => s.tiles);
  const canvas = useApp(s => s.settings.canvas === true);
  const nameOf = useTileName();
  return name => {
    if (isTileId(name)) {
      const saved = tiles.find(tile => tile.id === name);
      return saved ? { name: nameOf(saved), icon: TILE_ICONS[name] ?? TYPE_ICONS[typeOfTile(saved)], to: tilePath(name), saved } : null;
    }
    if (name === "canvas" && !canvas) return null;
    const { label, icon, to } = PLACES[name];
    return { name: t(label), icon, to };
  };
}

/** The page an address is for. */
export function pageAt(pathname: string): StartTab | undefined {
  const [first = "", second, ...rest] = pathname.replace(/\/+$/, "").split("/").slice(1);
  if (first === "tile" && second && !rest.length) return isTileId(second) ? second : undefined;
  if (second !== undefined) return undefined;
  if (isAppTab(first)) return first;
  return Object.keys(BUILT_IN_TILES).filter(isBuiltInTile).find(id => tilePath(id) === `/${first}`);
}

export interface PinApp { pin: string; name: string; icon: PinIcon }

/** What a view is called and looks like as an app of its own. Start is all of Unswitch, so it has that name. */
export function usePinApps(): (view: StartTab) => PinApp | null {
  const placeOf = usePlaces();
  const locale = useLocale();
  return view => {
    const place = placeOf(view);
    if (!place) return null;
    const picture = place.saved ? typeOfTile(place.saved) : view;
    return { pin: isBuiltInTile(view) ? view.slice("tile_".length) : view, name: view === "start" ? brandCopy(locale).name : place.name, icon: PIN_ICONS.find(icon => icon === picture) ?? "list" };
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
