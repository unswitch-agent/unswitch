// The mail that is kept on this computer to be read and searched without a connection. Messages are kept about a hundred to a
// file, so a change rewrites a small part of them. Next to each file of texts is one with their rows and the words in them,
// which is all a search reads. Everything on the disk is encrypted, and is decrypted in memory only.
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { deflateRaw, inflateRaw } from "node:zlib";
import { accountOnly, KEEP_EVERYTHING, type PageAccount, samePageAccount, usualAmount } from "../../shared/pages.ts";
import { foldSearchText } from "../../shared/skill-categories.ts";
import { DATA_DIR, type UserState } from "./db.ts";
import { keepMailParts, loadMailPart, removeMailPart, saveMailPart } from "./sealed-mail-cache.ts";
import { isSealed } from "./sealed.ts";

/** What is in one message, as its account sent it. */
export interface MailText {
  plain: string; html: string; to: string; cc?: string; replyTo?: string; messageId?: string;
  files: { name: string; type?: string; size?: number; part?: string }[];
  hasFiles?: boolean;
  /** Pictures inside the message, by the ID its text uses for them. */
  pictures?: { part: string; cid: string }[];
}
export interface KeptRow {
  ref: string; from: string; to: string; subject: string;
  /** When it arrived, in milliseconds, and when its sender says it was written. */
  at: number; date?: string;
  messageId?: string; parentId?: string; files?: number; preview?: string;
}
/** `filed`: a hosted message that is not in the inbox, which its ID doesn't say. `says`: its words as a person reads them, which is what a search looks in. `text` is left out when it is too long to keep. */
export interface KeptMessage { row: KeptRow; says: string; text?: MailText; unread?: boolean; starred?: boolean; filed?: boolean }
export type FoundRow = KeptRow & { unread: boolean; starred: boolean };
/** Every word has to be in the message, whole or as a part of a longer one. The others look where their name says. */
export interface KeptWish { words?: string; folder?: string; from?: string; subject?: string; unread?: boolean; since?: number; messageId?: string; limit: number }

interface Segment { id: number; refs: string[]; at: number[]; bytes: number }
interface Book { version: number; next: number; segments: Segment[]; unread: string[]; starred: string[]; filed?: string[]; checkedAt?: number; reach?: Reach }
interface Index { rows: KeptRow[]; words: string[] }
type Texts = [string, MailText][];
/** How far a hosted mailbox was read, in seconds: everything between these two moments is here. `sorted`: it is known which messages are in the inbox. */
export interface Reach { from: number; to: number; whole?: true; comparedAt?: number; sorted?: true }
/** How one folder was found last: when, and from which moment on every message in it is here. Without one, all of them are. */
export interface Coverage { checkedAt: number; since?: number }

/** Raised when what is kept changes shape. Older files are then deleted, and the mail is read from the account again. */
const VERSION = 1;
const PER_FILE = 100, FILE_BYTES = 4_000_000, MAX_OPEN = 200;
const MAX_INDEXED = 300_000, MAX_WORD = 64;
const squeeze = promisify(deflateRaw), expand = promisify(inflateRaw);

/** Raised when the disk is full or can't be written. */
export class NotKept extends Error {}

const WORD = /[\p{L}\p{M}\p{N}]+/gu;
const foldedWords = (value: string): string[] => foldSearchText(value).match(WORD) ?? [];
const wordsIn = (value: string) => new Set(foldedWords(value).filter(word => word.length <= MAX_WORD));

const pack = (value: object) => squeeze(Buffer.from(JSON.stringify(value), "utf8"));
/** Written by this app and sealed, so its shape is not in question. */
async function unpack<T>(data: Buffer): Promise<T> { return JSON.parse((await expand(data)).toString("utf8")) as T; }

const blank = (): Book => ({ version: VERSION, next: 1, segments: [], unread: [], starred: [] });
const partsOf = ({ id }: Pick<Segment, "id">) => [`${id}`, `${id}-text`] as const;
const inFolder = (folder: string) => JSON.stringify([folder]).slice(0, -1) + ",";

export class KeptMail {
  private readonly key: string;
  private book: Book = blank();
  private where = new Map<string, Segment>();
  private unread = new Set<string>();
  private starred = new Set<string>();
  private filed = new Set<string>();
  /** The rows and words that were used last are at the end. */
  private readonly open = new Map<number, Index>();
  private line: Promise<unknown>;
  private closed = false;
  /** By folder. Only in memory: after a restart nobody knows what happened in the meantime. */
  readonly folders = new Map<string, Coverage>();

