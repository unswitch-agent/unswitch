// Each chat has an encrypted catalog and immutable encrypted tool outputs.
// Only the small catalog is replaced on append. FTS5 is a rebuildable RAM view.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { brokerDirectory, syncPrivateDirectory, writePrivate, writePrivateExclusive } from "./private.ts";
import { seal, unseal } from "./sealed.ts";

export interface ArchivedEntrySummary {
  id: string;
  toolName: string;
  source: string;
  charCount: number;
  chunkCount: number;
  createdAt: number;
}

const directory = (root: string) => join(root, "context-archive");
const digest = (id: string) => createHash("sha256").update(id).digest("hex");
const entryName = (chat: string, id: string) => `${chat}-${digest(id)}.enc`;
const catalogName = (chat: string) => `${chat}.enc`;
const invalid = () => new Error("Invalid tool archive. Preserve the original and restore from a verified copy.");

function readRecord(dir: string, name: string): Buffer {
  const fd = openSync(join(dir, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw invalid();
    return unseal("tool-archive", name, readFileSync(fd));
  } finally { closeSync(fd); }
}

const sealedRecord = (name: string, record: unknown) => seal("tool-archive", name, Buffer.from(JSON.stringify(record)));

function metadata(row: Record<string, unknown>): ArchivedEntrySummary {
  const { id, toolName, source, charCount, chunkCount, createdAt } = row;
  if (typeof id !== "string" || !id || typeof toolName !== "string" || typeof source !== "string" ||
      typeof charCount !== "number" || !Number.isSafeInteger(charCount) || charCount < 0 ||
      typeof chunkCount !== "number" || !Number.isSafeInteger(chunkCount) || chunkCount < 1 ||
      typeof createdAt !== "number" || !Number.isSafeInteger(createdAt)) throw invalid();
  return { id, toolName, source, charCount, chunkCount, createdAt };
}

function catalog(dir: string, chat: string): ArchivedEntrySummary[] {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isDirectory()) throw invalid();
  const name = catalogName(chat);
  if (!lstatSync(join(dir, name), { throwIfNoEntry: false })) return [];
  const raw: unknown = JSON.parse(readRecord(dir, name).toString("utf8"));
  if (!Array.isArray(raw)) throw invalid();
  return raw.map(metadata);
}

export function archiveCatalog(root: string, chatId: string) {
  return catalog(directory(root), digest(chatId));
}

function chunksOf(dir: string, chat: string, entry: ArchivedEntrySummary): string[] {
  const bytes = readRecord(dir, entryName(chat, entry.id));
  const chunks: unknown = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(chunks) || chunks.length !== entry.chunkCount || chunks.some(chunk => typeof chunk !== "string")) throw invalid();
  return chunks;
}

/** Every saved output of a chat with its text, or only the one with this ID. */
export function* archivedRecords(root: string, chatId: string, id?: string) {
  const dir = directory(root);
  const chat = digest(chatId);
  for (const meta of catalog(dir, chat)) {
    if (!id || meta.id === id) yield { meta, chunks: chunksOf(dir, chat, meta) };
  }
}

export function storeArchiveEntry(root: string, chatId: string, entry: ArchivedEntrySummary, chunks: string[], limit: number) {
  const dir = brokerDirectory(directory(root));
  const chat = digest(chatId);
  const list = catalog(dir, chat);
  const file = entryName(chat, entry.id);
  writePrivateExclusive(join(dir, file), sealedRecord(file, chunks));
  list.push(entry);
  const expired = list.splice(0, Math.max(list.length - limit, 0));
  writePrivate(join(dir, catalogName(chat)), sealedRecord(catalogName(chat), list));
  for (const old of expired) rmSync(join(dir, entryName(chat, old.id)), { force: true });
}

export function removeArchivedChat(root: string, chatId: string) {
  const dir = directory(root);
  if (!lstatSync(dir, { throwIfNoEntry: false })) return;
  brokerDirectory(dir);
  const chat = digest(chatId);
  // Unpublish first so a crash cannot leave references to deleted entries.
  rmSync(join(dir, catalogName(chat)), { force: true });
  syncPrivateDirectory(dir);
  for (const name of readdirSync(dir)) {
    if (name.startsWith(chat) && /^(?:-[0-9a-f]{64})?\.enc(?:\.tmp-\d+-[0-9a-f]{12})?$/.test(name.slice(chat.length))) {
      rmSync(join(dir, name), { force: true });
    }
  }
  syncPrivateDirectory(dir);
}

function validateDirectory(dir: string): string[] {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isDirectory()) throw invalid();
  const names = readdirSync(dir);
  for (const name of names) {
    const item = lstatSync(join(dir, name));
    if (!item.isFile() || item.nlink !== 1 || item.dev !== info.dev) throw invalid();
  }
  return names;
}

export function verifyArchive(root: string): void {
  const dir = directory(root);
  for (const name of validateDirectory(dir)) {
    if (/^[a-f0-9]{64}\.enc$/.test(name)) {
      const chat = name.slice(0, 64);
      for (const meta of catalog(dir, chat)) chunksOf(dir, chat, meta);
    } else if (/^[a-f0-9]{64}-[a-f0-9]{64}\.enc$/.test(name)) {
      // Preserve even unreferenced entries from interrupted writes.
      readRecord(dir, name);
    } else throw invalid();
  }
}
