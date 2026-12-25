// What the person is on: the open message, the ones with a tick, an event, a task, or simply everything in view. The page's
// message box sends it along, so “answer this” needs no explanation.
import { MAX_ABOUT, type ChatAbout } from "@shared/chat-about";
import type { TileContent } from "@unswitch/cards/tiles";
import { at, endOf } from "@unswitch/cards/tiles";
import type { SavedTile } from "@shared/tiles";
import type { MessageKey } from "@/lib/i18n";
import type { PageT } from "./usePageT";

export interface PageFocus {
  /** The open message, or the picked event or task. */
  picked?: string;
  /** Messages with a tick. */
  chosen: readonly string[];
  /** Another folder than the inbox, with the messages it shows. */
  folder?: { name: string; messages: readonly { id: string; subject: string }[] };
  /** The days a calendar shows. */
  from?: number;
  to?: number;
}
export const NOTHING: PageFocus = { chosen: [] };
export type SetFocus = (part: Partial<PageFocus>) => void;


const quoted = (words: string) => `“${words.length > 60 ? `${words.slice(0, 58).trimEnd()}…` : words}”`;

export function aboutPage(tile: SavedTile, content: TileContent, name: string, { picked, chosen, folder, from, to }: PageFocus, t: PageT, words: (key: MessageKey) => string, locale: string): ChatAbout {
  const own = (label: string, rest?: Omit<ChatAbout, "tile" | "label">): ChatAbout => ({ tile: tile.id, label: label.replace(/\p{Cc}+/gu, " ").slice(0, 200), ...rest });
  if (content.type === "inbox") {
    const messages = folder?.messages ?? content.messages;
    const ticked = messages.filter(message => chosen.includes(message.id)), open = messages.find(message => message.id === picked);
    if (ticked.length > 1) return own(t("about.messages", { count: ticked.length }), { ids: ticked.map(message => message.id).slice(0, MAX_ABOUT) });
    const one = ticked[0] ?? open;
    if (one) return own(quoted(one.subject), { ids: [one.id] });
    if (messages.length) return own(t("about.list", { folder: folder?.name ?? name, count: Math.min(messages.length, MAX_ABOUT) }), { ids: messages.map(message => message.id).slice(0, MAX_ABOUT), whole: true });
  }
  if (content.type === "calendar") {
    const event = content.events.find(item => item.id === picked);
    if (event) return own(quoted(event.title), { ids: [event.id] });
    if (from !== undefined && to !== undefined) {
      const start = new Date(from), last = new Date(to - 1);
      const range = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).formatRange(start, last);
      const count = content.events.filter(item => at(item.start).getTime() < to && endOf(item).getTime() > from).length;
      return own(t("about.events", { range, count }), { whole: true, from: start.toISOString(), to: new Date(to).toISOString() });
    }
  }
  if (content.type === "tasks") {
    const task = content.items.find(item => item.id === picked);
    if (task) return own(quoted(task.title), { ids: [task.id] });
    if (content.items.length) return own(t("about.tasks", { count: content.items.length }), { whole: true });
    // The note may hold a list that isn't tasks yet.
    if (tile.id === "tile_tasks") return own(name, { whole: true });
  }
  return own(name || words("tile.untitled"));
}