  constructor(key: string) {
    this.key = key;
    this.line = this.load().catch(() => { this.book = blank(); this.note(); });
  }

  /** One thing at a time, so a search never meets a file that is being replaced. */
  private next<T>(work: () => Promise<T>): Promise<T> {
    const done = this.line.then(work);
    this.line = done.catch(() => undefined);
    return done;
  }

  private async load() {
    const data = loadMailPart(DATA_DIR, this.key, "kept");
    const book = data && await unpack<Book>(data).catch(() => undefined);
    if (book?.version === VERSION) this.book = book;
    this.note();
    // What a crash left half done, and everything of an earlier shape.
    keepMailParts(DATA_DIR, this.key, new Set(["kept", ...this.book.segments.flatMap(partsOf)]));
  }

  private note() {
    this.where = new Map(this.book.segments.flatMap(segment => segment.refs.map(ref => [ref, segment] as const)));
    this.unread = new Set(this.book.unread.filter(ref => this.where.has(ref)));
    this.starred = new Set(this.book.starred.filter(ref => this.where.has(ref)));
    this.filed = new Set(this.book.filed?.filter(ref => this.where.has(ref)));
  }

  private async write() {
    this.book = { ...this.book, unread: [...this.unread], starred: [...this.starred], filed: [...this.filed] };
    const data = await pack(this.book);
    if (!this.closed && !saveMailPart(DATA_DIR, this.key, data, "kept")) throw new NotKept("The mail could not be kept.");
  }

  private async index(segment: Segment): Promise<Index | undefined> {
    const known = this.open.get(segment.id);
    this.open.delete(segment.id);
    const data = known ? undefined : loadMailPart(DATA_DIR, this.key, partsOf(segment)[0]);
    const index = known ?? (data && await unpack<Index>(data).catch(() => undefined));
    if (!index) return;
    this.open.set(segment.id, index);
    for (const id of [...this.open.keys()].slice(0, -MAX_OPEN)) this.open.delete(id);
    return index;
  }
  private async texts(segment: Segment): Promise<Texts | undefined> {
    const data = loadMailPart(DATA_DIR, this.key, partsOf(segment)[1]);
    return data && unpack<Texts>(data).catch(() => undefined);
  }

  /** Puts a new file in the place of others, and only then deletes those. */
  private async replace(old: readonly Segment[], index: Index, texts: Texts) {
    const segments = this.book.segments.filter(segment => !old.includes(segment));
    if (index.rows.length) {
      const id = this.book.next++, [rows, words] = partsOf({ id }), [first, second] = await Promise.all([pack(index), pack(texts)]);
      if (this.closed) return;
      if (!saveMailPart(DATA_DIR, this.key, first, rows) || !saveMailPart(DATA_DIR, this.key, second, words)) throw new NotKept("The mail could not be kept.");
      segments.push({ id, refs: index.rows.map(row => row.ref), at: index.rows.map(row => row.at), bytes: first.length + second.length });
      this.open.set(id, index);
    }
    this.book.segments = segments;
    this.book.unread = [...this.unread];
    this.book.starred = [...this.starred];
    this.book.filed = [...this.filed];
    this.note();
    await this.write();
    for (const segment of old) { this.open.delete(segment.id); for (const part of partsOf(segment)) if (!this.closed) removeMailPart(DATA_DIR, this.key, part); }
  }

  /** Files that can't be read any more. Their messages are missing from now on, so they are read from the account again. */
  private async lost(segments: readonly Segment[]) {
    if (!segments.length) return;
    // A hosted account is only read outside the stretch that is known to be here, so that ends where the newest of these was.
    const { reach } = this.book, newest = Math.ceil(Math.max(...segments.flatMap(({ at }) => at)) / 1_000);
    if (reach) this.book.reach = { from: Math.min(reach.to, Math.max(reach.from, newest)), to: reach.to, comparedAt: reach.comparedAt, sorted: reach.sorted };
    await this.replace(segments, { rows: [], words: [] }, []);
  }

  /** What every message has, once whatever was asked for before is done. */
  async refs(): Promise<ReadonlyMap<string, number>> {
    return this.next(async () => new Map(this.book.segments.flatMap(({ refs, at }) => refs.map((ref, index) => [ref, at[index] ?? 0] as const))));
  }
  size(): Promise<{ count: number; bytes: number; checkedAt?: number; reach?: Reach }> {
    return this.next(async () => {
      const { segments, checkedAt, reach } = this.book;
      return { count: this.where.size, bytes: segments.reduce((sum, { bytes }) => sum + bytes, 0), checkedAt, reach };
    });
  }

