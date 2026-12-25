// Puts right what earlier versions saved. Calendar, Inbox and Tasks once also held rows and instructions from the assistant.
// Those looked like the person's own mail and events, but nothing could be done with them. And a tile could lose its description.
// Runs when the app starts, and does nothing once there is nothing left.
import { TILE_CATALOG, type TileContent } from "@unswitch/cards/tiles";
import { message } from "../../shared/messages.ts";
import { eventSlot } from "../../shared/pages.ts";
import { accountPageOf, isBuiltInTile, isTileId, type SavedTile, tilesNamedIn } from "../../shared/tiles.ts";
import { updateSchedule } from "../schedules/store.ts";
import { newId, save, user, type UserState } from "../store/db.ts";
import { placeTile, saveTile, takeOut } from "./store.ts";

/** Rows that exist nowhere else. A copy of mail or of an event in a calendar on the page is still where it came from. */
function onlyHere({ pages }: UserState, { content }: SavedTile, now: number): TileContent | undefined {
  if (content.type === "inbox") return content.messages.length && !pages?.inbox?.length ? content : undefined;
  if (content.type !== "calendar") return;
  const known = new Set((pages?.calendar?.sources ?? []).flatMap(source => source.events.map(eventSlot)));
  const events = content.events.filter(event => !known.has(eventSlot(event)));
  // A date without a time lasts until that day is over.
  const over = (time: string) => Date.parse(time) + (time.length === 10 ? 86_400_000 : 0) <= now;
  return events.every(({ start, end }) => over(end ?? start)) ? undefined : { ...content, events };
}

/** The rows as a tile of their own, still with their instructions. */
function ownTile(state: UserState, tile: SavedTile, now: number): SavedTile | undefined {
  const content = onlyHere(state, tile, now), id = newId("tile");
  if (!content || !isTileId(id)) return;
  return { ...tile, id, content, title: tile.title || message(state.settings.locale, content.type === "calendar" ? "tile.otherCalendar" : "tile.otherInbox") };
}

/** How an earlier version put a request for a tile, in the app's languages. What follows is what the person typed. */
const ASKED = ["Make a tile for my Start page: ", "Crie um bloco para meu Início: ", "Създай плочка за моето Начало: "];

/** The person's own words for a tile whose description was held back, because the assistant had read something before it wrote one. */
function askedFor({ messages }: UserState, { chatId }: SavedTile): string | undefined {
  const [first] = (chatId ? messages[chatId] : undefined)?.filter(item => item.role === "user") ?? [];
  const words = first?.text ?? first?.parts?.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") ?? "";
  const start = ASKED.find(asked => words.startsWith(asked));
  return start && words.slice(start.length).replace(/\n\n\([^\n]*, [a-z]+\)\s*$/, "").trim();
}

export function settleTiles(userId: string, now = Date.now()): void {
  settlePages(userId, now);
  const state = user(userId);
  const asked = new Set<string>();
  for (const tile of (state.tiles ?? []).toSorted((a, b) => a.createdAt - b.createdAt)) {
    // A conversation starts with one request. What it made later was asked for in other words.
    const first = !!tile.chatId && !asked.has(tile.chatId);
    if (tile.chatId) asked.add(tile.chatId);
    if (!first || isBuiltInTile(tile.id) || tile.instructions || tile.proposed || tile.updatedBy !== "assistant") continue;
    const instructions = askedFor(state, tile);
    if (instructions) saveTile(userId, tile.id, { by: "person", instructions });
  }
}

function settlePages(userId: string, now: number): void {
  const state = user(userId);
  for (const tile of state.tiles ?? []) {
    if (tile.id === "tile_tasks" && tile.instructions !== undefined) {
      // Tasks on the page stay until the person moves them to their note.
      const { instructions: _instructions, instructionsAfterReading: _limits, updateChatId: _chat, ...rest } = tile;
      state.tiles = (state.tiles ?? []).map(item => item.id === tile.id ? rest : item);
      save();
    }
    if (!accountPageOf(tile.id)) continue;
    const next = ownTile(state, tile, now);
    takeOut(state, tile.id, next);
    save();
    if (next) placeTile(userId, next.id, TILE_CATALOG[next.content.type].startsAt);
    for (const task of state.schedules) {
      const named = tilesNamedIn(task.prompt);
      if (task.needsImportReview || !named.includes(tile.id)) continue;
      // The task that filled the rows goes on with their new tile. One that only filled this page has nothing left to do.
      if (next) updateSchedule(userId, task.id, { prompt: task.prompt.replaceAll(tile.id, next.id) });
      else if (task.enabled && named.length === 1) updateSchedule(userId, task.id, { enabled: false });
    }
  }
}
