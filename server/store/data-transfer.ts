// ZIP data export & import service for chats, projects, memory, files/audio, and built-in notes.
// Built-in notes are exported and restored ONLY when Notes is not connected to Obsidian or Notion,
// and all built-in note I/O routes strictly through the OS-sandboxed file-worker.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { MAX_CONNECTOR_FILE_BYTES } from "../../shared/connector-files.ts";
import {
  MAX_IMPORT_ZIP_BYTES,
  type Artifact,
  type DataImportSummary,
  type NotesProvider,
  type NoteTreeNode,
} from "../../shared/types.ts";
import { notesFileRequest, sandboxAllowsFiles } from "../files/sandbox/index.ts";
import { importMemories } from "../memory/store.ts";
import { importSchedules } from "../schedules/store.ts";
import {
  currentNotesConfig,
  defaultNotesRoot,
  listTreeSandboxed,
  MAX_NOTE_BYTES,
  resolveLexicalNotePath,
} from "../notes/store.ts";
import { APP_VERSION } from "../version.ts";
import { audioFile, writeAudioFile, type AudioFormat } from "./audio.ts";
import {
  CHAT_FILES_TOTAL_BYTES,
  chatFilePath,
  totalChatFileBytes,
  writeRestoredChatFile,
} from "./chat-files.ts";
import { emit, flush, newId, user } from "./db.ts";
import {
  ARTIFACT_ID_RE,
  asRecord,
  exportArtifactMeta,
  exportChat,
  exportMemoryPayload,
  exportMessagesMap,
  exportProject,
  exportSchedule,
  exportTranscriptsMap,
  EXPORT_MAX_ARTIFACTS,
  parseSafeJson,
  planChatImports,
  planProjectImports,
  sanitizeArtifactStructure,
  sanitizeMessagesForChat,
  sanitizeTranscript,
  type PlannedArtifactImport,
} from "./data-transfer-sanitize.ts";
import { privateDir } from "./private.ts";
import { readZipArchive, writeZipArchive, ZipArchiveError, type ZipWriteEntry } from "./zip-archive.ts";

export const EXPORT_ARCHIVE_FORMAT = "unswitch-export";
export const EXPORT_ARCHIVE_VERSION = 1;

const MAX_ARCHIVE_ENTRIES = 10_000;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_DATA_JSON_BYTES = 128 * 1024 * 1024;
const MAX_IMPORT_AUDIO_BYTES = 256 * 1024 * 1024;
const MAX_IMPORT_NOTES = 2_000;
const ALREADY_COMPRESSED_MIME_RE = /^(?:audio\/mpeg|image\/(?:jpeg|png|webp|gif|avif|heic)|video\/|application\/(?:zip|gzip|pdf|vnd\.openxmlformats-))/i;

export class DataTransferError extends Error {
  readonly status: 400 | 409 | 413 | 422;
  constructor(message: string, status: 400 | 409 | 413 | 422 = 400) {
    super(message);
    this.name = "DataTransferError";
    this.status = status;
  }
}

export interface ExportManifest {
  format: typeof EXPORT_ARCHIVE_FORMAT;
  version: typeof EXPORT_ARCHIVE_VERSION;
  exportedAt: string;
  appVersion: string;
  includes: {
    chats: true;
    projects: true;
    schedules: true;
    memory: true;
    files: true;
    notes: boolean;
    notesProvider: NotesProvider;
  };
  counts: {
    chats: number;
    projects: number;
    schedules: number;
    memories: number;
    files: number;
    notes: number;
  };
}

interface CollectedBuiltInNotes {
  notes: { relPath: string; content: string; updatedAt: number }[];
  emptyFolders: { relPath: string; updatedAt: number }[];
}

