// Per-chat SQLite FTS5 archive for oversized tool outputs so the live model transcript stores
// compact previews while full content remains searchable on demand within the same chat.

import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { resultCharsForContext } from "../core/read-budget.ts";
import { DATA_DIR, newId } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import { isSealed } from "../store/sealed.ts";
import { archiveCatalog, archivedRecords, removeArchivedChat, storeArchiveEntry, type ArchivedEntrySummary } from "../store/sealed-archive.ts";

export type { ArchivedEntrySummary };

const MAX_ARCHIVE_THRESHOLD_CHARS = 32_000;
const PREVIEW_HEAD_CHARS = 1_400;
const PREVIEW_TAIL_CHARS = 400;
const CHUNK_TARGET_CHARS = 1_500;
const CHUNK_OVERLAP_CHARS = 150;
const MAX_ENTRIES_PER_CHAT = 200;
const MAX_SEARCH_RETURN_CHARS = 8_000;

/** Scales single-output ingest archiving up with model context window while keeping small models tight. */
export function archiveThresholdForContext(contextWindow: number): number {
  return resultCharsForContext(contextWindow, MAX_ARCHIVE_THRESHOLD_CHARS);
}

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type SqliteConstructor = new (path: string) => SqliteDatabase;

export interface ArchivedSearchMatch {
  entryId: string;
  toolName: string;
  source: string;
  chunkIndex: number;
  chunkCount: number;
  text: string;
}

export interface ArchivedSearchResult {
  matches: ArchivedSearchMatch[];
  totalEntries: number;
  /** Set when reading one entry in order and more of it remains. */
  nextOffset?: number;
}

interface MemoryEntry {
  meta: ArchivedEntrySummary;
  chunks: string[];
}

const loadModule: (id: string) => unknown = createRequire(import.meta.url);
const memoryFallback = new Map<string, MemoryEntry[]>();
/** One tool call asks for its sources several times. Keeps the answer to the last search, never the text it found. */
let lastSources: { search: string; sources: string[] } | undefined;

let dbHandle: SqliteDatabase | null = null;
let dbHandlePath: string | null = null;

function archiveDir(): string {
  return join(DATA_DIR, "context-archive");
}

function dbFilePath(): string {
  return join(archiveDir(), "archive.sqlite");
}

function lockArchiveFiles(dir: string, dbPath: string): void {
  if (process.platform === "win32") return;
  for (const target of [dir, dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!existsSync(target)) continue;
    try {
      chmodSync(target, target === dir ? 0o700 : 0o600);
    } catch {
      // Best-effort owner-only permissions on archival storage.
    }
  }
}

function openSqliteHandle(dbPath: string): SqliteDatabase | null {
  try {
    const ctor = loadModule("better-sqlite3");
    if (typeof ctor === "function") {
      return new (ctor as SqliteConstructor)(dbPath);
    }
  } catch {
    // Fall back to built-in node:sqlite when native better-sqlite3 ABI mismatches this Node runtime.
  }
  try {
    const mod = loadModule("node:sqlite") as { DatabaseSync?: SqliteConstructor } | undefined;
    if (mod && typeof mod.DatabaseSync === "function") {
      return new mod.DatabaseSync(dbPath);
    }
  } catch (err) {
    console.warn("[context-archive] SQLite unavailable, using bounded memory fallback:", scrubLogMessage(err));
  }
  return null;
}