  async add(messages: readonly KeptMessage[]): Promise<void> {
    await this.next(async () => {
      const fresh = messages.filter(({ row }) => !this.where.has(row.ref));
      if (this.closed || !isSealed() || !fresh.length) return;
      const index: Index = { rows: [], words: [] }, texts: Texts = [];
      const last = this.book.segments.at(-1), old: Segment[] = [];
      // A few new messages go in with the last ones, so single messages don't each become a file.
      if (last && last.refs.length + fresh.length <= PER_FILE && last.bytes < FILE_BYTES) {
        const [known, before] = [await this.index(last), await this.texts(last)];
        old.push(last);
        if (known && before) { index.rows.push(...known.rows); index.words.push(...known.words); texts.push(...before); }
      }
      for (const { row, says, text, unread, starred, filed } of fresh) {
        const names = text?.files.map(file => file.name) ?? [];
        index.rows.push(row);
        index.words.push([...wordsIn([row.from, row.to, text?.cc, row.subject, ...names, says.slice(0, MAX_INDEXED)].join("\n"))].join("\n"));
        if (text) texts.push([row.ref, text]);
        if (unread) this.unread.add(row.ref);
        if (starred) this.starred.add(row.ref);
        if (filed) this.filed.add(row.ref);
        // A long message takes a moment, and everything else in the app goes on meanwhile.
        await setImmediate();
      }
      await this.replace(old, index, texts);
    });
  }

  async drop(refs: Iterable<string>): Promise<void> {
    await this.next(async () => {
      const gone = new Set([...refs].filter(ref => this.where.has(ref)));
      for (const segment of this.closed ? [] : new Set([...gone].flatMap(ref => this.where.get(ref) ?? []))) {
        const index = await this.index(segment), texts = await this.texts(segment);
        if (!index || !texts) { await this.lost([segment]); continue; }
        const stays = index.rows.map(row => !gone.has(row.ref));
        await this.replace([segment], { rows: index.rows.filter((_row, at) => stays[at]), words: index.words.filter((_words, at) => stays[at]) }, texts.filter(([ref]) => !gone.has(ref)));
      }
    });
  }

  /** Keeps no more than this many, and the newest of them. */
  async keepNewest(amount: number): Promise<void> {
    const all = [...await this.refs()].sort(([, a], [, b]) => b - a), oldest = all[amount - 1]?.[1];
    if (oldest === undefined || all.length <= amount) return;
    await this.drop(all.slice(amount).map(([ref]) => ref));
    await this.next(async () => {
      const { reach } = this.book;
      if (!reach || this.closed) return;
      this.book.reach = { from: Math.max(reach.from, Math.ceil(oldest / 1_000)), to: reach.to, comparedAt: reach.comparedAt, sorted: reach.sorted };
      await this.write();
    });
  }

  /** Marks as they are now, for the messages that `about` names or for all of them. */
  async mark({ unread, starred, filed }: { unread?: ReadonlySet<string>; starred?: ReadonlySet<string>; filed?: ReadonlySet<string> }, about: Iterable<string> = this.where.keys()): Promise<void> {
    await this.next(async () => {
      let changed = false;
      const follow = (known: Set<string>, now: ReadonlySet<string> | undefined, ref: string) => {
        if (!now || now.has(ref) === known.has(ref)) return;
        changed = true;
        if (now.has(ref)) known.add(ref); else known.delete(ref);
      };
      for (const ref of about) if (this.where.has(ref)) { follow(this.unread, unread, ref); follow(this.starred, starred, ref); follow(this.filed, filed, ref); }
      if (changed && !this.closed) await this.write();
    });
  }

  /** Notes that the account was read to the end of what is kept, and for a hosted one how far. */
  async checked(at: number, reach?: Reach): Promise<void> {
    await this.next(async () => {
      this.book.checkedAt = at;
      if (reach) this.book.reach = reach;
      if (!this.closed && isSealed()) await this.write();
    });
  }

  text(ref: string): Promise<{ row: KeptRow; text: MailText } | undefined> {
    return this.next(async () => {
      const segment = this.where.get(ref);
      if (!segment) return;
      const index = await this.index(segment), texts = index && await this.texts(segment);
      if (!index || !texts) { await this.lost([segment]); return; }
      const row = index.rows.find(item => item.ref === ref), text = texts.find(([item]) => item === ref)?.[1];
      return row && text && { row, text };
    });
  }