async function collectBuiltInNotesForExport(): Promise<CollectedBuiltInNotes> {
  const out: CollectedBuiltInNotes = { notes: [], emptyFolders: [] };
  if (!sandboxAllowsFiles()) return out;
  const root = defaultNotesRoot();
  if (!existsSync(root)) return out;

  const request = <T>(op: string, args: object) => notesFileRequest<T>(root, op, args);
  let tree: NoteTreeNode[];
  try {
    tree = await listTreeSandboxed(request, root);
  } catch {
    return out;
  }

  const walk = async (nodes: readonly NoteTreeNode[]): Promise<void> => {
    for (const node of nodes) {
      if (node.kind === "folder") {
        if (!node.children || node.children.length === 0) {
          out.emptyFolders.push({ relPath: node.path, updatedAt: node.updatedAt ?? Date.now() });
        } else {
          await walk(node.children);
        }
        continue;
      }
      if (node.kind === "note") {
        const { rel, full } = resolveLexicalNotePath(root, node.path, { requireMarkdown: true });
        try {
          const read = await request<{ text: string; modified?: number }>("read", {
            path: full,
            maxBytes: MAX_NOTE_BYTES,
            failIfTooLarge: true,
          });
          out.notes.push({ relPath: rel, content: read.text, updatedAt: read.modified ?? node.updatedAt ?? Date.now() });
        } catch {
          // Skip unreadable or oversized notes rather than failing the whole export.
        }
      }
    }
  };
  await walk(tree);
  return out;
}

/**
 * Exports the user's chats, projects, memory, files/audio, and (when Notes is not connected
 * to Obsidian or Notion) built-in Markdown notes into a single PKZIP archive.
 * Never exports secrets, vault keys, OAuth tokens, permissions, or internal runtime metadata.
 */
export async function exportUserDataZip(userId: string): Promise<{ zip: Buffer; manifest: ExportManifest }> {
  const state = user(userId);
  const now = Date.now();
  const entries: ZipWriteEntry[] = [];

  const projects = state.projects.map(exportProject);
  const chats = state.chats.map(exportChat);
  const schedules = state.schedules.map(exportSchedule);
  const messages = exportMessagesMap(state.messages);
  const transcripts = exportTranscriptsMap(state.chats, state.transcripts);
  const memoryPayload = exportMemoryPayload(state);

  const exportedArtifacts: Artifact[] = [];
  const binaryEntries: ZipWriteEntry[] = [];

  for (const rawArtifact of state.artifacts) {
    const artifact = exportArtifactMeta(rawArtifact);
    if (artifact.file) {
      let diskPath: string | null = null;
      try {
        diskPath = chatFilePath(artifact.id);
      } catch {
        diskPath = null;
      }
      if (diskPath && existsSync(diskPath)) {
        const bytes = readFileSync(diskPath);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        artifact.file = { ...artifact.file, bytes: bytes.length, sha256 };
        binaryEntries.push({
          path: `files/${artifact.id}`,
          data: bytes,
          mtimeMs: artifact.createdAt,
          compress: !ALREADY_COMPRESSED_MIME_RE.test(artifact.file.mime),
        });
      } else {
        delete artifact.file;
        if (artifact.kind === "file") continue;
      }
    }

    if (artifact.kind === "audio" && artifact.audio) {
      const preferred: AudioFormat = artifact.audio.format === "mp3" ? "mp3" : "wav";
      const fallback: AudioFormat = preferred === "mp3" ? "wav" : "mp3";
      let resolvedFormat: AudioFormat | null = null;
      let resolvedPath: string | null = null;
      for (const fmt of [preferred, fallback] as const) {
        try {
          const candidate = audioFile(artifact.id, fmt);
          if (existsSync(candidate)) {
            resolvedFormat = fmt;
            resolvedPath = candidate;
            break;
          }
        } catch {
          // Invalid audio id format; skip binary.
        }
      }
      if (resolvedFormat && resolvedPath) {
        const bytes = readFileSync(resolvedPath);
        artifact.audio = { ...artifact.audio, format: resolvedFormat, bytes: bytes.length };
        binaryEntries.push({
          path: `audio/${artifact.id}.${resolvedFormat}`,
          data: bytes,
          mtimeMs: artifact.createdAt,
          compress: resolvedFormat === "wav",
        });
      } else {
        continue;
      }
    }

    exportedArtifacts.push(artifact);
  }

  const notesCfg = currentNotesConfig(userId);
  const includeNotes = notesCfg.provider === "builtin";
  const builtInNotes = includeNotes ? await collectBuiltInNotesForExport() : { notes: [], emptyFolders: [] };

  const manifest: ExportManifest = {
    format: EXPORT_ARCHIVE_FORMAT,
    version: EXPORT_ARCHIVE_VERSION,
    exportedAt: new Date(now).toISOString(),
    appVersion: APP_VERSION,
    includes: {
      chats: true,
      projects: true,
      schedules: true,
      memory: true,
      files: true,
      notes: includeNotes,
      notesProvider: notesCfg.provider,
    },
    counts: {
      chats: chats.length,
      projects: projects.length,
      schedules: schedules.length,
      memories: memoryPayload.memories.length,
      files: exportedArtifacts.length,
      notes: builtInNotes.notes.length,
    },
  };

  entries.push({ path: "manifest.json", data: JSON.stringify(manifest, null, 2), mtimeMs: now });
  entries.push({ path: "data/projects.json", data: JSON.stringify({ projects }), mtimeMs: now });
  entries.push({ path: "data/chats.json", data: JSON.stringify({ chats, messages, transcripts }), mtimeMs: now });
  entries.push({ path: "data/schedules.json", data: JSON.stringify({ schedules }), mtimeMs: now });
  entries.push({ path: "data/memory.json", data: JSON.stringify(memoryPayload), mtimeMs: now });
  entries.push({ path: "data/files.json", data: JSON.stringify({ artifacts: exportedArtifacts }), mtimeMs: now });

  for (const bin of binaryEntries) entries.push(bin);

  if (includeNotes) {
    for (const folder of builtInNotes.emptyFolders) {
      entries.push({ path: `notes/${folder.relPath}/`, mtimeMs: folder.updatedAt });
    }
    for (const note of builtInNotes.notes) {
      entries.push({ path: `notes/${note.relPath}`, data: note.content, mtimeMs: note.updatedAt });
    }
  }

  return { zip: writeZipArchive(entries), manifest };
}

