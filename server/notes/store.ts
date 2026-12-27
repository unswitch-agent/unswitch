import { translator } from "../../shared/messages.ts";
// Unified hierarchical Markdown notes & to-do store, plus the Obsidian preference & memory sync.
// Both built-in Notes (<DATA_DIR>/notes) and Obsidian vaults route exclusively through the
// OS-sandboxed file-worker (`notesFileRequest` / `fileRequest`) and share the single host-write
// policy in `server/files/rules.mjs`.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, extname, join, posix, relative, resolve, sep } from "node:path";
import { brandCopy } from "../../shared/brand.ts";
import type { NoteDocument, NotesConfig, NotesProvider, NotesWorkspace, NoteTreeNode } from "../../shared/types.ts";
import { getBrokerClient } from "../broker/client.ts";
import { addVerifiedFolder, enrollSharedFolder, withFolderLock, effectiveFolderGrant, icloudPolicyError, restoreVerifiedFolder, resolveShared, unshareable, usableGrants, type EffectiveFolderGrant } from "../files/grants.ts";
import { bestGrant, inGitFolder, inside, isSecretFile, realTarget, unsafeNotesRoot } from "../files/paths.ts";
import { hasUnsafePathChars, isAutoRunOrScript } from "../files/rules.mjs";
import { fileRequest, notesFileRequest, resetFileHelper, sandboxAllowsFiles } from "../files/sandbox/index.ts";
import { addMemory, updateMemory } from "../memory/store.ts";
import { DATA_DIR, emit, user } from "../store/db.ts";
import { commitPermission } from "../store/permission-commit.ts";
import { privateDir } from "../store/private.ts";

export const MAX_NOTE_BYTES = 512 * 1024;
const MAX_TREE_DEPTH = 12;
const MAX_TREE_ENTRIES = 1000;
const INVALID_SEGMENT_RE = /[\u0000-\u001f<>:"\\|?*]/;

export function defaultNotesRoot(): string {
  return realTarget(join(DATA_DIR, "notes"));
}

export function currentNotesConfig(userId: string): NotesConfig {
  const saved = user(userId).settings.notes;
  if (saved && (saved.provider === "builtin" || saved.provider === "obsidian")) {
    return saved;
  }
  return { provider: "builtin", path: defaultNotesRoot() };
}

/** Returns the active shared-folder grant covering the configured Obsidian vault, or null if unshared/disabled. */
export function resolveObsidianGrant(userId: string, need: "read" | "write" = "read", opts?: { scheduled?: boolean }): EffectiveFolderGrant | null {
  const cfg = currentNotesConfig(userId);
  if (cfg.provider !== "obsidian" || !cfg.path || hasUnsafePathChars(cfg.path)) return null;
  // The runtime does not directly access host folders outside DATA_DIR; the path is verified
  // via `folders.verify` in the broker and all I/O runs inside the confined file-worker.
  if (!cfg.path.startsWith("/") && !/^[a-zA-Z]:[\\/]/.test(cfg.path)) return null;
  const resolved = resolve(cfg.path);
  if (unsafeNotesRoot(resolved)) return null;
  const state = user(userId);
  const raw = bestGrant(state.folders, resolved);
  if (!raw || raw.requiresReauthorization) return null;
  const grant = effectiveFolderGrant(raw, opts?.scheduled === true);
  if (!grant) return null;
  if (icloudPolicyError(state, realTarget(resolved), need)) return null;
  return grant;
}

/** Active filesystem root for the Notes editor & `notes_*` tools. */
export function notesRootFor(userId: string): string {
  const cfg = currentNotesConfig(userId);
  if (cfg.provider === "obsidian" && cfg.path) {
    const grant = resolveObsidianGrant(userId);
    if (grant) {
      const resolved = resolve(cfg.path);
      if (!unshareable(resolved)) return resolved;
    }
  }
  // Built-in mode is always pinned strictly to <DATA_DIR>/notes (never trusting an arbitrary cfg.path).
  const dir = defaultNotesRoot();
  if (!existsSync(dir)) {
    try { privateDir(dir); } catch { /* Broker creates DATA_DIR/notes outside the runtime sandbox. */ }
  }
  return dir;
}

/**
 * Validates and normalizes a POSIX-style relative path inside the notes root.
 * Rejects traversal (`..`), hidden dotfiles/dotfolders (`.git`, `.obsidian`, `.env`),
 * absolute paths, Windows drive letters, control characters, and non-Markdown extensions.
 */
export function normalizeRelativePath(raw: string, opts: { requireMarkdown?: boolean; allowEmpty?: boolean; forChange?: boolean } = {}): string {
  const normalized = String(raw ?? "").trim().replace(/\\/g, "/");
  if (!normalized) {
    if (opts.allowEmpty) return "";
    throw new Error("Provide a note or folder path.");
  }
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized) || normalized.includes("\0")) {
    throw new Error("Use a relative path inside your notes folder.");
  }
  const cleaned = normalized.replace(/\/+$/g, "");
  if (!cleaned) {
    if (opts.allowEmpty) return "";
    throw new Error("Provide a note or folder path.");
  }

  const segments = cleaned.split("/").filter(Boolean);
  if (!segments.length || segments.length > MAX_TREE_DEPTH) {
    throw new Error("That note path is too deep or empty.");
  }

  const out: string[] = [];
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed || trimmed === "." || trimmed === "..") {
      throw new Error("Path traversal is not allowed in notes.");
    }
    if (trimmed.startsWith(".")) {
      throw new Error("Hidden files and folders starting with '.' are not allowed in notes.");
    }
    if (hasUnsafePathChars(trimmed) || INVALID_SEGMENT_RE.test(trimmed)) {
      throw new Error(`Invalid character in "${trimmed}".`);
    }
    if (trimmed.length > 120) {
      throw new Error("Note or folder name is too long.");
    }
    out.push(trimmed);
  }

  if (opts.requireMarkdown) {
    const last = out[out.length - 1] ?? "";
    const ext = extname(last).toLowerCase();
    if (ext && ext !== ".md" && /^\.[a-z][a-z0-9]{0,7}$/.test(ext)) {
      throw new Error("Notes must be Markdown (.md) files.");
    }
    if (!last.toLowerCase().endsWith(".md")) {
      if (opts.forChange && isAutoRunOrScript(out.join("/"))) throw new Error("This kind of file can only be changed inside the code sandbox.");
      out[out.length - 1] = `${last}.md`;
    }
  }

  return out.join("/");
}

