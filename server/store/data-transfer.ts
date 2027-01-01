// ZIP data export & import service for chats, projects, memory, files/audio, built-in notes, and the rest of the workspace
// (tiles, docks, Today, skills, watches and preferences, see data-transfer-workspace.ts).
// Built-in notes are exported and restored ONLY when Notes is not connected to Obsidian,
// and all built-in note I/O routes strictly through the OS-sandboxed file-worker.

import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { MAX_CONNECTOR_FILE_BYTES } from "../../shared/connector-files.ts";
import {
  MAX_IMPORT_ZIP_BYTES,
  type Artifact,
  type DataImportSummary,
  type NotesProvider,
} from "../../shared/types.ts";
import { sandboxAllowsFiles } from "../files/sandbox/index.ts";
import { MAX_MEMORY_SUGGESTIONS, planMemoryImport } from "../memory/store.ts";
import { commitImportedData, MAX_TASKS } from "../schedules/store.ts";
import {
  currentNotesConfig,
  defaultNotesRoot,
  MAX_NOTE_BYTES,
  resolveLexicalNotePath,
} from "../notes/store.ts";
import { APP_VERSION } from "../version.ts";
import { audioFile, openAudioFile, writeAudioFile, type AudioFormat } from "./audio.ts";
import {
  CHAT_FILES_TOTAL_BYTES,
  chatFilePath,
  totalChatFileBytes,
  writeRestoredChatFile,
  readChatFile,
} from "./chat-files.ts";
import { emit, newId, recoverExternalOrigin, user } from "./db.ts";
import {
  asRecord,
  exportChat,
  exportMemoryPayload,
  exportMessagesMap,
  exportProject,
  exportSchedule,
  exportTranscriptsMap,
  parseSafeJson,
  planChatImports,
  planProjectImports,
  sanitizeMessagesForChat,
  sanitizeTranscript,
} from "./data-transfer-sanitize.ts";
import { checkTransferLimits, DataTransferError } from "./data-transfer-limits.ts";
import { ARTIFACT_ID_RE, exportArtifactMeta, type PlannedArtifactImport, sanitizeArtifactStructure } from "./data-transfer-artifacts.ts";
import { collectBuiltInNotesForExport, NoteRestore } from "./data-transfer-notes.ts";
import { countWorkspace, exportWorkspace, planWorkspaceImport } from "./data-transfer-workspace.ts";
import { readZipArchive, writeZipArchive, ZipArchiveError, type ZipWriteEntry } from "./zip-archive.ts";

export { DataTransferError };
export const EXPORT_ARCHIVE_FORMAT = "unswitch-export";
/** Version 1 had no workspace.json. It can still be imported, and a version of the app that only knows 1 refuses 2. */
export const EXPORT_ARCHIVE_VERSION = 2;
const READABLE_VERSIONS: readonly unknown[] = [1, EXPORT_ARCHIVE_VERSION];

const MAX_ARCHIVE_ENTRIES = 10_000;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_DATA_JSON_BYTES = 128 * 1024 * 1024;
const MAX_IMPORT_AUDIO_BYTES = 256 * 1024 * 1024;
const ALREADY_COMPRESSED_MIME_RE = /^(?:audio\/mpeg|image\/(?:jpeg|png|webp|gif|avif|heic)|video\/|application\/(?:zip|gzip|pdf|vnd\.openxmlformats-))/i;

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
    workspace: true;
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
  } & ReturnType<typeof countWorkspace>;
}

/**
 * Exports the user's chats, projects, memory, files/audio, and (when Notes is not connected
 * to Obsidian) built-in Markdown notes into a single PKZIP archive.
 * Never exports secrets, vault keys, OAuth tokens, permissions, or internal runtime metadata.
 */