function isIgnoredOsMetadataPath(path: string): boolean {
  return path.startsWith("__MACOSX/") || path === ".DS_Store" || path.endsWith("/.DS_Store");
}

function entryByteLimitForPath(path: string): number {
  if (isIgnoredOsMetadataPath(path)) return 64 * 1024;
  if (path === "manifest.json") return MAX_MANIFEST_BYTES;
  if (path.startsWith("data/") && path.endsWith(".json")) return MAX_DATA_JSON_BYTES;
  if (path.startsWith("notes/")) return MAX_NOTE_BYTES;
  if (path.startsWith("files/")) return MAX_CONNECTOR_FILE_BYTES;
  if (path.startsWith("audio/")) return MAX_IMPORT_AUDIO_BYTES;
  return 0;
}

function parseJsonEntry(data: Buffer, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseSafeJson(data.toString("utf8"));
  } catch {
    throw new DataTransferError(`Archive file "${label}" contains invalid JSON.`, 400);
  }
  const rec = asRecord(parsed);
  if (!rec) {
    throw new DataTransferError(`Archive file "${label}" has an unexpected structure.`, 400);
  }
  return rec;
}

/**
 * Validates and imports chats, projects, memory, files/audio, and built-in notes from a
 * previously exported Unswitch ZIP archive.
 *
 * Security & atomicity guarantees:
 * - Parses and validates every archive entry, JSON record, SHA-256 checksum, quota, and note path
 *   BEFORE mutating user state or writing to disk.
 * - Never imports credentials, OAuth tokens, permissions, folders, MCP servers, or schedules.
 * - Never writes into an external Obsidian vault or Notion workspace when connected.
 * - Rolls back newly written file/audio bytes if a disk write or sandboxed note write fails.
 */
