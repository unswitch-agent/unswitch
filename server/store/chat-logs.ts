// What a chat holds (messages, transcript and evidence) is kept in an encrypted file for each chat, so
// that a save writes the chats that changed and a small state.enc instead of the whole history.
//
// state.enc names the file of every chat. A chat that changed gets a new file, and the old one is only
// removed when the new state.enc is on disk. Whenever the runtime stops, state.enc names a complete set.
import { randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./data-dir.ts";
import { brokerDirectory, syncPrivateDirectory } from "./private.ts";
import { CHATS, digest } from "./profile-files.ts";
import { checkBlobDirectory, readBlob, writeBlob } from "./sealed-blobs.ts";

const NAME = /^log_[0-9a-f]{16}$/;
/** How often a save compares every chat. */
const FULL_CHECK_MS = 10 * 60_000;
/** How long after its last use a chat is still compared at every save. */
const USED_MS = 10 * 60_000;

/** The files of a user's chats by chat ID, as saved in state.enc. */
export type ChatFiles = Record<string, string>;

const PARTS = ["messages", "transcripts", "disclosureEvidence"] as const;
type Part = (typeof PARTS)[number];
interface ChatState {
  chats: { id: string; running: boolean; waiting?: unknown }[];
  messages: Record<string, unknown>;
  transcripts: Record<string, unknown>;
  disclosureEvidence?: Record<string, unknown>;
}

const folder = () => join(DATA_DIR, CHATS);

export function isChatFiles(value: unknown): value is ChatFiles {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.values(value).every(name => typeof name === "string" && NAME.test(name));
}

/** Reads one chat from a profile folder. A file that belongs to another chat is refused. */
export function readChatFile(dir: string, chatId: string, name: string): { bytes: Buffer; parts: Partial<Record<Part, unknown>> } {
  const bytes = readBlob(join(dir, CHATS, name), `${CHATS}/${name}`);
  const { chatId: owner, ...parts } = JSON.parse(bytes.toString("utf8")) as { chatId?: unknown } & Partial<Record<Part, unknown>>;
  if (owner !== chatId) throw new Error("A saved chat does not match its file. Preserve the profile and use recovery.");
  return { bytes, parts };
}

// ---------- Which chats could have changed ----------

/**
 * Chats are changed all over the app, so using one counts as a possible change, and a save compares it with its file.
 * That goes on for a while, because the code that changes a chat may keep hold of a message. `busy` are the chats that
 * had a turn in progress at the last save.
 */
interface Opened { every: boolean; used: Map<string, number>; busy: ReadonlySet<string>; checkedAt: number }
const opened = new WeakMap<object, Opened>();
let onlyReading = false;

/** For code that shows or searches chats and never changes what it gets. Saves then don't compare those chats. Not for async code. */
export function onlyReadsChats<T>(read: () => T extends Promise<unknown> ? never : T): T {
  const before = onlyReading;
  onlyReading = true;
  try { return read(); }
  finally { onlyReading = before; }
}

function watch(seen: Opened, chats: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const note = (key: string | symbol) => { if (typeof key === "string" && !onlyReading) seen.used.set(key, Date.now()); };
  return chats && new Proxy(chats, {
    get(target, key, receiver): unknown { note(key); return Reflect.get(target, key, receiver); },
    set(target, key, value, receiver) { if (typeof key === "string") seen.used.set(key, Date.now()); return Reflect.set(target, key, value, receiver); },
  });
}

/** Notes which chats of this state are used from now on. Harmless to repeat. */
export function watchChats(state: ChatState): Opened {
  const known = opened.get(state);
  if (known && PARTS.every(part => Object.getOwnPropertyDescriptor(state, part)?.get)) return known;
  const seen: Opened = { every: true, used: new Map(), busy: new Set(), checkedAt: 0 };
  for (const part of PARTS) {
    let chats = watch(seen, state[part]);
    Object.defineProperty(state, part, {
      configurable: true,
      enumerable: true,
      get: () => chats,
      set(value: Record<string, unknown> | undefined) { seen.every = true; chats = watch(seen, value); },
    });
  }
  opened.set(state, seen);
  return seen;
}

// ---------- Files ----------

/** What is on disk for each user, and files that state.enc no longer needs once it has been saved. */
const current = new Map<string, Map<string, { name: string; hash: string }>>();
const replaced = new Set<string>();

/** Writes the chats that changed. The caller saves the returned names in state.enc and then calls removeReplacedChats. */
export function saveChats(userId: string, state: ChatState, contents: (chatId: string) => Partial<Record<Part, unknown>>, everyChat = false): ChatFiles {
  const seen = watchChats(state);
  const now = Date.now();
  const every = everyChat || seen.every || now - seen.checkedAt > FULL_CHECK_MS;
  const files = current.get(userId) ?? new Map<string, { name: string; hash: string }>();
  current.set(userId, files);

  const listed = new Set(state.chats.map(chat => chat.id));
  const ids = new Set([
    ...Object.keys(state.messages),
    ...Object.keys(state.transcripts).filter(id => listed.has(id)),
    ...Object.keys(state.disclosureEvidence ?? {}),
  ]);
  for (const [id, file] of files) {
    if (ids.has(id)) continue;
    files.delete(id);
    replaced.add(file.name);
  }

  // A turn in progress keeps its message at hand and adds to it without looking it up again. When it ends, the
  // chat no longer counts as running, but its last words are not saved yet.
  const busy = new Set(state.chats.filter(chat => chat.running || chat.waiting).map(chat => chat.id));
  for (const id of [...busy, ...seen.busy]) seen.used.set(id, now);
  for (const [id, at] of seen.used) if (now - at > USED_MS) seen.used.delete(id);
  let written = false;
  for (const id of ids) {
    const file = files.get(id);
    if (file && !every && !seen.used.has(id)) continue;
    const data = Buffer.from(JSON.stringify({ chatId: id, ...onlyReadsChats(() => contents(id)) }));
    const hash = digest(data);
    if (file?.hash === hash) continue;
    const name = `log_${randomBytes(8).toString("hex")}`;
    if (!written) brokerDirectory(folder());
    writeBlob(join(folder(), name), `${CHATS}/${name}`, data, { syncFolder: false });
    written = true;
    if (file) replaced.add(file.name);
    files.set(id, { name, hash });
  }
  if (written) syncPrivateDirectory(folder());
  Object.assign(seen, { busy, ...(every && { every: false, checkedAt: now }) });
  return Object.fromEntries([...files].map(([id, file]) => [id, file.name]));
}

export function loadChats(userId: string, chatFiles: ChatFiles): Required<Pick<ChatState, Part>> {
  if (!isChatFiles(chatFiles)) throw new Error("The list of saved chats is damaged. Preserve the profile and use recovery.");
  checkBlobDirectory(folder());
  const files = new Map<string, { name: string; hash: string }>();
  const loaded: Record<Part, [string, unknown][]> = { messages: [], transcripts: [], disclosureEvidence: [] };
  for (const [id, name] of Object.entries(chatFiles)) {
    const { bytes, parts } = readChatFile(DATA_DIR, id, name);
    for (const part of PARTS) if (parts[part] !== undefined) loaded[part].push([id, parts[part]]);
    files.set(id, { name, hash: digest(bytes) });
  }
  current.set(userId, files);
  replaced.clear(); // What was read from the disk is in use again. sweepChats removes the rest.
  return {
    messages: Object.fromEntries(loaded.messages),
    transcripts: Object.fromEntries(loaded.transcripts),
    disclosureEvidence: Object.fromEntries(loaded.disclosureEvidence),
  };
}

/** Only once the state.enc that no longer names them is on disk. */
export function removeReplacedChats(): void {
  for (const name of replaced) {
    try { rmSync(join(folder(), name), { force: true }); }
    catch { continue; /* Not named by any chat, so the next start tries again. */ }
    replaced.delete(name);
  }
}

/** Removes files that no chat names, which a stop between two writes can leave. Returns false if one is left. */
export function sweepChats(): boolean {
  const named = new Set([...current.values()].flatMap(files => [...files.values()].map(file => file.name)));
  checkBlobDirectory(folder());
  let names: string[];
  try { names = readdirSync(folder()); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  let complete = true;
  for (const name of names) {
    if (named.has(name) || !name.startsWith("log_")) continue;
    try { rmSync(join(folder(), name), { force: true }); }
    catch { complete = false; }
  }
  return complete;
}