/** Pure lexical path confinement inside an already-canonicalized root (before delegating to the confined file-worker). */
export function resolveLexicalNotePath(
  root: string,
  relPath: string,
  opts: { requireMarkdown?: boolean; forChange?: boolean } = {},
): { rel: string; full: string; realRoot: string } {
  const realRoot = resolve(root);
  const rel = normalizeRelativePath(relPath, opts);
  const full = resolve(realRoot, ...rel.split("/"));
  if (!inside(realRoot, full)) {
    throw new Error("That path lies outside your notes folder.");
  }
  if (inGitFolder(full)) {
    throw new Error("Git metadata folders cannot be accessed through notes.");
  }
  if (isSecretFile(full)) {
    throw new Error("Secret and key files cannot be accessed through notes.");
  }
  return { rel, full, realRoot };
}

export interface NotesWorkerContext {
  cfg: NotesConfig;
  root: string;
  obsidian: boolean;
  grant: EffectiveFolderGrant | null;
  request: <T>(op: string, args: object) => Promise<T>;
}

/** A vault can be covered by a larger shared folder. Limit every Notes operation to the vault. */
function assertVaultRequest(root: string, op: string, args: object) {
  const allowed = (target: unknown) => typeof target === "string" && target === resolve(target)
    && inside(root, target) && (op === "list" || !inside(target, root));
  if (op === "rename" && "from" in args && "to" in args && allowed(args.from) && allowed(args.to)) return;
  if (["list", "read", "inspect", "inspectEntry", "write", "mkdir", "remove"].includes(op) && "path" in args && allowed(args.path)) return;
  throw new Error("That path lies outside your notes folder.");
}

/** Lists of the whole folder that are on their way. */
const listings = new Map<string, Promise<NotesWorkspace>>();

/**
 * The notes for a page that shows them. Windows that ask at the same moment share one walk through the folders.
 * A change made here ends that, so nobody who asks after it gets a list from before it.
 */
export function sharedNotesWorkspace(userId: string): Promise<NotesWorkspace> {
  const running = listings.get(userId);
  if (running) return running;
  const listing = getNotesWorkspaceAsync(userId).finally(() => { if (listings.get(userId) === listing) listings.delete(userId); });
  listings.set(userId, listing);
  return listing;
}