export async function exportUserDataZip(userId: string): Promise<{ zip: Buffer; manifest: ExportManifest }> {
  const state = user(userId);
  const now = Date.now();
  const entries: ZipWriteEntry[] = [];

  const projects = state.projects.map(exportProject);
  const chats = state.chats.map(exportChat);
  const schedules = state.schedules.filter(task => !task.plugin).map(exportSchedule);
  const messages = exportMessagesMap(state.messages);
  const transcripts = exportTranscriptsMap(state.chats, state.transcripts, state.messages);
  const memoryPayload = exportMemoryPayload(state);
  const workspace = exportWorkspace(userId);

  checkTransferLimits({
    projects, chats, schedules, messages, transcripts, memory: memoryPayload, artifacts: state.artifacts,
    notes: 0, maxTasks: MAX_TASKS, maxSuggestions: MAX_MEMORY_SUGGESTIONS,
  });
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
        const bytes = readChatFile(artifact.id);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        artifact.file = { ...artifact.file, bytes: bytes.length, sha256 };
        binaryEntries.push({
          path: `files/${artifact.id}`,
          data: bytes,
          mtimeMs: artifact.createdAt,
          compress: !ALREADY_COMPRESSED_MIME_RE.test(artifact.file.mime),
        });
      } else {
        throw new DataTransferError("A saved file is missing. Check your files before exporting.", 422);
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
        const bytes = openAudioFile(artifact.id, resolvedFormat).read();
        artifact.audio = { ...artifact.audio, format: resolvedFormat, bytes: bytes.length };
        binaryEntries.push({
          path: `audio/${artifact.id}.${resolvedFormat}`,
          data: bytes,
          mtimeMs: artifact.createdAt,
          compress: resolvedFormat === "wav",
        });
      } else {
        throw new DataTransferError("A recording is missing. Check your files before exporting.", 422);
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
      workspace: true,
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
      ...countWorkspace(workspace),
    },
  };

  entries.push({ path: "manifest.json", data: JSON.stringify(manifest, null, 2), mtimeMs: now });
  entries.push({ path: "data/projects.json", data: JSON.stringify({ projects }), mtimeMs: now });
  entries.push({ path: "data/chats.json", data: JSON.stringify({ chats, messages, transcripts }), mtimeMs: now });
  entries.push({ path: "data/schedules.json", data: JSON.stringify({ schedules }), mtimeMs: now });
  entries.push({ path: "data/memory.json", data: JSON.stringify(memoryPayload), mtimeMs: now });
  entries.push({ path: "data/files.json", data: JSON.stringify({ artifacts: exportedArtifacts }), mtimeMs: now });

  entries.push({ path: "data/workspace.json", data: JSON.stringify(workspace), mtimeMs: now });

  for (const bin of binaryEntries) entries.push(bin);

  if (includeNotes) {
    for (const folder of builtInNotes.emptyFolders) {
      entries.push({ path: `notes/${folder.relPath}/`, mtimeMs: folder.updatedAt });
    }
    for (const note of builtInNotes.notes) {
      entries.push({ path: `notes/${note.relPath}`, data: note.content, mtimeMs: note.updatedAt });
    }
  }

  let total = 0;
  for (const entry of entries) {
    const bytes = typeof entry.data === "string" ? Buffer.byteLength(entry.data) : entry.data?.byteLength ?? 0;
    total += bytes;
    if (bytes > entryByteLimitForPath(entry.path) || total > MAX_TOTAL_UNCOMPRESSED_BYTES || entries.length > MAX_ARCHIVE_ENTRIES) {
      throw new DataTransferError("This backup would exceed the restore limits. Reduce its size and try again.", 413);
    }
  }
  const zip = writeZipArchive(entries);
  if (zip.length > MAX_IMPORT_ZIP_BYTES) {
    throw new DataTransferError("This backup would exceed the 512 MiB restore limit. Reduce its size and try again.", 413);
  }
  return { zip, manifest };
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

const size = (value: unknown) => Array.isArray(value) ? value.length : 0;

