// The assistant's two tile tools: read what is there, and save typed content with what it takes to update it later.
// A tile only shows something. Nothing here sends, asks or decides, and a scheduled run may change only the tiles its task names.
import { arr, bool, int, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { compileTilePrompt, TASK_STATUSES, TILE_CATALOG, TILE_SIZES, TILE_TYPES } from "@unswitch/cards/tiles";
import { translator } from "../../shared/messages.ts";
import { readStart, STARTER_LAYOUT } from "../../shared/start-layout.ts";
import { MAX_TILE_INSTRUCTIONS, tilesNamedIn, type SavedTile, type TileId } from "../../shared/tiles.ts";
import { readRoom } from "../core/read-budget.ts";
import { registerToolProvider, type ToolContext, type ToolOutcome, type ToolSpec } from "../core/tools.ts";
import { copiedEvidence } from "../disclosure/model-transfer.ts";
import { savedFileInScope } from "../files/saved-scope.ts";
import { currentNotesConfig } from "../notes/store.ts";
import { shownPages } from "../pages/shown-accounts.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { findChat, user } from "../store/db.ts";
import { addTab, fromFile, listTiles, parseContent, placeTile, readTile, saveTile, tileEvidence, TileError } from "./store.ts";

const APP = "tiles";
const MADE_HERE = TILE_TYPES.filter(type => type !== "file" && type !== "audio");

const CONTENT = obj({
  type: oneOf(MADE_HERE),
  items: opt(arr(obj({
    id: opt(str()), title: str(), detail: opt(str()), value: opt(str()), done: opt(bool()), status: opt(oneOf(TASK_STATUSES)),
    due: opt(str()), who: opt(str()), group: opt(str()), progress: opt(num()),
  }))),
  messages: opt(arr(obj({ id: opt(str()), from: str(), subject: str(), preview: opt(str()), at: opt(str()), unread: opt(bool()), needsReply: opt(bool()), tag: opt(str()) }))),
  events: opt(arr(obj({ id: opt(str()), title: str(), start: str(), end: opt(str()), place: opt(str()), major: opt(bool()) }))),
  points: opt(arr(obj({ label: opt(str()), value: num() }))),
  headline: opt(str()), title: opt(str()), text: opt(str()), label: opt(str()), value: opt(str()), unit: opt(str()), change: opt(str()), good: opt(bool()), bars: opt(bool()),
});

const failed = (status: string, message: string): ToolOutcome => ({ isError: true, summary: message, text: `Status: ${status}. ${message}` });

/** The tiles a scheduled run may touch, or null in a conversation with the person. */
function allowed(ctx: ToolContext): readonly TileId[] | null {
  if (!ctx.scheduled) return null;
  const state = user(ctx.userId);
  const chat = findChat(state, ctx.chatId);
  return tilesNamedIn(state.schedules.find(task => task.id === chat?.scheduledTaskId)?.prompt ?? "");
}

function outcome(ctx: ToolContext, work: () => ToolOutcome): ToolOutcome {
  if (ctx.liveDelegation) return failed("unavailable", "Tiles can't be used here.");
  try {
    return work();
  } catch (err) {
    if (err instanceof TileError) return failed(err.status, err.message);
    throw err;
  }
}

const names: Partial<Record<string, string>> = { tile_calendar: "Calendar", tile_tasks: "Tasks", tile_inbox: "Inbox" };
const nameOf = (tile: SavedTile) => tile.title || names[tile.id] || tile.id;

/**
 * What the page shows besides the tile. The app reads it for the person's eyes only, so its rows never come back
 * from a tile tool. The tools for calendars and notes give the same data, with their own permission.
 */
function alsoShown(ctx: ToolContext, tile: SavedTile): string | undefined {
  const state = user(ctx.userId);
  const { calendar, inbox } = shownPages(state);
  const calendars = calendar.sources.length, mailboxes = inbox.sources.length;
  if (tile.id === "tile_calendar" && calendars) return `The page also shows ${calendars} connected calendar${calendars === 1 ? "" : "s"}, which the app reads by itself. Don't copy their events here. Use the calendar tools to look at them, and this tile only for what isn't in a calendar.`;
  if (tile.id === "tile_inbox" && mailboxes) return `The page also shows the newest mail from ${mailboxes} connected account${mailboxes === 1 ? "" : "s"}, which the app reads by itself. Don't copy that mail here, and don't schedule anything to keep it up to date. Use the mail tools to look at it, and this tile only for what isn't in those accounts.`;
  if (tile.id === "tile_tasks" && currentNotesConfig(ctx.userId).provider !== "notion") return "The page also shows the checklist in the person's to-do note, which the app reads by itself. Don't copy it here. To add or finish one of those, change the note with the notes tools.";
  return undefined;
}

function describe(ctx: ToolContext, tile: SavedTile): string {
  const { settings } = user(ctx.userId);
  const also = alsoShown(ctx, tile);
  const layout = settings.startLayout ? readStart(settings.startLayout) : STARTER_LAYOUT;
  const size = layout?.tiles.find(item => item.name === tile.id)?.size;
  return [
    `- ${tile.id}: ${nameOf(tile)} (${tile.content.type}, revision ${tile.revision}, ${tile.updatedAt ? `updated ${new Date(tile.updatedAt).toISOString()}` : "empty"}, ${size ? `${size} on Start` : "not on Start"})`,
    also && `  ${also}`,
    tile.instructions && `  Instructions: ${tile.instructions}`,
  ].filter(Boolean).join("\n");
}

/** Instructions written after reading something could carry someone else's words, so the person reads them first. */
const needsReview = (tile: SavedTile | undefined, instructions: unknown, ctx: ToolContext) =>
  instructions !== undefined && !!(ctx.privateDataRead || ctx.externalUntrustedRead) && String(instructions).trim() !== (tile?.instructions ?? "");

export function buildTileTools(): ToolSpec[] {
  return [
    {
      name: "tile_read",
      label: "Read tiles",
      app: APP,
      scheduledConnector: "documents",
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: true,
      sources: () => [APP],
      description: "List the tiles on the person's Start page and in their tabs, or read one in full with its instructions and revision. tile_calendar, tile_tasks and tile_inbox always exist and are the Calendar, Tasks and Inbox pages.",
      parameters: obj({ tile_id: opt(str({ description: "Read this tile in full. Do this before changing it." })) }),
      running: () => "Looking at your tiles",
      run: (args, ctx) => outcome(ctx, () => {
        const state = user(ctx.userId);
        const only = allowed(ctx);
        const tiles = args.tile_id ? [readTile(state, args.tile_id)] : listTiles(state);
        const shown = tiles.filter(tile => !only || only.includes(tile.id));
        if (args.tile_id && !shown.length) return failed("denied", "This scheduled task doesn't name that tile.");
        const room = readRoom(ctx);
        const parts = shown.map(tile => {
          const content = args.tile_id ? JSON.stringify(tile.content) : "";
          const text = [describe(ctx, tile), content && `Content:\n${content.slice(0, room)}`, content.length > room && `Only the first ${room} characters are shown.`].filter(Boolean).join("\n");
          return { text, ...tileEvidence(state, tile) };
        });
        return {
          copiedEvidence: copiedEvidence(parts),
          text: wrapUntrusted("tiles", parts.map(part => part.text).join("\n") || "No tiles.", "the person's saved tiles"),
          summary: args.tile_id && shown[0] ? `Read ${nameOf(shown[0])}` : `Found ${shown.length} tiles`,
        };
      }),
    },
    {
      name: "tile_save",
      label: "Save a tile",
      app: APP,
      scheduledConnector: "documents",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: false,
      description: "Create a tile, or replace what one shows. A new tile goes on Start by itself. Use tile_calendar, tile_tasks or tile_inbox for the person's calendar, tasks and mail instead of making another one. " +
        "For a chart, picture, document or recording already saved in this conversation, pass its file_id instead of content. " +
        "Always write instructions: what the tile shows, which sources and filters it uses, and any rule the person gave, so it can be brought up to date later without this conversation. " +
        "To keep it up to date by itself, also offer a scheduled task whose prompt says to update this tile and includes its tile_id.\n" + compileTilePrompt(MADE_HERE),
      parameters: obj({
        tile_id: opt(str({ description: "Leave out to make a new tile." })),
        revision: opt(int({ description: "From your last tile_read. Needed to change a tile that exists." })),
        title: opt(str({ description: "A short name. Needed for a new tile." })),
        content: opt(CONTENT),
        file_id: opt(str({ description: "Show this saved file instead of content." })),
        instructions: opt(str({ description: "How to bring it up to date later, complete enough to follow on its own." })),
        size: opt(oneOf(TILE_SIZES, { description: "Its size on Start." })),
        tab: opt(bool({ description: "True to also give it a tab across the top, when the person asks for one." })),
      }),
      running: args => `Updating ${typeof args?.title === "string" && args.title ? `“${args.title.slice(0, 40)}”` : "a tile"}`,
      run: (args, ctx) => outcome(ctx, () => {
        const state = user(ctx.userId);
        const chat = findChat(state, ctx.chatId);
        const only = allowed(ctx);
        const before = args.tile_id === undefined ? undefined : readTile(state, args.tile_id);
        if (only && !(before && only.includes(before.id))) return failed("denied", "This scheduled task can only update the tiles it names.");
        if (only && [args.title, args.instructions, args.size, args.tab].some(value => value !== undefined)) return failed("denied", "A scheduled run can change what a tile shows, and nothing else about it.");
        if (before && args.revision === undefined && args.content !== undefined && before.revision > 0) return failed("stale", "Read the tile first and pass its revision.");
        const file = args.file_id === undefined ? undefined : state.artifacts.find(item => item.id === args.file_id && savedFileInScope(state, ctx, item));
        if (args.file_id !== undefined && !file) return failed("unavailable", "That file is not available in this conversation.");
        const later = needsReview(before, args.instructions, ctx);
        const content = file ? fromFile(state, file).content : args.content === undefined ? undefined : parseContent(args.content);
        const tile = saveTile(ctx.userId, before?.id, {
          by: "assistant", chat,
          ...(content ? { content, artifactId: file?.id ?? null } : {}),
          ...(args.title === undefined ? {} : { title: String(args.title) }),
          ...(args.instructions === undefined || later ? {} : { instructions: String(args.instructions) }),
          ...(args.revision === undefined ? {} : { revision: args.revision }),
        });
        const notes: string[] = [];
        if (args.size || !before) {
          const placed = placeTile(ctx.userId, tile.id, args.size ?? TILE_CATALOG[tile.content.type].startsAt);
          if (!placed) notes.push("It is saved, but Start's layout could not be read, so it is not on Start.");
        }
        if (args.tab === true && !addTab(ctx.userId, tile.id)) notes.push("There is no room for another tab.");
        if (later) notes.push("Its instructions are not saved, because they were written after reading something. Call tile_instructions with this tile_id, which shows them to the person first.");
        else if (!tile.instructions) notes.push("It has no instructions yet, so it can't be brought up to date later. Save them with this tile_id.");
        return { text: [`Status: ok. ${tile.id} is saved at revision ${tile.revision}.`, ...notes].join(" "), summary: before ? `Updated ${nameOf(tile)}` : `Made ${nameOf(tile)}`, tileId: tile.id, confirmedAction: true };
      }),
    },
    {
      // Only offered while the person is in the conversation.
      name: "tile_instructions",
      label: "Save how a tile is updated",
      app: APP,
      scheduledConnector: "documents",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: false,
      description: "Save a tile's instructions when tile_save says the person must read them first. Always asks.",
      parameters: obj({ tile_id: str(), instructions: str() }),
      running: () => "Saving how a tile is updated",
      review: (args, ctx) => {
        const state = user(ctx.userId);
        const tile = listTiles(state).find(item => item.id === args.tile_id);
        const written = String(args.instructions ?? "").trim();
        if (!tile) return { outcome: "refuse", reason: "That tile no longer exists. Call tile_read.", retryable: true };
        if (!written || written.length > MAX_TILE_INSTRUCTIONS) return { outcome: "refuse", reason: `Write between 1 and ${MAX_TILE_INSTRUCTIONS} characters.`, retryable: true };
        return { outcome: "ask", request: {
          kind: "write", app: APP, noAlways: true, oneTimeReason: "ungrantable-action",
          title: translator(state.settings.locale)("tile.review", { title: nameOf(tile).slice(0, 80) }), fields: [], body: written,
        } };
      },
      run: (args, ctx) => outcome(ctx, () => {
        if (ctx.scheduled) return failed("denied", "A scheduled run can change what a tile shows, but not its instructions.");
        const state = user(ctx.userId);
        const tile = saveTile(ctx.userId, readTile(state, args.tile_id).id, { by: "assistant", chat: findChat(state, ctx.chatId), instructions: args.instructions.trim() });
        return { text: `Status: ok. ${tile.id} is saved at revision ${tile.revision}.`, summary: `Updated ${nameOf(tile)}`, tileId: tile.id, confirmedAction: true };
      }),
    },
  ];
}

registerToolProvider({ id: "tiles", tools: ({ scheduled }) => buildTileTools().filter(tool => !scheduled || tool.name !== "tile_instructions") });