/** Resolves the active confined file-worker handle for either built-in Notes or Obsidian vaults. */
export function resolveNotesWorker(userId: string, mode: "read" | "write", opts?: { scheduled?: boolean }): NotesWorkerContext {
  const worker = openNotesWorker(userId, mode, opts);
  if (mode === "read") return worker;
  return { ...worker, request: <T>(op: string, args: object) => worker.request<T>(op, args).finally(() => { listings.delete(userId); }) };
}

function openNotesWorker(userId: string, mode: "read" | "write", opts?: { scheduled?: boolean }): NotesWorkerContext {
  const cfg = currentNotesConfig(userId);
  if (!sandboxAllowsFiles()) {
    throw new Error("Local file sandboxing is not active on this computer, so local notes are disabled.");
  }
  if (cfg.provider === "obsidian") {
    const state = user(userId);
    const resolvedPath = cfg.path ? resolve(cfg.path) : "";
    if (resolvedPath) {
      const icloudErr = icloudPolicyError(state, realTarget(resolvedPath), mode);
      if (icloudErr) throw new Error(icloudErr);
    }
    const raw = resolvedPath ? bestGrant(state.folders, resolvedPath) : null;
    const grant = resolveObsidianGrant(userId, mode, opts);
    if (!grant) {
      if (opts?.scheduled && raw && !raw.requiresReauthorization && raw.scheduledPolicy === "off") {
        throw new Error(`${raw.name} is turned off for scheduled tasks.`);
      }
      throw new Error("Your Obsidian vault folder is no longer shared. Share it again under Local folders to let the assistant access it.");
    }
    if (mode === "write" && grant.mode !== "write") {
      throw new Error(
        opts?.scheduled && raw?.mode === "write"
          ? `${grant.name} is set to read-only for scheduled tasks, so notes cannot be changed there.`
          : "Your Obsidian vault folder is set to read only, so notes cannot be changed there.",
      );
    }
    const vaultPath = cfg.path;
    const grantPath = grant.path;
    const workerOpts = { userId, scheduled: opts?.scheduled === true };
    // Check live policy between tree entries and after waiting for a helper to
    // start. The selected path was already validated when opening this context.
    const currentGrant = () => {
      const live = user(userId);
      const notes = live.settings.notes;
      const owner = bestGrant(live.folders, resolvedPath);
      const current = owner && !owner.requiresReauthorization ? effectiveFolderGrant(owner, workerOpts.scheduled) : null;
      if (notes?.provider !== "obsidian" || notes.path !== vaultPath || !current || current.id !== grant.id ||
          current.path !== grantPath || (mode === "write" && current.mode !== "write") || icloudPolicyError(live, resolvedPath, mode)) {
        throw new Error("Your Obsidian vault or its permissions changed. Open the vault again.");
      }
      return current;
    };
    return {
      cfg,
      root: resolvedPath,
      obsidian: true,
      grant,
      request: async <T>(op: string, args: object) => {
        const current = currentGrant();
        // The broker verifies every requested folder. An unrelated lost host grant
        // must not take the vault offline. Writes need all nested roots, including
        // writable ones, so the worker cannot move or delete a shared folder.
        const grants = mode === "read"
          ? [{ ...current, mode: "read" as const }]
          : [current, ...usableGrants(user(userId), "read", workerOpts).filter(g => g.id !== current.id && inside(resolvedPath, g.path))];
        return fileRequest<T>(grants, op, args, undefined, () => {
          currentGrant();
          assertVaultRequest(resolvedPath, op, args);
        }, workerOpts);
      },
    };
  }
  const root = notesRootFor(userId);
  return {
    cfg,
    root,
    obsidian: false,
    grant: null,
    request: <T>(op: string, args: object) => notesFileRequest<T>(root, op, args),
  };
}