export async function importUserDataZip(userId: string, zipBytes: Buffer): Promise<DataImportSummary> {
  let entries;
  try {
    entries = readZipArchive(zipBytes, {
      maxZipBytes: MAX_IMPORT_ZIP_BYTES,
      maxEntries: MAX_ARCHIVE_ENTRIES,
      maxEntryBytes: MAX_IMPORT_AUDIO_BYTES,
      maxTotalUncompressedBytes: MAX_TOTAL_UNCOMPRESSED_BYTES,
      entryByteLimit: entryByteLimitForPath,
    });
  } catch (err) {
    if (err instanceof ZipArchiveError) {
      throw new DataTransferError(err.message, err.code === "too-large" ? 413 : 400);
    }
    throw new DataTransferError("That file could not be read as a ZIP archive.", 400);
  }

  const byPath = new Map<string, Buffer>();
  const rawNoteFiles: { relPath: string; data: Buffer }[] = [];
  const rawNoteDirs: string[] = [];

  for (const entry of entries) {
    if (isIgnoredOsMetadataPath(entry.path)) continue;
    if (entry.isDirectory) {
      if (entry.path.startsWith("notes/")) {
        const relDir = entry.path.slice("notes/".length, -1);
        if (relDir) rawNoteDirs.push(relDir);
      } else if (
        entry.path !== "data/" &&
        entry.path !== "files/" &&
        entry.path !== "audio/" &&
        entry.path !== "notes/"
      ) {
        throw new DataTransferError(`Archive contains an unexpected folder: "${entry.path}".`, 400);
      }
      continue;
    }

    if (
      entry.path === "manifest.json" ||
      entry.path === "data/projects.json" ||
      entry.path === "data/chats.json" ||
      entry.path === "data/schedules.json" ||
      entry.path === "data/memory.json" ||
      entry.path === "data/files.json"
    ) {
      byPath.set(entry.path, entry.data);
      continue;
    }

    if (entry.path.startsWith("files/")) {
      const id = entry.path.slice("files/".length);
      if (!ARTIFACT_ID_RE.test(id)) {
        throw new DataTransferError(`Archive contains an invalid file entry: "${entry.path}".`, 400);
      }
      byPath.set(entry.path, entry.data);
      continue;
    }

    if (entry.path.startsWith("audio/")) {
      const name = entry.path.slice("audio/".length);
      if (!/^[a-z0-9_]+\.(?:wav|mp3)$/.test(name)) {
        throw new DataTransferError(`Archive contains an invalid audio entry: "${entry.path}".`, 400);
      }
      byPath.set(entry.path, entry.data);
      continue;
    }

    if (entry.path.startsWith("notes/")) {
      const rel = entry.path.slice("notes/".length);
      rawNoteFiles.push({ relPath: rel, data: entry.data });
      continue;
    }

    throw new DataTransferError(`Archive contains an unexpected file: "${entry.path}".`, 400);
  }

  const manifestBuf = byPath.get("manifest.json");
  if (!manifestBuf) {
    throw new DataTransferError("This ZIP is missing manifest.json and is not a valid export archive.", 400);
  }
  const manifest = parseJsonEntry(manifestBuf, "manifest.json");
  if (manifest.format !== EXPORT_ARCHIVE_FORMAT) {
    throw new DataTransferError("This ZIP is not a valid Unswitch export archive.", 400);
  }
  if (manifest.version !== EXPORT_ARCHIVE_VERSION) {
    throw new DataTransferError(`Unsupported export archive version (${String(manifest.version)}).`, 422);
  }

  const projectsDoc = byPath.has("data/projects.json") ? parseJsonEntry(byPath.get("data/projects.json")!, "data/projects.json") : {};
  const chatsDoc = byPath.has("data/chats.json") ? parseJsonEntry(byPath.get("data/chats.json")!, "data/chats.json") : {};
  const schedulesDoc = byPath.has("data/schedules.json") ? parseJsonEntry(byPath.get("data/schedules.json")!, "data/schedules.json") : {};
  const memoryDoc = byPath.has("data/memory.json") ? parseJsonEntry(byPath.get("data/memory.json")!, "data/memory.json") : {};
  const filesDoc = byPath.has("data/files.json") ? parseJsonEntry(byPath.get("data/files.json")!, "data/files.json") : {};

  // Validate all built-in note paths and payloads up front (rejecting traversal, dotfiles, non-.md, NUL bytes).
  if (rawNoteFiles.length > MAX_IMPORT_NOTES) {
    throw new DataTransferError("Archive contains too many notes to import at once.", 413);
  }
  const notesRoot = defaultNotesRoot();
  const seenNoteFolded = new Set<string>();
  const plannedNoteDirs: { rel: string; full: string }[] = [];
  for (const relDir of rawNoteDirs) {
    try {
      const resolved = resolveLexicalNotePath(notesRoot, relDir, { requireMarkdown: false });
      plannedNoteDirs.push({ rel: resolved.rel, full: resolved.full });
    } catch (err) {
      throw new DataTransferError(err instanceof Error ? err.message : "Invalid note folder path in archive.", 400);
    }
  }
  const plannedNotes: { rel: string; full: string; content: string }[] = [];
  for (const item of rawNoteFiles) {
    if (!item.relPath.toLowerCase().endsWith(".md")) {
      throw new DataTransferError(`Only Markdown (.md) notes can be imported ("${item.relPath}").`, 400);
    }
    if (item.data.length > MAX_NOTE_BYTES) {
      throw new DataTransferError(`Note "${item.relPath}" exceeds the 512 KB limit.`, 413);
    }
    if (item.data.includes(0)) {
      throw new DataTransferError(`Note "${item.relPath}" contains binary data and cannot be imported.`, 400);
    }
    let resolved: { rel: string; full: string };
    try {
      resolved = resolveLexicalNotePath(notesRoot, item.relPath, { requireMarkdown: true, forChange: true });
    } catch (err) {
      throw new DataTransferError(err instanceof Error ? err.message : "Invalid note path in archive.", 400);
    }
    const folded = resolved.rel.toLowerCase();
    if (seenNoteFolded.has(folded)) {
      throw new DataTransferError(`Archive contains duplicate note path "${resolved.rel}".`, 400);
    }
    seenNoteFolded.add(folded);
    plannedNotes.push({ rel: resolved.rel, full: resolved.full, content: item.data.toString("utf8") });
  }

  const state = user(userId);
  const notesCfg = currentNotesConfig(userId);
  const shouldRestoreNotes =
    notesCfg.provider === "builtin" && (plannedNotes.length > 0 || plannedNoteDirs.length > 0);
  if (shouldRestoreNotes && !sandboxAllowsFiles()) {
    throw new DataTransferError(
      "Local file sandboxing is not active on this computer, so built-in notes cannot be restored.",
      422,
    );
  }

  // Phase 1: Plan all project, chat, and artifact imports in memory before mutating state or disk.
  const projectPlan = planProjectImports(projectsDoc.projects, state.projects);
  const chatPlan = planChatImports(
    chatsDoc.chats,
    state.chats,
    projectPlan.projectIdMap,
    projectPlan.validProjectIds,
  );

  const chatProjectById = new Map<string, string | null>([
    ...state.chats.map((c): [string, string | null] => [c.id, c.projectId]),
    ...chatPlan.added.map(({ chat }): [string, string | null] => [chat.id, chat.projectId]),
  ]);

  const existingArtifactIds = new Set(state.artifacts.map((a) => a.id));
  const artifactIdMap = new Map<string, string>();
  const plannedArtifacts: PlannedArtifactImport[] = [];
  let skippedFiles = 0;
  let projectedFileBytes = totalChatFileBytes(state);

  const rawArtifacts = Array.isArray(filesDoc.artifacts) ? filesDoc.artifacts.slice(0, EXPORT_MAX_ARTIFACTS) : [];
  for (const rawItem of rawArtifacts) {
    const rec = asRecord(rawItem);
    if (!rec) continue;
    const oldId = typeof rec.id === "string" ? rec.id : "";
    if (oldId && existingArtifactIds.has(oldId)) {
      artifactIdMap.set(oldId, oldId);
      skippedFiles++;
      continue;
    }

    const rawFile = asRecord(rec.file);
    let fileBytes: Buffer | undefined;
    let fileSha256: string | undefined;
    if (rawFile && oldId) {
      const bin = byPath.get(`files/${oldId}`);
      if (bin) {
        if (bin.length > MAX_CONNECTOR_FILE_BYTES) {
          throw new DataTransferError(`File "${oldId}" exceeds the 64 MiB attachment limit.`, 413);
        }
        const computedSha = createHash("sha256").update(bin).digest("hex");
        if (typeof rawFile.sha256 === "string" && rawFile.sha256 && rawFile.sha256.toLowerCase() !== computedSha) {
          throw new DataTransferError(`File "${oldId}" failed checksum verification.`, 400);
        }
        if (projectedFileBytes + bin.length > CHAT_FILES_TOTAL_BYTES) {
          throw new DataTransferError("Importing these files would exceed the 1 GiB attachment storage limit.", 413);
        }
        projectedFileBytes += bin.length;
        fileBytes = bin;
        fileSha256 = computedSha;
      }
    }

    let audioBytes: { format: AudioFormat; data: Buffer } | undefined;
    const rawAudio = asRecord(rec.audio);
    if (rec.kind === "audio" && rawAudio && oldId) {
      const preferred: AudioFormat = rawAudio.format === "mp3" ? "mp3" : "wav";
      const fallback: AudioFormat = preferred === "mp3" ? "wav" : "mp3";
      for (const fmt of [preferred, fallback] as const) {
        const bin = byPath.get(`audio/${oldId}.${fmt}`);
        if (bin) {
          if (bin.length > MAX_IMPORT_AUDIO_BYTES) {
            throw new DataTransferError(`Audio recording "${oldId}" exceeds the 256 MiB limit.`, 413);
          }
          audioBytes = { format: fmt, data: bin };
          break;
        }
      }
    }

    const targetId =
      oldId && ARTIFACT_ID_RE.test(oldId) && !existingArtifactIds.has(oldId) ? oldId : newId("art");
    const rawChatId = typeof rec.chatId === "string" ? rec.chatId : "";
    const mappedChatId = rawChatId ? (chatPlan.chatIdMap.get(rawChatId) ?? rawChatId) : "";
    const rawProjectId = typeof rec.projectId === "string" ? rec.projectId : null;
    const mappedProject = rawProjectId ? (projectPlan.projectIdMap.get(rawProjectId) ?? rawProjectId) : null;
    const resolvedProject = chatProjectById.has(mappedChatId)
      ? (chatProjectById.get(mappedChatId) ?? null)
      : mappedProject && projectPlan.validProjectIds.has(mappedProject)
        ? mappedProject
        : null;

    const artifact = sanitizeArtifactStructure(rec, {
      targetId,
      chatId: mappedChatId || newId("chat"),
      projectId: resolvedProject,
      fileBytes,
      fileSha256,
      audioBytes,
    });
    if (!artifact) continue;

    existingArtifactIds.add(targetId);
    if (oldId) artifactIdMap.set(oldId, targetId);
    plannedArtifacts.push({ oldId, artifact, fileBytes, audioBytes });
  }

  const rawMessagesMap = asRecord(chatsDoc.messages) ?? {};
  const rawTranscriptsMap = asRecord(chatsDoc.transcripts) ?? {};
  const plannedMessages = new Map<string, ReturnType<typeof sanitizeMessagesForChat>>();
  const plannedTranscripts = new Map<string, unknown[]>();
  for (const { oldId, chat } of chatPlan.added) {
    const key = oldId || chat.id;
    plannedMessages.set(
      chat.id,
      sanitizeMessagesForChat(
        rawMessagesMap[key],
        chat.id,
        artifactIdMap,
        projectPlan.projectIdMap,
        projectPlan.validProjectIds,
      ),
    );
    plannedTranscripts.set(chat.id, sanitizeTranscript(rawTranscriptsMap[key]));
  }

  // Phase 2: Write disk artifacts & sandboxed built-in notes (rolling back written files on failure).
  const writtenFiles: string[] = [];
  let restoredNotes = 0;
  try {
    for (const item of plannedArtifacts) {
      if (item.fileBytes) {
        writtenFiles.push(writeRestoredChatFile(item.artifact.id, item.fileBytes));
      }
      if (item.audioBytes) {
        writtenFiles.push(writeAudioFile(item.artifact.id, item.audioBytes.format, item.audioBytes.data));
      }
    }

    if (shouldRestoreNotes) {
      if (!existsSync(notesRoot)) {
        try {
          privateDir(notesRoot);
        } catch {
          // Broker creates DATA_DIR/notes outside the runtime sandbox when needed.
        }
      }
      for (const dir of plannedNoteDirs) {
        await notesFileRequest(notesRoot, "mkdir", { path: dir.full });
      }
      for (const note of plannedNotes) {
        await notesFileRequest(notesRoot, "write", {
          path: note.full,
          content: note.content,
          maxBytes: MAX_NOTE_BYTES,
        });
        restoredNotes++;
      }
    }
  } catch (err) {
    for (const file of writtenFiles) {
      try {
        rmSync(file, { force: true });
      } catch {
        // Best-effort rollback of newly created files from this failed import.
      }
    }
    if (err instanceof DataTransferError) throw err;
    throw new DataTransferError(
      err instanceof Error ? err.message : "Could not restore files or notes from the archive.",
      422,
    );
  }

  // Phase 3: Commit validated projects, chats, artifacts, and memories to runtime state and flush.
  if (projectPlan.added.length > 0) {
    state.projects.push(...projectPlan.added);
    state.projects.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  if (chatPlan.added.length > 0) {
    for (const { chat } of chatPlan.added) {
      state.chats.push(chat);
      state.messages[chat.id] = plannedMessages.get(chat.id) ?? [];
      state.transcripts[chat.id] = plannedTranscripts.get(chat.id) ?? [];
    }
    state.chats.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  if (plannedArtifacts.length > 0) {
    for (const { artifact } of plannedArtifacts) {
      state.artifacts.push(artifact);
    }
    state.artifacts.sort((a, b) => b.createdAt - a.createdAt);
  }

  const memoryResult = importMemories(
    userId,
    {
      memories: Array.isArray(memoryDoc.memories) ? memoryDoc.memories : undefined,
      graph: asRecord(memoryDoc.graph)
        ? {
            entities: Array.isArray(asRecord(memoryDoc.graph)?.entities) ? (asRecord(memoryDoc.graph)?.entities as unknown[]) : undefined,
            relations: Array.isArray(asRecord(memoryDoc.graph)?.relations) ? (asRecord(memoryDoc.graph)?.relations as unknown[]) : undefined,
          }
        : undefined,
      suggestions: Array.isArray(memoryDoc.suggestions) ? memoryDoc.suggestions : undefined,
    },
    {
      projectIdMap: projectPlan.projectIdMap,
      chatIdMap: chatPlan.chatIdMap,
      validProjectIds: projectPlan.validProjectIds,
      validChatIds: chatPlan.validChatIds,
    },
  );

  const scheduleResult = importSchedules(userId, schedulesDoc.schedules, {
    projectIdMap: projectPlan.projectIdMap,
    chatIdMap: chatPlan.chatIdMap,
    validProjectIds: projectPlan.validProjectIds,
    validChatIds: chatPlan.validChatIds,
  });

  if (memoryResult.memoryIdMap.size > 0 && chatPlan.added.length > 0) {
    for (const { chat } of chatPlan.added) {
      for (const msg of state.messages[chat.id] ?? []) {
        for (const part of msg.parts ?? []) {
          if (part.type === "memory" && memoryResult.memoryIdMap.has(part.memoryId)) {
            part.memoryId = memoryResult.memoryIdMap.get(part.memoryId)!;
          }
        }
      }
    }
  }

  flush();

  if (projectPlan.added.length > 0) {
    emit(userId, { type: "projects", projects: state.projects });
  }
  for (const { chat } of chatPlan.added) {
    emit(userId, { type: "chat.upsert", chat });
  }
  for (const { artifact } of plannedArtifacts) {
    emit(userId, { type: "artifact", artifact });
  }
  if (restoredNotes > 0 || (shouldRestoreNotes && plannedNoteDirs.length > 0)) {
    emit(userId, { type: "notes.changed" });
  }

  const notesSkipped = notesCfg.provider !== "builtin" ? plannedNotes.length : 0;
  return {
    chats: chatPlan.added.length,
    projects: projectPlan.added.length,
    schedules: scheduleResult.schedules,
    memories: memoryResult.memories,
    memorySuggestions: memoryResult.memorySuggestions,
    files: plannedArtifacts.length,
    notes: restoredNotes,
    skippedChats: chatPlan.skipped,
    skippedProjects: projectPlan.skipped,
    skippedSchedules: scheduleResult.skippedSchedules,
    skippedMemories: memoryResult.skippedMemories,
    skippedFiles,
    notesSkipped,
    ...(notesSkipped > 0 && (notesCfg.provider === "obsidian" || notesCfg.provider === "notion")
      ? { notesSkippedProvider: notesCfg.provider }
      : {}),
  };
}