  /** Which messages of a folder are unread, the newest first, with when each came. Without a folder, the ones in the inbox of a hosted account. No file is opened for it. */
  unreadIn(folder?: string): Promise<{ ref: string; at: number }[]> {
    return this.next(async () => {
      const place = folder === undefined ? "" : inFolder(folder);
      return this.book.segments.flatMap(({ refs, at }) => refs.flatMap((ref, index) => this.unread.has(ref) && !this.filed.has(ref) && ref.startsWith(place) ? [{ ref, at: at[index] ?? 0 }] : [])).sort((a, b) => b.at - a.at);
    });
  }

  /** The rows of these messages, the newest first. */
  rows(refs: readonly string[]): Promise<FoundRow[]> {
    return this.next(async () => {
      const wanted = new Set(refs), found: FoundRow[] = [], lost: Segment[] = [];
      for (const segment of new Set(refs.flatMap(ref => this.where.get(ref) ?? []))) {
        const index = await this.index(segment);
        if (!index) lost.push(segment);
        else for (const row of index.rows) if (wanted.has(row.ref)) found.push({ ...row, unread: this.unread.has(row.ref), starred: this.starred.has(row.ref) });
      }
      await this.lost(lost);
      return found.sort((a, b) => b.at - a.at);
    });
  }

  /** The newest that match, one of each: a message can be in several folders. */
  find({ words = "", folder, from = "", subject = "", unread, since, messageId, limit }: KeptWish): Promise<FoundRow[]> {
    return this.next(async () => {
      const every = foldedWords(words), sender = foldSearchText(from), about = foldSearchText(subject);
      if (words.trim() && !every.length) return [];
      const place = folder === undefined ? "" : inFolder(folder), found: FoundRow[] = [], lost: Segment[] = [];
      for (const segment of this.book.segments) {
        const index = await this.index(segment);
        if (!index) { lost.push(segment); continue; }
        for (const [at, row] of index.rows.entries()) {
          if (!row.ref.startsWith(place) || unread && !this.unread.has(row.ref) || since !== undefined && row.at < since || messageId !== undefined && row.messageId !== messageId) continue;
          if (sender && !foldSearchText(row.from).includes(sender) || about && !foldSearchText(row.subject).includes(about)) continue;
          const text = index.words[at] ?? "";
          if (every.every(word => text.includes(word))) found.push({ ...row, unread: this.unread.has(row.ref), starred: this.starred.has(row.ref) });
        }
      }
      await this.lost(lost);
      // The one in the inbox stands for its copies, because the lists know it under that name.
      const inbox = inFolder("INBOX"), only = new Map<string, FoundRow>();
      for (const row of found) {
        const name = folder === undefined && row.messageId || row.ref, other = only.get(name);
        if (!other || row.ref.startsWith(inbox)) only.set(name, row);
      }
      return [...only.values()].sort((a, b) => b.at - a.at).slice(0, limit);
    });
  }

  /** Nothing is written any more, and nothing is known. The files are deleted with those of its account. */
  close() {
    this.closed = true;
    this.book = blank();
    this.folders.clear();
    this.open.clear();
    this.note();
  }
}

const kept = new WeakMap<UserState, Map<string, KeptMail>>();
export const accountKey = (account: PageAccount) => JSON.stringify(accountOnly(account));

export function keptMail(state: UserState, account: PageAccount): KeptMail {
  const known = kept.get(state) ?? new Map<string, KeptMail>(), key = accountKey(account);
  kept.set(state, known);
  const mail = known.get(key) ?? new KeptMail(key);
  known.set(key, mail);
  return mail;
}
/** Forgets the mail of every account but these. Their files go in the same step, see mail-store.ts. */
export function closeKeptMail(state: UserState, keys: readonly string[]) {
  const known = kept.get(state);
  for (const [key, mail] of known ?? []) if (!keys.includes(key)) { mail.close(); known?.delete(key); }
}
/** Forgets the mail of one account that is still shown, because it may not be read any more. */
export function forgetKeptMail(state: UserState, account: PageAccount) {
  const key = accountKey(account);
  kept.get(state)?.get(key)?.close();
  kept.get(state)?.delete(key);
  keepMailParts(DATA_DIR, key, new Set());
}

/** How many of an account's newest messages the person wants here. */
export function keptAmount(state: UserState, account: PageAccount): number {
  const { amount = usualAmount(account.app) } = state.pages?.mailKept?.find(item => samePageAccount(item, account)) ?? {};
  return amount === KEEP_EVERYTHING ? MAX_KEPT : amount;
}
/** Even "everything" ends somewhere, so that one mailbox can't fill the memory. */
export const MAX_KEPT = 100_000;