/** Recursively lists folders and `.md` notes inside `rootDir` through the OS-sandboxed file-worker. */
export async function listTreeSandboxed(
  request: <T>(op: string, args: object) => Promise<T>,
  rootDir: string,
  maxDepth = MAX_TREE_DEPTH,
  maxEntries = MAX_TREE_ENTRIES,
  requireComplete = false,
): Promise<NoteTreeNode[]> {
  let count = 0;
  const walk = async (dir: string, depth: number): Promise<NoteTreeNode[]> => {
    if (depth > maxDepth || count >= maxEntries) {
      if (requireComplete) throw new Error("The Notes tree is too large to export.");
      return [];
    }
    let listed: { path: string; truncated?: boolean; entries: { name: string; kind: string; size: number; modified: number }[] };
    try {
      listed = await request("list", { path: dir });
    } catch (error) {
      if (depth === 0 || requireComplete) throw error;
      return [];
    }
    if (requireComplete && listed.truncated) throw new Error("Too many notes in one folder to export.");
    const folderNodes: NoteTreeNode[] = [];
    const noteNodes: NoteTreeNode[] = [];
    for (const entry of listed.entries) {
      if (count >= maxEntries) {
        if (requireComplete) throw new Error("The Notes tree is too large to export.");
        break;
      }
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      const rel = relative(rootDir, full).split(sep).join(posix.sep);
      if (entry.kind === "folder") {
        count++;
        folderNodes.push({
          path: rel,
          name: entry.name,
          kind: "folder",
          updatedAt: Math.round(entry.modified),
          children: await walk(full, depth + 1),
        });
      } else if (entry.kind === "file" && extname(entry.name).toLowerCase() === ".md") {
        count++;
        noteNodes.push({
          path: rel,
          name: entry.name.replace(/\.md$/i, ""),
          kind: "note",
          updatedAt: Math.round(entry.modified),
          size: entry.size,
        });
      }
    }
    folderNodes.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    noteNodes.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    return [...folderNodes, ...noteNodes];
  };
  return walk(rootDir, 0);
}

/**
 * What the notes folder looks like now, as one short value. It changes when any program adds, removes, renames or saves a note,
 * so a window with notes on it can tell that it has to read them again.
 */
export function notesFingerprint({ provider, rootPath, vaultIssue, tree }: NotesWorkspace): string {
  const hash = createHash("sha256").update(JSON.stringify([provider, rootPath, vaultIssue]));
  const walk = (nodes: readonly NoteTreeNode[]) => {
    for (const { path, kind, updatedAt, size, children } of nodes) {
      // A folder's own date also moves for files that aren't notes.
      hash.update(JSON.stringify(kind === "folder" ? [path] : [path, updatedAt, size]));
      walk(children ?? []);
    }
  };
  walk(tree);
  return hash.digest("base64url");
}

/** Ensures the default built-in notes directory exists and seeds starter notes once through `file-worker`. */
export async function ensureBuiltInStarterNotesAsync(root: string, locale = "en"): Promise<void> {
  if (!existsSync(root)) {
    try { privateDir(root); } catch { /* Broker creates DATA_DIR/notes outside the runtime sandbox. */ }
  }
  if (!sandboxAllowsFiles()) return;
  try {
    const listed = await notesFileRequest<{ entries: { name: string }[] }>(root, "list", { path: root });
    if (listed.entries.length > 0) return;
  } catch {
    return;
  }

  const t = translator(locale);
  const todoFile = t("notes.todoFile");
  const welcomeFile = t("notes.welcomeFile");
  // Translated starter titles must remain single Markdown filenames inside this folder.
  if (![todoFile, welcomeFile].every(name => /^[^./\\\p{Cc}][^/\\\p{Cc}]*\.md$/u.test(name))) return;
  const todoBody = t("notes.todo");
  const welcomeBody = t("notes.welcome");

  try {
    await notesFileRequest(root, "write", { path: join(root, todoFile), content: todoBody, maxBytes: MAX_NOTE_BYTES, createOnly: true });
    await notesFileRequest(root, "write", { path: join(root, welcomeFile), content: welcomeBody, maxBytes: MAX_NOTE_BYTES, createOnly: true });
  } catch {
    // Non-fatal if read-only or racing with another initialization.
  }
}