/**
 * Validates and imports chats, projects, memory, files/audio, workspace, and built-in notes from a
 * previously exported Unswitch ZIP archive.
 *
 * Security & atomicity guarantees:
 * - Restores schedules paused, with review required and no URL grants.
 * - Restores goals and watches paused, and skills wait for a review. Nothing starts by itself.
 * - Keeps credentials, permissions, external notes, existing files and settings the person already chose untouched.
 * - Stages a create-only file journal, then commits all state together before notifying clients.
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
      entry.path === "data/files.json" ||
      entry.path === "data/workspace.json"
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
  if (!READABLE_VERSIONS.includes(manifest.version)) {
    throw new DataTransferError(`Unsupported export archive version (${String(manifest.version)}). Update Unswitch and try again.`, 422);
  }

  const projectsDoc = byPath.has("data/projects.json") ? parseJsonEntry(byPath.get("data/projects.json")!, "data/projects.json") : {};
  const chatsDoc = byPath.has("data/chats.json") ? parseJsonEntry(byPath.get("data/chats.json")!, "data/chats.json") : {};
  const schedulesDoc = byPath.has("data/schedules.json") ? parseJsonEntry(byPath.get("data/schedules.json")!, "data/schedules.json") : {};
  const memoryDoc = byPath.has("data/memory.json") ? parseJsonEntry(byPath.get("data/memory.json")!, "data/memory.json") : {};
  const workspaceDoc = byPath.has("data/workspace.json") ? parseJsonEntry(byPath.get("data/workspace.json")!, "data/workspace.json") : {};
  const filesDoc = byPath.has("data/files.json") ? parseJsonEntry(byPath.get("data/files.json")!, "data/files.json") : {};

  // Validate all built-in note paths and payloads up front (rejecting traversal, dotfiles, non-.md, NUL bytes).
  const rawSchedules = checkTransferLimits({
    projects: projectsDoc.projects, chats: chatsDoc.chats, messages: chatsDoc.messages, transcripts: chatsDoc.transcripts,
    artifacts: filesDoc.artifacts, memory: memoryDoc, schedules: schedulesDoc.schedules, notes: rawNoteFiles.length,
    counts: manifest.counts, maxTasks: MAX_TASKS, maxSuggestions: MAX_MEMORY_SUGGESTIONS,
    workspace: {
      tiles: size(workspaceDoc.tiles), docks: size(workspaceDoc.docks), goals: size(asRecord(workspaceDoc.today)?.goals),
      skills: size(workspaceDoc.skills ?? workspaceDoc.workflows), watches: size(workspaceDoc.watches),
    },
  });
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
  const collectionIds = () => JSON.stringify([
    state.projects.map(p => p.id), state.chats.map(c => [c.id, c.projectId]), state.artifacts.map(a => a.id),
  ]);
  const beforeIds = collectionIds();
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

  const rawArtifacts = Array.isArray(filesDoc.artifacts) ? filesDoc.artifacts : [];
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
    if (!artifact || (rawFile && !fileBytes) || (rawAudio && !audioBytes)) {
      throw new DataTransferError("An artifact or its original file is missing or invalid.");
    }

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
    recoverExternalOrigin(chat, plannedMessages.get(chat.id));
    plannedTranscripts.set(chat.id, sanitizeTranscript(rawTranscriptsMap[key], plannedMessages.get(chat.id)));
  }

  // No observer sees staged state. Only writes guarded by the rollback journal may precede the commit.
  const writtenFiles: string[] = [];
  const journal = new NoteRestore(notesRoot);
  const refs = {
    projectIdMap: projectPlan.projectIdMap,
    chatIdMap: chatPlan.chatIdMap,
    validProjectIds: projectPlan.validProjectIds,
    validChatIds: chatPlan.validChatIds,
  };
  let restoredNotes = 0;
  let memoryResult: ReturnType<typeof planMemoryImport>;
  let scheduleResult: ReturnType<typeof commitImportedData>;
  let workspace: ReturnType<typeof planWorkspaceImport>;
  try {
    if (shouldRestoreNotes) {
      restoredNotes = await journal.apply(plannedNoteDirs, plannedNotes);
      if (state !== user(userId) || currentNotesConfig(userId).provider !== "builtin" || collectionIds() !== beforeIds) {
        throw new DataTransferError("Your workspace changed during import. Try again.", 409);
      }
    }
    // No awaits after the final check until state is durable. Preserve concurrent edits to live chats.
    memoryResult = planMemoryImport(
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
      refs,
    );
    if (memoryResult.memoryIdMap.size > 0 && chatPlan.added.length > 0) {
      for (const { chat } of chatPlan.added) {
        for (const msg of plannedMessages.get(chat.id) ?? []) {
          for (const part of msg.parts ?? []) {
            if (part.type === "memory" && memoryResult.memoryIdMap.has(part.memoryId)) {
              part.memoryId = memoryResult.memoryIdMap.get(part.memoryId)!;
            }
          }
        }
      }
    }

    const chats = new Map([...state.chats, ...chatPlan.added.map(({ chat }) => chat)].map(chat => [chat.id, chat]));
    const files = new Map([...state.artifacts, ...plannedArtifacts.map(({ artifact }) => artifact)].map(file => [file.id, file]));
    const moved = (id: unknown, map: ReadonlyMap<string, string>) => typeof id === "string" ? map.get(id) ?? id : "";
    workspace = planWorkspaceImport(userId, workspaceDoc, {
      project: id => { const to = moved(id, projectPlan.projectIdMap); return projectPlan.validProjectIds.has(to) ? to : undefined; },
      chat: id => chats.get(moved(id, chatPlan.chatIdMap)),
      file: id => files.get(moved(id, artifactIdMap)),
    });

    // Today removes its own chats once their run is gone. One that came without its run stays, as an ordinary chat.
    const runs = new Set((workspace.changes.today ?? state.today)?.runs.map(run => run.chatId));
    for (const { chat } of chatPlan.added) if (chat.todayRunId && !runs.has(chat.id)) delete chat.todayRunId;

    // A directory fsync may fail after the atomic rename has already published the file.
    // Journal each absent target before its write so this path is also rolled back.
    for (const item of plannedArtifacts) {
      if (item.fileBytes) {
        const path = chatFilePath(item.artifact.id);
        if (existsSync(path)) throw new DataTransferError("A saved file already exists.", 409);
        writtenFiles.push(path);
        writeRestoredChatFile(item.artifact.id, item.fileBytes);
      }
      if (item.audioBytes) {
        const path = audioFile(item.artifact.id, item.audioBytes.format);
        if (existsSync(path)) throw new DataTransferError("A recording already exists.", 409);
        writtenFiles.push(path);
        writeAudioFile(item.artifact.id, item.audioBytes.format, item.audioBytes.data);
      }
    }
    for (const dock of workspace.docks) {
      writtenFiles.push(dock.path);
      dock.write();
    }
    scheduleResult = commitImportedData(userId, {
      ...memoryResult.changes,
      ...workspace.changes,
      projects: [...state.projects, ...projectPlan.added].sort((a, b) => b.updatedAt - a.updatedAt),
      chats: [...state.chats, ...chatPlan.added.map(item => item.chat)].sort((a, b) => b.updatedAt - a.updatedAt),
      messages: { ...state.messages, ...Object.fromEntries(plannedMessages) },
      transcripts: { ...state.transcripts, ...Object.fromEntries(plannedTranscripts) },
      artifacts: [...state.artifacts, ...plannedArtifacts.map(item => item.artifact)].sort((a, b) => b.createdAt - a.createdAt),
    }, rawSchedules, refs);
  } catch (err) {
    let complete = true;
    for (const file of writtenFiles) {
      try { rmSync(file, { force: true }); }
      catch { complete = false; }
    }
    if (!(await journal.rollback()) || !complete) {
      throw new DataTransferError("Import failed and some new files could not be removed. Review local files before retrying.", 422);
    }
    if (err instanceof DataTransferError) throw err;
    throw new DataTransferError("Could not safely restore all files and settings from this backup.", 422);
  }
  memoryResult.notify();
  workspace.notify();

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
    ...workspace.counts,
    skippedChats: chatPlan.skipped,
    skippedProjects: projectPlan.skipped,
    skippedSchedules: scheduleResult.skippedSchedules,
    skippedMemories: memoryResult.skippedMemories,
    skippedFiles,
    notesSkipped,
    ...(notesSkipped > 0 && notesCfg.provider === "obsidian"
      ? { notesSkippedProvider: notesCfg.provider }
      : {}),
  };
}
