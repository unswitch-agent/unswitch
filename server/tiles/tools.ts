// The assistant's two tile tools: read what is there, and save typed content with what it takes to update it later.
// A tile only shows something. Nothing here sends, asks or decides, and a scheduled run may change only the tiles its task names.
import { arr, bool, int, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { compileTilePrompt, TASK_STATUSES, TILE_CATALOG, TILE_SIZES, TILE_TYPES, tileAdvice, type TileContent } from "@unswitch/cards/tiles";
import { translator } from "../../shared/messages.ts";
import { type AppTileName, MAX_TABS, START_TABS, START_TILES } from "../../shared/start-layout.ts";
import { accountPageOf, isBuiltInTile, isEmptyTile, MAX_TILE_INSTRUCTIONS, refreshOf, scheduleForTile, tilesNamedIn, type SavedTile, type TileId } from "../../shared/tiles.ts";
import { readRoom } from "../core/read-budget.ts";
import { registerToolProvider, type ToolContext, type ToolOutcome, type ToolSpec } from "../core/tools.ts";
import { copiedEvidence } from "../disclosure/model-transfer.ts";
import { savedFileInScope } from "../files/saved-scope.ts";
import { shownPages } from "../pages/shown-accounts.ts";
import { tasksNoteNames } from "../pages/tasks-note.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { findChat, user } from "../store/db.ts";
import { rewriteTile } from "./schedule.ts";
import { addTab, arrangeStart, fromFile, listTiles, parseContent, placeTile, readTile, saveTile, startNow, tileEvidence, TileError } from "./store.ts";

const APP = "tiles";
const MADE_HERE = TILE_TYPES.filter(type => type !== "file" && type !== "audio");

const CONTENT = obj({
  type: oneOf(MADE_HERE),
  items: opt(arr(obj({
    id: opt(str()), title: opt(str()), detail: opt(str()), value: opt(str()), done: opt(bool()), status: opt(oneOf(TASK_STATUSES)),
    due: opt(str()), who: opt(str()), group: opt(str()), progress: opt(num()),
    label: opt(str()), change: opt(str()), good: opt(bool()), trend: opt(arr(num())),
  }))),
  messages: opt(arr(obj({ id: opt(str()), from: str(), subject: str(), preview: opt(str()), at: opt(str()), unread: opt(bool()), needsReply: opt(bool()), tag: opt(str()) }))),
  events: opt(arr(obj({ id: opt(str()), title: str(), start: str(), end: opt(str()), place: opt(str()), major: opt(bool()) }))),
  points: opt(arr(obj({ label: opt(str()), value: num() }))), trend: opt(arr(num())),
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
 * What Calendar, Inbox and Tasks show. The app reads it for the person's eyes only, so none of it comes back from a tile
 * tool. The tools for calendars, mail and notes give the same data, with their own permission.
 */
function pageShows(ctx: ToolContext, { id }: SavedTile): string | undefined {
  const state = user(ctx.userId), page = accountPageOf(id);
  if (page) {
    const { length } = shownPages(state)[page].sources, s = length === 1 ? "" : "s";
    const [what, tools] = page === "calendar" ? [`${length} connected calendar${s}`, "calendar"] : [`the newest mail from ${length} connected account${s}`, "mail"];
    return length ? `It shows ${what}, which the app reads by itself. Nothing can be saved on it or scheduled for it. Use the ${tools} tools to look at those.`
      : `It shows nothing yet. The person picks or connects an account on that page. Nothing can be saved on it.`;
  }
  if (id === "tile_tasks") return `It shows the checklist in the person's to-do note (${tasksNoteNames(state)[0]}), which the app reads by itself. Nothing can be saved on it. To add, change or finish a task, change the note with the notes tools, in the format the skill task-management teaches.`;
  return undefined;
}

/** When it is brought up to date by itself, so nobody offers a second schedule. */
function schedule(ctx: ToolContext, { id }: SavedTile): string {
  const refresh = refreshOf(scheduleForTile(id, user(ctx.userId).schedules));
  return refresh === "custom" ? "on a schedule of its own" : [refresh.every === "manual" ? "only when the person asks" : refresh.every, refresh.at && `at ${refresh.at}`].filter(Boolean).join(" ");
}

function describe(ctx: ToolContext, tile: SavedTile): string {
  const shows = pageShows(ctx, tile);
  const size = startNow(ctx.userId)?.layout.tiles.find(item => item.name === tile.id)?.size, place = size ? `${size} on Start` : "not on Start";
  if (shows) return `- ${tile.id}: the ${nameOf(tile)} page (${place}). ${shows}`;
  return [
    `- ${tile.id}: ${nameOf(tile)} (${tile.content.type}, revision ${tile.revision}, updated ${new Date(tile.updatedAt).toISOString()}, ${place})`,
    isEmptyTile(tile.content) && tile.instructions && "  It has not been filled yet.",
    tile.look && `  The person wants it as: ${tile.look}. Save that type.`,
    `  Brought up to date: ${schedule(ctx, tile)}.`,
    tile.instructions && `  Instructions: ${tile.instructions}`,
    tile.proposed && `  Instructions that wait for the person to read them: ${tile.proposed.instructions}`,
  ].filter(Boolean).join("\n");
}

const MORE: Partial<Record<AppTileName, string>> = { brief: "the day in short, written each morning", goals: "the person's goals", jobs: "work running in the background", schedules: "scheduled tasks", chat: "a new chat and the latest ones", today: "what needs the person, and what is being worked on", files: "the newest files", notes: "the newest notes", memory: "what is remembered", connections: "connected apps, and any to repair", skills: "what is on, with something to ask", settings: "the model, look and version in use" };
/** Start and its tabs as they are, and what else could be there. */
function describeStart(ctx: ToolContext): string {
  const { settings } = user(ctx.userId), now = startNow(ctx.userId);
  if (!now) return "Start's layout can't be read, so it can't be arranged. The person can reset it on Start with Edit tiles.";
  const { layout: { tabs, tiles }, mark } = now, on = (name: string) => name !== "canvas" || settings.canvas === true;
  const left = START_TILES.filter(name => on(name) && !tiles.some(tile => tile.name === name));
  const words = (name: string) => { const about = Object.hasOwn(MORE, name) ? MORE[name as AppTileName] : undefined; return about ? `${name} (${about})` : name; };
  return [
    `Start, layout ${mark}. In this order: ${tiles.filter(({ name }) => on(name)).map(({ name, size }) => `${words(name)} ${size}`).join(", ") || "nothing"}.`,
    left.length && `The app's own tiles that are not on it: ${left.map(words).join(", ")}. Each can have any size.`,
    `Tabs: ${tabs.filter(on).join(", ")}. Other pages that can be tabs: ${START_TABS.filter(name => on(name) && !tabs.includes(name)).join(", ") || "none"}, and any tile.`,
    settings.start === false && "Start is turned off in Settings, so the person doesn't see any of this.",
  ].filter(Boolean).join("\n");
}

/** What to put right in new content before it is saved, so a tile says it well at every size. */
function wrong(content: TileContent, before: SavedTile | undefined): string | undefined {
  if (before?.look && content.type !== before.look) return `The person chose the type ${before.look} for this tile. Save it as that. If it can't hold this, say so and let them change it in the tile's options.`;
  return tileAdvice(content).slice(0, 4).join(" ") || undefined;
}

/** Instructions written after reading something could carry someone else's words, and those a tile has are the person's. They read new ones first. */
const needsReview = (tile: SavedTile | undefined, instructions: unknown, ctx: ToolContext) =>
  instructions !== undefined && !!(tile?.instructions || ctx.privateDataRead || ctx.externalUntrustedRead) && String(instructions).trim() !== (tile?.instructions ?? "");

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
      description: "See how the person's Start page and tabs are laid out and list their tiles, or read one tile in full with its instructions and revision. tile_calendar, tile_tasks and tile_inbox are the Calendar, Tasks and Inbox pages, which the app fills by itself.",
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
          const content = args.tile_id && !(isBuiltInTile(tile.id) && isEmptyTile(tile.content)) ? JSON.stringify(tile.content) : "";
          const text = [describe(ctx, tile), content && `Content:\n${content.slice(0, room)}`, content.length > room && `Only the first ${room} characters are shown.`].filter(Boolean).join("\n");
          return { text, ...tileEvidence(state, tile) };
        });
        return {
          copiedEvidence: copiedEvidence(parts),
          text: (args.tile_id || only ? "" : describeStart(ctx) + "\n\n") + wrapUntrusted("tiles", parts.map(part => part.text).join("\n") || "No tiles.", "the person's saved tiles"),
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
      description: "Create a tile, or replace what one shows. A new tile goes on Start by itself. The person's calendars, mail and to-do note already have pages the app fills: tile_calendar, tile_inbox and tile_tasks. They only take a size and a tab. " +
        "Make a new tile for a selection with a rule of its own, or for an account those pages can't show. " +
        "For a chart, picture, document or recording already saved in this conversation, pass its file_id instead of content. " +
        "Always write instructions: what the tile shows, which sources and filters it uses, and any rule the person gave, so it can be brought up to date later without this conversation. " +
        "The person sets how often it is brought up to date in the tile's options. Only when they ask you to do it, make a scheduled task whose prompt says to update this tile and includes its tile_id.\n" + compileTilePrompt(MADE_HERE),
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
        const problem = content && !(before && isBuiltInTile(before.id)) && (!file || before?.look) ? wrong(content, before) : undefined;
        if (problem) return failed("invalid", problem);
        // The person's own description stays. Without one, what the assistant wrote waits on the tile until they have read it.
        const proposed = later && !before?.instructions ? String(args.instructions).trim() : "";
        // A page of the app can be placed, and nothing on it is saved.
        const placed = before && isBuiltInTile(before.id) && [args.content, args.file_id, args.title, args.instructions].every(value => value === undefined);
        const tile = placed ? before : saveTile(ctx.userId, before?.id, {
          by: "assistant", chat,
          ...(content ? { content, artifactId: file?.id ?? null } : {}),
          ...(args.title === undefined ? {} : { title: String(args.title) }),
          ...(args.instructions === undefined || later ? {} : { instructions: String(args.instructions) }),
          ...(proposed ? { proposed } : {}),
          ...(args.revision === undefined ? {} : { revision: args.revision }),
        });
        const notes: string[] = [];
        // The first content decides how much room it needs, unless the person chose the look and with it the size.
        if (args.size || !before || content && !before.look && before.updatedBy === "person" && !isBuiltInTile(before.id) && isEmptyTile(before.content)) {
          if (!placeTile(ctx.userId, tile.id, args.size ?? TILE_CATALOG[tile.content.type].startsAt)) notes.push("It is saved, but Start's layout could not be read, so it is not on Start.");
        }
        if (args.tab === true && !addTab(ctx.userId, tile.id)) notes.push("There is no room for another tab.");
        if (proposed) notes.push("Its instructions were written after reading something, so they wait on the tile until the person has read them there. Tell them that in a few words. Don't ask again here.");
        else if (later) notes.push("Its instructions stay as they were, because they are the person's to change. If they asked for new ones, or told you something that every update needs to know, call tile_instructions, which shows them first.");
        else if (!placed && !tile.instructions) notes.push("It has no instructions yet, so it can't be brought up to date later. Save them with this tile_id.");
        return { text: [placed ? "Status: ok." : `Status: ok. ${tile.id} is saved at revision ${tile.revision}.`, ...notes].join(" "), summary: before ? `Updated ${nameOf(tile)}` : `Made ${nameOf(tile)}`, tileId: tile.id, confirmedAction: true };
      }),
    },
    {
      // Only offered while the person is in the conversation. It shows and hides, and Start keeps a way back, so it doesn't ask.
      name: "tile_arrange",
      label: "Arrange Start",
      app: APP,
      scheduledConnector: "documents",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: false,
      description: "Arrange the person's Start page and the tabs across the top: what is there, in which order and how big. Call tile_read without a tile_id first and pass its layout. " +
        "List everything that should be there, in order. What you leave out is only taken off, never deleted. Keep what the person didn't mention, unless they want a fresh page. " +
        "When they describe what they want to keep in view, first make each missing tile with tile_save, with real content and instructions, then arrange the page once. " +
        "Put what they need first at the top: large or wide for what they read each day, medium for a glance, small for a way in. " +
        "Decisions that wait for the person always come first by themselves. Afterwards, say in a sentence or two what changed and that Start has an Undo.",
      parameters: obj({
        layout: str({ description: "The layout mark from tile_read." }),
        tiles: arr(obj({ name: str({ description: "A name or tile_id from tile_read." }), size: opt(oneOf(TILE_SIZES, { description: "Leave out to keep its size." })) })),
        tabs: opt(arr(str(), { description: `Every tab after Start, in order, up to ${MAX_TABS - 1}. Leave out to keep the tabs.` })),
      }),
      running: () => "Arranging Start",
      run: (args, ctx) => outcome(ctx, () => {
        if (ctx.scheduled) return failed("denied", "A scheduled run can't arrange Start.");
        const { tiles, tabs } = arrangeStart(ctx.userId, { mark: args.layout, tiles: args.tiles, tabs: args.tabs });
        const off = user(ctx.userId).settings.start === false;
        return { text: `Status: ok. Start shows ${tiles.length} tiles, with ${tabs.length} tabs.${off ? " Start is turned off in Settings, so tell the person how to turn it on." : ""}\n${describeStart(ctx)}`, summary: "Arranged Start", confirmedAction: true };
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
      description: "Change the instructions a tile has, or save new ones when tile_save says the person must read them first. Always asks.",
      parameters: obj({ tile_id: str(), instructions: str() }),
      running: () => "Saving how a tile is updated",
      review: (args, ctx) => {
        const state = user(ctx.userId);
        const tile = listTiles(state).find(item => item.id === args.tile_id);
        const written = String(args.instructions ?? "").trim();
        if (!tile) return { outcome: "refuse", reason: "That tile no longer exists. Call tile_read.", retryable: true };
        if (isBuiltInTile(tile.id)) return { outcome: "refuse", reason: "The app fills that page by itself, so it has no instructions. Make a new tile instead.", retryable: true };
        if (!written || written.length > MAX_TILE_INSTRUCTIONS) return { outcome: "refuse", reason: `Write between 1 and ${MAX_TILE_INSTRUCTIONS} characters.`, retryable: true };
        return { outcome: "ask", request: {
          kind: "write", app: APP, noAlways: true, oneTimeReason: "ungrantable-action",
          title: translator(state.settings.locale)("tile.review", { title: nameOf(tile).slice(0, 80) }), fields: [], body: written,
        } };
      },
      run: (args, ctx) => outcome(ctx, () => {
        if (ctx.scheduled) return failed("denied", "A scheduled run can change what a tile shows, but not its instructions.");
        const state = user(ctx.userId);
        const tile = rewriteTile(ctx.userId, readTile(state, args.tile_id).id, args.instructions.trim(), findChat(state, ctx.chatId));
        return { text: `Status: ok. ${tile.id} is saved at revision ${tile.revision}.`, summary: `Updated ${nameOf(tile)}`, tileId: tile.id, confirmedAction: true };
      }),
    },
  ];
}

registerToolProvider({ id: "tiles", tools: ({ scheduled }) => buildTileTools().filter(tool => !scheduled || tool.name !== "tile_instructions" && tool.name !== "tile_arrange") });