export async function getNotesWorkspaceAsync(userId: string): Promise<NotesWorkspace> {
  const cfg = currentNotesConfig(userId);
  if (cfg.provider === "obsidian") {
    const workspace: NotesWorkspace = { provider: cfg.provider, rootPath: cfg.path ?? "", tree: [] };
    const grant = cfg.path && bestGrant(user(userId).folders, resolve(cfg.path));
    if (!grant || grant.requiresReauthorization) return { ...workspace, vaultIssue: "permission" };
    try {
      const ctx = resolveNotesWorker(userId, "read");
      try {
        return { ...workspace, tree: await listTreeSandboxed(ctx.request, ctx.root) };
      } catch (error) {
        // The broker stops cached helpers when a host permission changes. The
        // exit can race the first list. Retry this read once with fresh checks
        // so we see the real approval status. Never retry file mutations.
        if (!(error instanceof Error) || !/^The file helper (stopped\.|is not running\.)/.test(error.message)) throw error;
        return { ...workspace, tree: await listTreeSandboxed(ctx.request, ctx.root) };
      }
    } catch (error) {
      // A saved runtime grant can outlive the host's approval. Keep raw worker
      // diagnostics (including paths and stderr) out of the workspace response.
      const reason = error instanceof Error ? error.message.replace(/^The file helper could not start: /, "") : "";
      if (!sandboxAllowsFiles() || reason === "File sandbox verification failed.") {
        return { ...workspace, vaultIssue: "sandbox" };
      }
      if (/^(Remove this folder and add it again in Settings to authorize access: |The shared folder (was replaced|moved)\.|The shared folder needs confirmation|The shared folder's disk could not be verified)/.test(reason)) {
        return { ...workspace, vaultIssue: "permission" };
      }
      if (/^(macOS is waiting for permission|Could not verify folder .* in time\.|The file helper did not start in time\.|That took too long and was stopped\.)/.test(reason)) {
        return { ...workspace, vaultIssue: "timeout" };
      }
      return { ...workspace, vaultIssue: "unavailable" };
    }
  }
  const rootPath = notesRootFor(userId);
  if (!sandboxAllowsFiles()) return { provider: cfg.provider, rootPath, tree: [] };
  await ensureBuiltInStarterNotesAsync(rootPath, user(userId).settings.locale);
  return {
    provider: cfg.provider,
    rootPath,
    tree: await listTreeSandboxed((op, args) => notesFileRequest(rootPath, op, args), rootPath),
  };
}

export async function readNoteAsync(userId: string, relPath: string): Promise<NoteDocument> {
  const ctx = resolveNotesWorker(userId, "read");
  const { rel, full } = resolveLexicalNotePath(ctx.root, relPath, { requireMarkdown: true });
  const out = await ctx.request<{ path: string; text: string; size: number; modified?: number }>("read", {
    path: full,
    maxBytes: MAX_NOTE_BYTES,
    failIfTooLarge: true,
  });
  return { path: rel, name: basename(rel).replace(/\.md$/i, ""), content: out.text, updatedAt: out.modified ?? Date.now(), version: noteVersion(out.text) };
}

export async function writeNoteAsync(userId: string, relPath: string, content: string, expected?: string): Promise<NoteDocument> {
  const ctx = resolveNotesWorker(userId, "write");
  if (Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) {
    throw new Error("Note content exceeds the 512 KB limit.");
  }
  const { rel, full } = resolveLexicalNotePath(ctx.root, relPath, { requireMarkdown: true, forChange: true });
  if (ctx.obsidian) resolveShared(user(userId), full, "write");
  const out = await ctx.request<{ modified?: number }>("write", {
    path: full,
    content,
    maxBytes: MAX_NOTE_BYTES,
    ...(expected !== undefined ? { expected } : {}),
  });
  return { path: rel, name: basename(rel).replace(/\.md$/i, ""), content, updatedAt: out.modified ?? Date.now(), version: noteVersion(content) };
}

/** Makes a note, and never replaces one that is already there. */
export async function createNoteAsync(userId: string, relPath: string, content: string): Promise<NoteDocument> {
  const ctx = resolveNotesWorker(userId, "write");
  const { full } = resolveLexicalNotePath(ctx.root, relPath, { requireMarkdown: true, forChange: true });
  const inspect = () => ctx.request<{ exists?: boolean }>("inspect", { path: full });
  const taken = async () => {
    const message = "That note already exists.";
    // One that can't be read, such as a very long one, keeps its name too.
    return readNoteAsync(userId, relPath).then(current => new NoteChangedError(current, message), () => new Error(message));
  };
  const seen = await inspect();
  if (seen.exists) throw await taken();
  try {
    return await writeNoteAsync(userId, relPath, content, JSON.stringify(seen));
  } catch (err) {
    // Another window may have made it in between.
    if ((await inspect()).exists) throw await taken();
    throw err;
  }
}

const noteVersion = (content: string) => createHash("sha256").update(content).digest("hex");

/** The note is not the one an edit started from. `current` is what it says now, or null when it is gone. */
export class NoteChangedError extends Error {
  constructor(readonly current: NoteDocument | null, message = current ? "This note was changed somewhere else." : "This note was moved or deleted somewhere else.") {
    super(message);
  }
}

/** Saves what someone typed, unless the note changed after they opened it. `base` is the version they started from. */
export async function saveNoteAsync(userId: string, relPath: string, content: string, base: string, readNote = readNoteAsync): Promise<NoteDocument> {
  const ctx = resolveNotesWorker(userId, "write");
  const { full } = resolveLexicalNotePath(ctx.root, relPath, { requireMarkdown: true });
  const inspect = () => ctx.request<{ exists?: boolean }>("inspect", { path: full });
  // Taken before the text is compared, so the write also refuses a change that lands in between.
  const seen = await inspect();
  const compare = async () => {
    const current = await readNote(userId, relPath).catch(async (err: unknown) => {
      throw (await inspect()).exists ? err : new NoteChangedError(null);
    });
    if (current.version !== base && current.content !== content) throw new NoteChangedError(current);
    return current;
  };
  if (!seen.exists) throw new NoteChangedError(null);
  const current = await compare();
  if (current.content === content) return current;
  try {
    return await writeNoteAsync(userId, relPath, content, JSON.stringify(seen));
  } catch (err) {
    await compare();
    throw err;
  }
}

export async function createNoteFolderAsync(userId: string, relPath: string): Promise<string> {
  const ctx = resolveNotesWorker(userId, "write");
  const { rel, full } = resolveLexicalNotePath(ctx.root, relPath, { requireMarkdown: false });
  if (ctx.obsidian) resolveShared(user(userId), full, "write");
  await ctx.request("mkdir", { path: full });
  return rel;
}

export async function renameNoteEntryAsync(userId: string, fromRel: string, toRel: string, expected?: string): Promise<string> {
  const ctx = resolveNotesWorker(userId, "write");
  const src = resolveLexicalNotePath(ctx.root, fromRel, { requireMarkdown: false });
  const info = await ctx.request<{ kind: "file" | "directory" | "missing"; empty?: boolean }>("inspectEntry", { path: src.full });
  if (info.kind === "missing") throw new Error(`"${src.rel}" was not found.`);
  const isFile = info.kind === "file";
  if (isFile && extname(src.full).toLowerCase() !== ".md") {
    throw new Error("Only Markdown (.md) notes and folders can be renamed or moved here.");
  }
  const dst = resolveLexicalNotePath(ctx.root, toRel, { requireMarkdown: isFile, forChange: true });
  if (ctx.obsidian) {
    resolveShared(user(userId), src.full, "write");
    resolveShared(user(userId), dst.full, "write");
  }
  await ctx.request("rename", {
    from: src.full,
    to: dst.full,
    requireMarkdown: true,
    ...(expected !== undefined ? { expected } : {}),
  });
  return dst.rel;
}

export async function deleteNoteEntryAsync(userId: string, relPath: string, expected?: string): Promise<void> {
  const ctx = resolveNotesWorker(userId, "write");
  const { full } = resolveLexicalNotePath(ctx.root, relPath, { requireMarkdown: false });
  if (ctx.obsidian) resolveShared(user(userId), full, "write");
  await ctx.request("remove", {
    path: full,
    requireMarkdown: true,
    ...(expected !== undefined ? { expected } : {}),
  });
}

function buildNotesMemoryText(provider: NotesProvider): string {
  const appName = brandCopy().name;
  if (provider === "obsidian") {
    return "Manage my notes and to-do items in my configured Obsidian vault (Markdown .md files; read and update them using the notes_* tools).";
  }
  return `Manage my notes and to-do items using ${appName}'s built-in Notes workspace (hierarchical Markdown .md files; use the notes_* tools and keep to-do items in To-Do.md unless I name another note).`;
}

function saveNotesConfigAndMemory(userId: string, provider: NotesProvider, resolvedPath?: string, more: Pick<NotesConfig, "fromNotion"> = {}): NotesConfig {
  const state = user(userId);
  const memoryText = buildNotesMemoryText(provider);
  const prevMemoryId = state.settings.notes?.memoryId;
  const existingMem = prevMemoryId ? state.memories.find((m) => m.id === prevMemoryId) : undefined;
  let memoryId: string;

  if (existingMem) {
    updateMemory(userId, existingMem.id, {
      author: { by: "person" },
      text: memoryText,
      kind: "preference",
      outdated: false,
      always: true,
    });
    memoryId = existingMem.id;
  } else {
    const created = addMemory(userId, {
      author: { by: "person" },
      text: memoryText,
      scope: "personal",
      kind: "preference",
      origin: "stated",
      via: "manual",
      sourceLabel: "Notes & To-Do setup",
      always: true,
    });
    memoryId = created.id;
  }

  const config: NotesConfig = {
    provider,
    ...(resolvedPath ? { path: resolvedPath } : {}),
    memoryId,
    ...more,
  };
  commitPermission(state.settings, { notes: config });
  listings.delete(userId);
  emit(userId, { type: "settings", settings: state.settings });
  emit(userId, { type: "notes.changed" });
  return config;
}

/**
 * Persists the user's chosen Notes & To-Do manager (Built-in Notes or Obsidian),
 * shares an Obsidian vault folder automatically when selected, seeds starter `.md` files
 * for Built-in Notes via the confined file-worker, and updates the always-in-mind memory.
 */
export async function configureNotesPreferenceAsync(
  userId: string,
  input: { provider: NotesProvider; path?: string },
): Promise<{ config: NotesConfig; workspace: NotesWorkspace }> {
  const state = user(userId);
  const provider = input.provider;
  if (provider !== "builtin" && provider !== "obsidian") {
    throw new Error("Choose built-in Notes or Obsidian.");
  }

  let resolvedPath: string | undefined;
  if (provider === "builtin") {
    resolvedPath = defaultNotesRoot();
    await ensureBuiltInStarterNotesAsync(resolvedPath, state.settings.locale);
  } else if (provider === "obsidian") {
    const rawPath = String(input.path ?? "").trim();
    if (!rawPath) {
      throw new Error("Choose your Obsidian vault folder first.");
    }
    resolvedPath = await withFolderLock(async () => {
      const verified = await getBrokerClient().call<string>("folders.verify", { path: rawPath });
      const blocked = unsafeNotesRoot(verified) ?? icloudPolicyError(state, verified, "read");
      if (blocked) throw new Error(blocked);
      const existingGrant = state.folders.find(g => inside(g.path, verified) && inside(verified, g.path));
      if (!existingGrant && state.folders.some(g => g.mode === "read" && inside(g.path, verified))) {
        throw new Error("The vault is inside a read-only shared folder.");
      }
      const mode = icloudPolicyError(state, verified, "write") ? "read" : existingGrant?.mode ?? "write";
      return enrollSharedFolder(userId, verified, mode, confirmed => {
        if (!existingGrant) addVerifiedFolder(userId, confirmed, mode);
        else if (existingGrant.requiresReauthorization) restoreVerifiedFolder(userId, existingGrant.id, confirmed, mode);
        else resetFileHelper(); // A re-pinned folder can have the same path and mode as a cached worker.
        return confirmed;
      });
    });
  }

  const config = saveNotesConfigAndMemory(userId, provider, resolvedPath);
  return {
    config,
    workspace: await getNotesWorkspaceAsync(userId),
  };
}

/**
 * Notes can't be kept in Notion anymore, because there is no file there to show, search or tick. Someone who did keep them
 * there gets the app's own notes. Nothing in Notion changes, and the assistant remembers where the older notes are.
 */
export async function bringNotesHome(userId: string): Promise<void> {
  const state = user(userId);
  const saved: { provider: string } | undefined = state.settings.notes;
  if (saved?.provider !== "notion") return;
  const root = defaultNotesRoot();
  await ensureBuiltInStarterNotesAsync(root, state.settings.locale);
  saveNotesConfigAndMemory(userId, "builtin", root, { fromNotion: true });
  addMemory(userId, {
    author: { by: "person" },
    text: "My older notes and to-dos are in Notion. Look for them there, with the Notion connection, when I ask about them.",
    scope: "personal",
    kind: "fact",
    origin: "stated",
    via: "manual",
    sourceLabel: "Notes & To-Do setup",
  });
}
