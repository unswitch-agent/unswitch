import { TILE_CATALOG, TILE_TYPES, type TileContent, type TileType } from "@unswitch/cards/tiles";
import { AudioLines, CalendarDays, ChartLine, FileText, Gauge, Hash, Inbox, List, ListChecks, type LucideIcon, NotebookText, Sunrise, TrendingUp } from "lucide-react";
import { isBuiltInTile, isEmptyTile, type SavedTile, scheduleForTile, type TileId, typeOfTile } from "@shared/tiles";
import type { Chat, ScheduledTask } from "@shared/types";
import { type MessageKey, useT } from "@/lib/i18n";
import { useLiveTile } from "@/features/pages/livePages";
import { attempt, useApp } from "@/lib/store";
import { api } from "@/lib/api";

export const TYPE_ICONS: Record<TileType, LucideIcon> = {
  list: List, tasks: ListChecks, inbox: Inbox, calendar: CalendarDays, today: Sunrise, note: NotebookText,
  file: FileText, audio: AudioLines, chart: ChartLine, number: Hash, stats: Gauge, progress: TrendingUp,
};
/** What the assistant can make when asked. A file or recording becomes a tile from the chat it was made in. */
export const MADE_TYPES = TILE_TYPES.filter(type => type !== "file" && type !== "audio");
export type MadeType = (typeof MADE_TYPES)[number];
const BUILT_IN = { tile_calendar: "nav.calendar", tile_tasks: "nav.tasks", tile_inbox: "nav.inbox" } as const satisfies Record<string, MessageKey>;
const PATHS = { tile_calendar: "/calendar", tile_tasks: "/tasks", tile_inbox: "/inbox" } as const;

export const tilePath = (id: TileId): string => isBuiltInTile(id) ? PATHS[id] : `/tile/${id}`;

export function useTileName(): (tile: Pick<SavedTile, "id" | "title">) => string {
  const t = useT();
  return ({ id, title }) => title || (isBuiltInTile(id) ? t(BUILT_IN[id]) : t("tile.untitled"));
}

/** What a tile says while there is nothing on it: how to fill it, or what the person wants to see there. */
export function useShownContent(): (tile: SavedTile, size: string) => TileContent {
  const t = useT();
  const live = useLiveTile();
  const calendars = useApp(s => s.pages.calendar.sources.length > 0), mailboxes = useApp(s => s.pages.inbox.sources.length > 0);
  return (tile, size) => {
    const { content } = live(tile), words = isBuiltInTile(tile.id) ? undefined : tile.instructions ?? t("tile.emptyOther");
    // A connected calendar or mailbox with nothing in it is an answer, not an empty tile.
    return size !== "small" && isEmptyTile(content) && !(calendars && tile.id === "tile_calendar" || mailboxes && tile.id === "tile_inbox")
      ? { type: "note", title: t("tile.empty"), text: words ?? t(content.type === "calendar" ? "tile.emptyCalendar" : content.type === "inbox" ? "tile.emptyInbox" : "tile.emptyTasks") }
      : content;
  };
}

export const toneOf = (tile: SavedTile) => TILE_CATALOG[typeOfTile(tile)].tone;

type Progress = { state: "updating" | "waiting" | "failed"; chatId: string } | { state: "idle" };

function progressOf(tile: SavedTile | undefined, chats: Chat[], schedules: ScheduledTask[]): Progress {
  const task = tile && scheduleForTile(tile.id, schedules);
  for (const chatId of [task?.lastRunChatId, tile?.updateChatId]) {
    const chat = chats.find(item => item.id === chatId);
    if (chat?.waiting) return { state: "waiting", chatId: chat.id };
    if (chat?.running) return { state: "updating", chatId: chat.id };
  }
  const chatId = task?.lastRunChatId;
  if (task?.enabled && chatId && chats.some(chat => chat.id === chatId)) {
    if (task.lastRunStatus === "needs-approval" && !task.stoppedFor?.savedConsent) return { state: "waiting", chatId };
    if (task.lastRunStatus === "error") return { state: "failed", chatId };
  }
  return { state: "idle" };
}

/** Whether the assistant is working on a tile now, and the conversation where it does. */
export function useTileProgress(tile: SavedTile | undefined): Progress {
  const chats = useApp(s => s.chats);
  const schedules = useApp(s => s.schedules);
  return progressOf(tile, chats, schedules);
}

/** Runs one change to a tile. The new version is shown at once and the server's own copy follows. */
export async function changeTile(work: () => Promise<SavedTile>): Promise<SavedTile | undefined> {
  const tile = await attempt(work);
  if (tile) useApp.setState(s => ({ tiles: s.tiles.some(item => item.id === tile.id) ? s.tiles.map(item => item.id === tile.id ? tile : item) : [...s.tiles, tile] }));
  return tile;
}

/** A tick shows straight away and goes back if it can't be saved. */
export async function setStatus(tile: SavedTile, id: string, status: "todo" | "doing" | "done"): Promise<boolean> {
  const { content } = tile;
  const next: TileContent = content.type === "tasks" ? { ...content, items: content.items.map(item => item.id === id ? { ...item, status } : item) }
    : content.type === "list" ? { ...content, items: content.items.map(item => item.id === id ? { ...item, done: status === "done" } : item) } : content;
  const show = (shown: SavedTile) => useApp.setState(s => ({ tiles: s.tiles.map(item => item.id === tile.id ? shown : item) }));
  show({ ...tile, content: next });
  const saved = await changeTile(() => api.updateTile(tile.id, { item: { id, status } }));
  if (!saved) show(tile);
  return !!saved;
}
