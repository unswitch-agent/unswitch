// What the person had open on a page when they wrote to the assistant from there: messages, events or tasks. The window
// only names them. The app looks them up by itself, marks them as someone else's words, and notes which accounts they came
// from, so the same limits apply as when the assistant reads them with a tool.
import type { CalendarEvent, InboxMessage, TaskItem } from "@unswitch/cards/tiles";
import { type ChatAbout, MAX_ABOUT, type PageContext } from "../../shared/chat-about.ts";
import { type CalendarSource, type OpenMessage, type PageAccount, pageEvents, type PageEvent, type PageMessage, samePageAccount } from "../../shared/pages.ts";
import type { MailPlace } from "../../shared/page-changes.ts";
import { accountPageOf, type SavedTile } from "../../shared/tiles.ts";
import { formatAccountLabel } from "../../shared/format.ts";
import { hasActiveExtension } from "../core/plugins.ts";
import { sourceForAccount } from "../connectors/access.ts";
import { credentialFinding } from "../disclosure/precheck.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { user } from "../store/db.ts";
import { readTile, tileEvidence, TileError } from "../tiles/store.ts";
import { messagesOnPage, openMessage } from "./inbox.ts";
import { calendarShelf, connected } from "./shown-accounts.ts";
import { tasksPage } from "./tasks.ts";

/** More messages than this come without their text. The assistant can read the ones it needs. */
const MAX_READ = 5, MAX_CHARS = 60_000;
/** The person is waiting for their message to go out. */
const PATIENCE = 20_000;
async function soon<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("The account did not answer in time.")), PATIENCE); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

interface Part { source: string; text: string; incomplete?: boolean }
interface Seen { what: string; from: string; parts: Part[]; hint?: string }

const line = (value: object) => JSON.stringify(value);

function accountOf(userId: string, account: PageAccount) {
  const found = connected(user(userId), account).account;
  return { app: account.app, account: account.accountId, ...(found ? { name: formatAccountLabel(found) } : {}) };
}

/** The rows the assistant put on the page itself, with the marks they were saved with. */
function filled(userId: string, tile: SavedTile, rows: readonly object[]): Part[] {
  return rows.length ? [{ source: "tiles", text: [`On the tile ${tile.id}:`, ...rows.map(line)].join("\n"), incomplete: tileEvidence(user(userId), tile).incomplete }] : [];
}

async function letter(userId: string, message: PageMessage, room: number): Promise<{ head: object; text: string }> {
  let open: OpenMessage;
  try {
    open = await soon(openMessage(userId, message.id));
  } catch {
    return { head: {}, text: "(Its text could not be read just now. Read it with the mail tools.)" };
  }
  const { text, to, cc, replyTo, messageId, files, hasFiles, cut } = open;
  const head = {
    ...(to ? { to } : {}), ...(cc ? { cc } : {}), ...(replyTo ? { reply_to: replyTo } : {}), ...(messageId ? { message_id: messageId } : {}),
    ...(files.length ? { attachments: files.map(({ name, part }) => ({ name, ...(part ? { part } : {}) })) } : hasFiles ? { attachments: "yes" } : {}),
  };
  return { head, text: `${text.slice(0, room)}${cut || text.length > room ? "\n(It goes on. Read the rest with the mail tools.)" : ""}` };
}

const where = (place: MailPlace) => "id" in place ? { id: place.id } : { folder: place.folder, uid: place.uid, uid_validity: place.uidValidity };

async function mail(userId: string, tile: SavedTile, { ids = [], whole }: ChatAbout): Promise<Seen> {
  const found = messagesOnPage(userId, ids);
  const read = !whole && found.length <= MAX_READ;
  const parts = await Promise.all(found.map(async ({ account, place, message }): Promise<Part> => {
    const { from, address, subject, at, unread, preview } = message;
    const row = { ...accountOf(userId, account), ...where(place), from, ...(address ? { address } : {}), subject, ...(at ? { date: at } : {}), ...(unread ? { unread } : {}) };
    const source = sourceForAccount(account.app, account.accountId);
    if (!read) return { source, text: line({ ...row, ...(preview ? { preview: preview.slice(0, 160) } : {}) }) };
    const { head, text } = await letter(userId, message, Math.floor(MAX_CHARS / found.length));
    return { source, text: `${line({ ...row, ...head })}\n${text}` };
  }));
  const own: InboxMessage[] = tile.content.type === "inbox" ? tile.content.messages.filter(message => ids.includes(message.id)) : [];
  return {
    what: whole ? "The person is looking at this list of messages. They have not opened one." : found.length + own.length > 1 ? "The person ticked these messages." : "The person has this message open.",
    from: "the person's mail", parts: [...parts, ...filled(userId, tile, own)],
    ...(found.length ? { hint: read ? "It was read just now, so there is no need to look it up again." : "This is only the list. Read a message with the mail tools when its text matters." } : {}),
  };
}