function ensureArchiveDb(chatId: string): SqliteDatabase | null {
  const dir = archiveDir();
  const sealed = isSealed();
  const path = sealed ? ":memory:" : dbFilePath();
  if (!sealed && dbHandle && dbHandlePath === path && existsSync(path)) return dbHandle;
  if (dbHandle) {
    try {
      dbHandle.close();
    } catch {
      // Ignore errors closing an obsolete or relocated handle.
    }
    dbHandle = null;
    dbHandlePath = null;
  }
  try {
    if (!sealed) mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  const db = openSqliteHandle(path);
  if (!db) return null;
  try {
    db.exec(`
      PRAGMA temp_store = MEMORY;
      PRAGMA journal_mode = ${sealed ? "MEMORY" : "WAL"};
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        source TEXT NOT NULL,
        char_count INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_entries_chat_created ON entries (chat_id, created_at);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        entry_id UNINDEXED,
        chat_id UNINDEXED,
        chunk_index UNINDEXED,
        content,
        tokenize='porter unicode61'
      );
    `);
    if (sealed) {
      // Load one chat, on demand. There is never a plaintext SQLite main file,
      // index, journal or WAL. The encrypted entries remain authoritative.
      withTransaction(db, () => {
        const insertEntry = db.prepare("INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?)");
        const insertChunk = db.prepare("INSERT INTO chunks_fts (entry_id, chat_id, chunk_index, content) VALUES (?, ?, ?, ?)");
        for (const { meta, chunks } of archivedRecords(DATA_DIR, chatId)) {
          insertEntry.run(meta.id, chatId, meta.toolName, meta.source, meta.charCount, meta.chunkCount, meta.createdAt);
          chunks.forEach((text, index) => insertChunk.run(meta.id, chatId, index, text));
        }
      });
      return db;
    }
    lockArchiveFiles(dir, path);
    dbHandle = db;
    dbHandlePath = path;
    return db;
  } catch (err) {
    console.warn("[context-archive] failed to initialize FTS5 schema:", scrubLogMessage(err));
    try {
      db.close();
    } catch {
      // Ignore cleanup failure after schema init error.
    }
    return null;
  }
}

function withTransaction(db: SqliteDatabase, work: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    work();
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors after original failure.
    }
    throw err;
  }
}

function chunkToolText(text: string): string[] {
  const chunks: string[] = [];
  let pos = 0;
  const splitsCharacter = (at: number) => /[\uDC00-\uDFFF]/.test(text[at] ?? "") && /[\uD800-\uDBFF]/.test(text[at - 1] ?? "");
  while (pos < text.length) {
    let end = Math.min(text.length, pos + CHUNK_TARGET_CHARS);
    if (end < text.length) {
      const newline = text.lastIndexOf("\n", end);
      if (newline > pos + Math.floor(CHUNK_TARGET_CHARS * 0.55)) {
        end = newline + 1;
      }
      if (splitsCharacter(end)) end--;
    }
    const piece = text.slice(pos, end);
    if (piece.length > 0) chunks.push(piece);
    if (end >= text.length) break;
    pos = Math.max(pos + 1, end - CHUNK_OVERLAP_CHARS);
    if (splitsCharacter(pos)) pos--;
  }
  return chunks.length ? chunks : [text.slice(0, CHUNK_TARGET_CHARS)];
}

export function buildArchivePreview(id: string, toolName: string, text: string): string {
  const head = text.slice(0, PREVIEW_HEAD_CHARS).trimEnd();
  const tail = text.length > PREVIEW_HEAD_CHARS + PREVIEW_TAIL_CHARS ? text.slice(-PREVIEW_TAIL_CHARS).trimStart() : "";
  const note = `[Archived ${text.length} chars from ${toolName} as ${id}. Call search_tool_output(id: "${id}", query: "...") or search_tool_output(id: "${id}", offset: 0) to read it in order.]`;
  return tail ? `${head}\n…\n${note}\n…\n${tail}` : `${head}\n…\n${note}`;
}

