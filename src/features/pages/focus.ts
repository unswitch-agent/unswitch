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
  /** Messages or tasks with a tick. */
  chosen: readonly string[];
  /** Another folder than the inbox, with the messages it shows. */
  folder?: { name: string; messages: readonly { id: string; subject: string }[] };
  /** The days a calendar shows. */
  from?: number;
  to?: number;
}
/** An event, a task or a message, whose title is its subject. */
export interface Picked { id: string; title: string }
export const NOTHING: PageFocus = { chosen: [] };
export type SetFocus = (part: Partial<PageFocus>) => void;

const quoted = (words: string) => `“${words.length > 60 ? `${words.slice(0, 58).trimEnd()}…` : words}”`;

const naming = (label: string) => label.replace(/\p{Cc}+/gu, " ").slice(0, 200);

/** What someone picked themselves: one by its name, several by how many there are. */
export function aboutPicked(tile: string, kind: "messages" | "tasks", items: readonly Picked[], t: PageT): ChatAbout {
  const [first] = items, ids = items.slice(0, MAX_ABOUT).map(({ id }) => id);
  return { tile, label: naming(first && items.length === 1 ? quoted(first.title) : t(`about.${kind}`, { count: ids.length })), ids };
}

export function aboutPage(tile: SavedTile, content: TileContent, name: string, { picked, chosen, folder, from, to }: PageFocus, t: PageT, words: (key: MessageKey) => string, locale: string): ChatAbout {
  const own = (label: string, rest?: Omit<ChatAbout, "tile" | "label">): ChatAbout => ({ tile: tile.id, label: naming(label), ...rest });
  if (content.type === "inbox") {
    const messages = folder?.messages ?? content.messages;
    const ticked = messages.filter(message => chosen.includes(message.id)), open = messages.find(message => message.id === picked);
    const mine = ticked.length ? ticked : open ? [open] : [];
    if (mine.length) return aboutPicked(tile.id, "messages", mine.map(({ id, subject }) => ({ id, title: subject })), t);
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
    const ticked = content.items.filter(item => chosen.includes(item.id)), task = content.items.find(item => item.id === picked);
    const mine = ticked.length ? ticked : task ? [task] : [];
    if (mine.length) return aboutPicked(tile.id, "tasks", mine, t);
    if (content.items.length) return own(t("about.tasks", { count: content.items.length }), { whole: true });
    // The note may hold a list that isn't tasks yet.
    if (tile.id === "tile_tasks") return own(name, { whole: true });
  }
  return own(name || words("tile.untitled"));
}