function events(userId: string, tile: SavedTile, { ids, from, to }: ChatAbout): Seen {
  // Only the Calendar page shows accounts. Any other calendar is a tile with events of its own.
  const sources = accountPageOf(tile.id) ? calendarShelf.read(user(userId)) : [], own = tile.content.type === "calendar" ? tile.content.events : [];
  const start = Date.parse(from ?? ""), end = Date.parse(to ?? "");
  const within = (event: CalendarEvent) => ids ? ids.includes(event.id) : Date.parse(event.start) < end && Date.parse(event.end ?? event.start) >= start - (event.start.length === 10 ? 86_400_000 : 0);
  const shown = [...pageEvents(sources), ...own].filter(within).slice(0, MAX_ABOUT);
  const row = ({ title, start: begins, end: ends, place, notes, link, fixed, repeats, guests }: PageEvent) => ({
    title, start: begins, ...(ends ? { end: ends } : {}), ...(place ? { place } : {}),
    ...(ids ? { ...(notes ? { notes } : {}), ...(link ? { link } : {}), ...(repeats || fixed === "repeats" ? { repeats: true } : {}), ...(guests || fixed === "guests" || fixed === "invited" ? { has_guests: true } : {}) } : {}),
  });
  const of = (source: CalendarSource) => shown.filter(event => source.events.some(item => item.id === event.id));
  const parts = sources.flatMap((source, index): Part[] => {
    // The same calendar in two accounts is on the page once.
    const rows = of(source).filter(event => !sources.slice(0, index).some(other => !samePageAccount(other, source) && other.events.some(item => item.id === event.id)));
    return rows.length ? [{ source: sourceForAccount(source.app, source.accountId), text: [line(accountOf(userId, source)), ...rows.map(event => line(row(event)))].join("\n") }] : [];
  });
  const seen = [...parts, ...filled(userId, tile, shown.filter(event => own.some(item => item.id === event.id)).map(row))];
  return {
    what: ids ? "The person picked this event in their calendar." : `The person is looking at their calendar from ${from} to ${to} (end not included).${seen.length ? "" : " It shows nothing in that time."}`,
    from: "the person's calendar", parts: seen,
    hint: "To change an event, find it with the calendar tools first. They give the ID it needs.",
  };
}

async function tasks(userId: string, tile: SavedTile, { ids }: ChatAbout): Promise<Seen> {
  const wanted = (item: TaskItem) => !ids || ids.includes(item.id);
  const own = tile.content.type === "tasks" ? tile.content.items.filter(wanted).slice(0, MAX_ABOUT) : [];
  const row = ({ title, status, due, who }: TaskItem) => ({ task: title, status, ...(due ? { due } : {}), ...(who ? { who } : {}) });
  const page = tile.id === "tile_tasks" ? await tasksPage(userId) : undefined;
  const kept = page?.note ? page.items.filter(wanted).slice(0, MAX_ABOUT) : [];
  const loose = !ids && page?.note && page.loose ? [{ source: "notes", text: `The note ${JSON.stringify(page.note.path)} has no tasks yet, but a list of ${page.loose} lines without a checkbox.` }] : [];
  return {
    what: ids ? `The person picked ${ids.length > 1 ? "these tasks" : "this task"} on their Tasks page.` : "The person is looking at these tasks.",
    from: "the person's tasks",
    parts: [...(kept.length && page?.note ? [{ source: "notes", text: [`In the note ${JSON.stringify(page.note.path)}:`, ...kept.map(item => line(row(item)))].join("\n") }] : []), ...loose, ...filled(userId, tile, own.map(row))],
    ...(kept.length || loose.length ? { hint: "To change a task that is in a note, change that line of the note with the notes tools. The skill task-management has the format." } : {}),
  };
}

async function look(userId: string, tile: SavedTile, about: ChatAbout): Promise<Seen | undefined> {
  if (tile.content.type === "inbox" && about.ids) return mail(userId, tile, about);
  if (tile.content.type === "calendar" && (about.ids || about.from)) return events(userId, tile, about);
  if (tile.content.type === "tasks" && (about.ids || about.whole)) return tasks(userId, tile, about);
}

/** Looks up what the person had open. What can't be found is said, so the assistant asks instead of guessing. */
export async function pageContext(userId: string, about: ChatAbout): Promise<PageContext | undefined> {
  let tile: SavedTile;
  try { tile = readTile(user(userId), about.tile); } catch (error) {
    if (error instanceof TileError) return undefined;
    throw error;
  }
  const on = `This message was written on the page of ${tile.id}.`;
  if (tile.plugin && hasActiveExtension(userId, tile.plugin)) return { about, evidence: [], text: `[${on} The ${tile.plugin} plugin fills it, so if this is about that tile, look at it and change it with that plugin's tools.]` };
  const seen = await look(userId, tile, about).catch((): Seen => ({ what: "What was open there could not be looked up just now.", from: "", parts: [] }));
  if (!seen) return { about, evidence: [], text: `[${on} If it is about that tile, look at it with tile_read first.]` };
  // A password or key in there would stop the whole message. The rest is still of use.
  const safe = seen.parts.map(part => credentialFinding(part.text) === "credential" ? { ...part, text: "(Left out, because it looks like it holds a password or key.)" } : part);
  const gone = about.ids && !seen.parts.length ? "It is no longer there. If the message depends on it, say so and ask which one is meant." : undefined;
  const note = [on, seen.what, gone, "Words like “this” or “these” most likely mean what is below. Leave it aside when the message is about something else.", seen.parts.length ? seen.hint : undefined];
  return {
    about, evidence: safe,
    text: `[${note.filter(Boolean).join(" ")}]${safe.length ? `\n\n${wrapUntrusted("open-page", safe.map(part => part.text).join("\n\n"), seen.from)}` : ""}`,
  };
}