export function archiveToolOutput(opts: {
  chatId: string;
  toolName: string;
  text: string;
  source?: string;
}): { id: string; charCount: number; chunkCount: number; preview: string } {
  const id = newId("ctx");
  const chunks = chunkToolText(opts.text);
  const createdAt = Date.now();
  const source = opts.source ?? opts.toolName;
  const charCount = opts.text.length;
  const chunkCount = chunks.length;
  const preview = buildArchivePreview(id, opts.toolName, opts.text);

  if (isSealed()) {
    const meta = { id, toolName: opts.toolName, source, charCount, chunkCount, createdAt };
    storeArchiveEntry(DATA_DIR, opts.chatId, meta, chunks, MAX_ENTRIES_PER_CHAT);
    return { id, charCount, chunkCount, preview };
  }
  const db = ensureArchiveDb(opts.chatId);
  if (db) {
    try {
      withTransaction(db, () => {
        db.prepare(
          "INSERT INTO entries (id, chat_id, tool_name, source, char_count, chunk_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(id, opts.chatId, opts.toolName, source, charCount, chunkCount, createdAt);
        const insertChunk = db.prepare(
          "INSERT INTO chunks_fts (entry_id, chat_id, chunk_index, content) VALUES (?, ?, ?, ?)",
        );
        chunks.forEach((chunk, index) => {
          insertChunk.run(id, opts.chatId, index, chunk);
        });
        const oldRows = db
          .prepare(
            "SELECT id FROM entries WHERE chat_id = ? ORDER BY created_at DESC LIMIT -1 OFFSET ?",
          )
          .all(opts.chatId, MAX_ENTRIES_PER_CHAT);
        for (const row of oldRows) {
          const oldId = String(row.id ?? "");
          if (!oldId) continue;
          db.prepare("DELETE FROM chunks_fts WHERE chat_id = ? AND entry_id = ?").run(opts.chatId, oldId);
          db.prepare("DELETE FROM entries WHERE chat_id = ? AND id = ?").run(opts.chatId, oldId);
        }
      });
      return { id, charCount, chunkCount, preview };
    } catch (err) {
      console.warn("[context-archive] archive write fell back to memory:", scrubLogMessage(err));
    }
  }

  const list = memoryFallback.get(opts.chatId) ?? [];
  list.push({
    meta: { id, toolName: opts.toolName, source, charCount, chunkCount, createdAt },
    chunks,
  });
  if (list.length > MAX_ENTRIES_PER_CHAT) list.splice(0, list.length - MAX_ENTRIES_PER_CHAT);
  memoryFallback.set(opts.chatId, list);
  return { id, charCount, chunkCount, preview };
}

function buildFtsQuery(raw: string): { ftsQuery: string | null; terms: string[] } {
  const words = [...new Set(raw.match(/[\p{L}\p{N}_]{2,}/gu) ?? [])].slice(0, 8);
  if (!words.length) return { ftsQuery: null, terms: [] };
  const ftsQuery = words.map((w) => `"${w}"*`).join(" OR ");
  return { ftsQuery, terms: words.map((w) => w.toLowerCase()) };
}

/** Neighbouring chunks repeat a little text so a search never misses a phrase at the edge. Drop it when reading in order. */
function withoutOverlap(previous: string, text: string): string {
  for (const size of [CHUNK_OVERLAP_CHARS, CHUNK_OVERLAP_CHARS + 1]) {
    if (text.length > size && previous.endsWith(text.slice(0, size))) return text.slice(size);
  }
  return text;
}

/** As many whole chunks as fit, in order, and the offset that continues after them. */
function readInOrder(rows: ArchivedSearchMatch[], maxChars: number): Pick<ArchivedSearchResult, "matches" | "nextOffset"> {
  const matches: ArchivedSearchMatch[] = [];
  let used = 0;
  let previous = "";
  for (const row of rows) {
    const text = matches.length ? withoutOverlap(previous, row.text) : row.text;
    if (matches.length && used + text.length > maxChars) break;
    matches.push({ ...row, text });
    used += text.length;
    previous = row.text;
  }
  const last = matches.at(-1);
  return { matches, ...(last && last.chunkIndex + 1 < last.chunkCount ? { nextOffset: last.chunkIndex + 1 } : {}) };
}

function capSearchMatches(matches: ArchivedSearchMatch[]): ArchivedSearchMatch[] {
  const capped: ArchivedSearchMatch[] = [];
  let usedChars = 0;
  for (const m of matches) {
    if (usedChars >= MAX_SEARCH_RETURN_CHARS) break;
    const remaining = MAX_SEARCH_RETURN_CHARS - usedChars;
    const text = m.text.length > remaining ? `${m.text.slice(0, remaining)}…` : m.text;
    capped.push({ ...m, text });
    usedChars += text.length;
  }
  return capped;
}

export function searchArchivedOutputs(opts: {
  chatId: string;
  query?: string;
  id?: string;
  limit?: number;
  offset?: number;
  /** How much to return when reading one entry in order. */
  maxChars?: number;
}): ArchivedSearchResult {
  const maxChars = opts.maxChars ?? MAX_SEARCH_RETURN_CHARS;
  const inOrder = Math.ceil(maxChars / (CHUNK_TARGET_CHARS * 0.4)) + 1;
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 5)), 10);
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const query = typeof opts.query === "string" ? opts.query.trim() : "";
  const id = typeof opts.id === "string" && opts.id.trim() ? opts.id.trim() : undefined;

  // The index of an encrypted archive is built from every output. Reading one in order needs only that one.
  const db = isSealed() && !query && id ? null : ensureArchiveDb(opts.chatId);
  if (db) {
    try {
      const countRow = db.prepare("SELECT COUNT(*) AS count FROM entries WHERE chat_id = ?").get(opts.chatId);
      const totalEntries = Number(countRow?.count ?? 0);
      if (totalEntries === 0) return { matches: [], totalEntries: 0 };

      let rows: Record<string, unknown>[] = [];
      if (!query && id) {
        rows = db
          .prepare(
            `SELECT c.entry_id AS entryId, e.tool_name AS toolName, e.source AS source,
                    CAST(c.chunk_index AS INTEGER) AS chunkIndex, e.chunk_count AS chunkCount, c.content AS text
             FROM chunks_fts c
             JOIN entries e ON e.id = c.entry_id AND e.chat_id = c.chat_id
             WHERE c.chat_id = ? AND c.entry_id = ? AND CAST(c.chunk_index AS INTEGER) >= ?
             ORDER BY CAST(c.chunk_index AS INTEGER) ASC
             LIMIT ?`,
          )
          .all(opts.chatId, id, offset, opts.limit === undefined ? inOrder : limit);
      } else if (query) {
        const { ftsQuery } = buildFtsQuery(query);
        if (ftsQuery) {
          rows = id
            ? db
                .prepare(
                  `SELECT c.entry_id AS entryId, e.tool_name AS toolName, e.source AS source,
                          CAST(c.chunk_index AS INTEGER) AS chunkIndex, e.chunk_count AS chunkCount, c.content AS text
                   FROM chunks_fts c
                   JOIN entries e ON e.id = c.entry_id AND e.chat_id = c.chat_id
                   WHERE chunks_fts MATCH ? AND c.chat_id = ? AND c.entry_id = ?
                   ORDER BY bm25(chunks_fts) ASC
                   LIMIT ?`,
                )
                .all(ftsQuery, opts.chatId, id, limit)
            : db
                .prepare(
                  `SELECT c.entry_id AS entryId, e.tool_name AS toolName, e.source AS source,
                          CAST(c.chunk_index AS INTEGER) AS chunkIndex, e.chunk_count AS chunkCount, c.content AS text
                   FROM chunks_fts c
                   JOIN entries e ON e.id = c.entry_id AND e.chat_id = c.chat_id
                   WHERE chunks_fts MATCH ? AND c.chat_id = ?
                   ORDER BY bm25(chunks_fts) ASC
                   LIMIT ?`,
                )
                .all(ftsQuery, opts.chatId, limit);
        }
        if (!rows.length) {
          const escapedQuery = query.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`);
          const needle = `%${escapedQuery}%`;
          rows = id
            ? db
                .prepare(
                  `SELECT c.entry_id AS entryId, e.tool_name AS toolName, e.source AS source,
                          CAST(c.chunk_index AS INTEGER) AS chunkIndex, e.chunk_count AS chunkCount, c.content AS text
                   FROM chunks_fts c
                   JOIN entries e ON e.id = c.entry_id AND e.chat_id = c.chat_id
                   WHERE c.chat_id = ? AND c.entry_id = ? AND LOWER(c.content) LIKE ? ESCAPE '\\'
                   ORDER BY CAST(c.chunk_index AS INTEGER) ASC
                   LIMIT ?`,
                )
                .all(opts.chatId, id, needle, limit)
            : db
                .prepare(
                  `SELECT c.entry_id AS entryId, e.tool_name AS toolName, e.source AS source,
                          CAST(c.chunk_index AS INTEGER) AS chunkIndex, e.chunk_count AS chunkCount, c.content AS text
                   FROM chunks_fts c
                   JOIN entries e ON e.id = c.entry_id AND e.chat_id = c.chat_id
                   WHERE c.chat_id = ? AND LOWER(c.content) LIKE ? ESCAPE '\\'
                   ORDER BY e.created_at DESC, CAST(c.chunk_index AS INTEGER) ASC
                   LIMIT ?`,
                )
                .all(opts.chatId, needle, limit);
        }
      }

      const matches: ArchivedSearchMatch[] = rows.map((r) => ({
        entryId: String(r.entryId ?? ""),
        toolName: String(r.toolName ?? ""),
        source: String(r.source ?? ""),
        chunkIndex: Number(r.chunkIndex ?? 0),
        chunkCount: Number(r.chunkCount ?? 1),
        text: String(r.text ?? ""),
      }));
      return !query && id ? { ...readInOrder(matches, maxChars), totalEntries } : { matches: capSearchMatches(matches), totalEntries };
    } catch (err) {
      console.warn("[context-archive] FTS5 search failed:", scrubLogMessage(err));
    } finally {
      if (isSealed()) db.close();
    }
  }

  const saved = memoryFallback.get(opts.chatId) ?? [];
  const totalEntries = isSealed() ? archiveCatalog(DATA_DIR, opts.chatId).length : saved.length;
  const scoped = isSealed() ? [...archivedRecords(DATA_DIR, opts.chatId, id)] : saved.filter((e) => !id || e.meta.id === id);
  if (!query && id) {
    const entry = scoped[0];
    if (!entry) return { matches: [], totalEntries };
    const matches = entry.chunks.slice(offset, offset + (opts.limit === undefined ? inOrder : limit)).map((text, i) => ({
      entryId: entry.meta.id,
      toolName: entry.meta.toolName,
      source: entry.meta.source,
      chunkIndex: offset + i,
      chunkCount: entry.meta.chunkCount,
      text,
    }));
    return { ...readInOrder(matches, maxChars), totalEntries };
  }
  const { terms } = buildFtsQuery(query);
  const scored: { score: number; match: ArchivedSearchMatch }[] = [];
  for (const entry of scoped) {
    entry.chunks.forEach((text, chunkIndex) => {
      const lower = text.toLowerCase();
      const score = terms.length
        ? terms.reduce((sum, term) => sum + (lower.includes(term) ? 1 : 0), 0)
        : lower.includes(query.toLowerCase())
          ? 1
          : 0;
      if (score > 0) {
        scored.push({
          score,
          match: {
            entryId: entry.meta.id,
            toolName: entry.meta.toolName,
            source: entry.meta.source,
            chunkIndex,
            chunkCount: entry.meta.chunkCount,
            text,
          },
        });
      }
    });
  }
  scored.sort((a, b) => b.score - a.score || a.match.chunkIndex - b.match.chunkIndex);
  return { matches: capSearchMatches(scored.slice(0, limit).map((s) => s.match)), totalEntries };
}

export function listArchivedEntries(chatId: string): ArchivedEntrySummary[] {
  return archivedEntries(chatId).slice(0, 50);
}

/** Where the text that a search returns came from. Opens saved outputs only when a query could match several sources. */
export function archivedSources(opts: { chatId: string; query?: string; id?: string }): string[] {
  const id = opts.id?.trim();
  const entries = archivedEntries(opts.chatId).filter((e) => !id || e.id === id);
  const sources = [...new Set(entries.map((e) => e.source))];
  if (sources.length < 2) return sources;
  const search = JSON.stringify([opts.chatId, opts.query, entries.length, entries[0]!.id]);
  if (lastSources?.search !== search) {
    lastSources = { search, sources: [...new Set(searchArchivedOutputs(opts).matches.map((m) => m.source))] };
  }
  return lastSources.sources;
}

/** Newest first, without their text. */
function archivedEntries(chatId: string): ArchivedEntrySummary[] {
  if (isSealed()) return archiveCatalog(DATA_DIR, chatId).reverse();
  const db = ensureArchiveDb(chatId);
  if (db) {
    try {
      const rows = db
        .prepare(
          "SELECT id, tool_name AS toolName, source, char_count AS charCount, chunk_count AS chunkCount, created_at AS createdAt FROM entries WHERE chat_id = ? ORDER BY created_at DESC",
        )
        .all(chatId);
      return rows.map((r) => ({
        id: String(r.id ?? ""),
        toolName: String(r.toolName ?? ""),
        source: String(r.source ?? ""),
        charCount: Number(r.charCount ?? 0),
        chunkCount: Number(r.chunkCount ?? 1),
        createdAt: Number(r.createdAt ?? 0),
      }));
    } catch {
      // Fall through to memory fallback entries.
    }
  }
  return (memoryFallback.get(chatId) ?? []).map((e) => e.meta).reverse();
}

export function deleteArchivedChat(chatId: string): void {
  lastSources = undefined;
  if (isSealed()) return removeArchivedChat(DATA_DIR, chatId);
  // Absence is fine. A read error or an existing archive we cannot open is not.
  if (statSync(dbFilePath(), { throwIfNoEntry: false })) {
    const db = ensureArchiveDb(chatId);
    if (!db) throw new Error("Could not open archived tool results for deletion.");
    withTransaction(db, () => {
      db.prepare("DELETE FROM chunks_fts WHERE chat_id = ?").run(chatId);
      db.prepare("DELETE FROM entries WHERE chat_id = ?").run(chatId);
    });
  }
  memoryFallback.delete(chatId);
}

export function clearContextArchive(): void {
  lastSources = undefined;
  memoryFallback.clear();
  if (dbHandle) {
    dbHandle.close();
    dbHandle = null;
    dbHandlePath = null;
  }
  rmSync(archiveDir(), { recursive: true, force: true });
}
