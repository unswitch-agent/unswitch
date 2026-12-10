// Unified hierarchical Markdown notes & to-do store, plus Obsidian/Notion preference & memory sync.
// Both built-in Notes (<DATA_DIR>/notes) and Obsidian vaults route exclusively through the
// OS-sandboxed file-worker (`notesFileRequest` / `fileRequest`) and share the single host-write
// policy in `server/files/rules.mjs`.

import { existsSync } from "node:fs";
import { basename, extname, join, posix, relative, resolve, sep } from "node:path";
import { brandCopy } from "../../shared/brand.ts";
import type { FolderGrant, NoteDocument, NotesConfig, NotesProvider, NotesWorkspace, NoteTreeNode } from "../../shared/types.ts";
import { getBrokerClient } from "../broker/client.ts";
import { addVerifiedFolder, effectiveFolderGrant, icloudPolicyError, restoreVerifiedFolder, resolveShared, unshareable, usableGrants, type EffectiveFolderGrant } from "../files/grants.ts";
import { bestGrant, inGitFolder, inside, isSecretFile, realTarget, unsafeNotesRoot } from "../files/paths.ts";
import { hasUnsafePathChars, isAutoRunOrScript } from "../files/rules.mjs";
import { fileRequest, notesFileRequest, sandboxAllowsFiles } from "../files/sandbox/index.ts";
import { addMemory, updateMemory } from "../memory/store.ts";
import { DATA_DIR, emit, user } from "../store/db.ts";
import { commitPermission, enrollHostFolder } from "../store/permission-commit.ts";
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
  if (saved && (saved.provider === "builtin" || saved.provider === "obsidian" || saved.provider === "notion")) {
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

/** Resolves the active confined file-worker handle for either built-in Notes or Obsidian vaults. */
export function resolveNotesWorker(userId: string, mode: "read" | "write", opts?: { scheduled?: boolean }): NotesWorkerContext {
  const cfg = currentNotesConfig(userId);
  if (cfg.provider === "notion") {
    throw new Error("Notes are configured to use Notion instead of local files. Use your Notion connector tools to manage notes.");
  }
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
    const root = notesRootFor(userId);
    const schedOpts = opts?.scheduled ? { scheduled: true } : undefined;
    return {
      cfg,
      root,
      obsidian: true,
      grant,
      request: <T>(op: string, args: object) => fileRequest<T>(usableGrants(user(userId), "read", schedOpts), op, args, undefined, undefined, schedOpts),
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
): Promise<NoteTreeNode[]> {
  let count = 0;
  const walk = async (dir: string, depth: number): Promise<NoteTreeNode[]> => {
    if (depth > maxDepth || count >= maxEntries) return [];
    let listed: { path: string; entries: { name: string; kind: string; size: number; modified: number }[] };
    try {
      listed = await request("list", { path: dir });
    } catch (error) {
      if (depth === 0) throw error;
      return [];
    }
    const folderNodes: NoteTreeNode[] = [];
    const noteNodes: NoteTreeNode[] = [];
    for (const entry of listed.entries) {
      if (count >= maxEntries) break;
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
        });
      }
    }
    folderNodes.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    noteNodes.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    return [...folderNodes, ...noteNodes];
  };
  return walk(rootDir, 0);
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

  const isPt = locale.toLowerCase().startsWith("pt");
  const todoFile = isPt ? "Tarefas.md" : "To-Do.md";
  const todoBody = isPt
    ? "# Tarefas\n\n- [ ] Revisar prioridades de hoje\n- [ ] Atualizar tarefas a partir dos meus e-mails não lidos\n"
    : "# To-Do\n\n- [ ] Review priorities for today\n- [ ] Update action items from my unread emails\n";

  const welcomeFile = isPt ? "Boas-vindas.md" : "Welcome.md";
  const welcomeBody = isPt
    ? `# Boas-vindas às Notas\n\nSuas notas e tarefas ficam salvas como arquivos Markdown (\`.md\`) organizados em pastas neste computador.\n\n- Crie pastas para organizar projetos, trabalho e vida pessoal\n- Peça ao assistente para ler, criar ou atualizar notas e tarefas a qualquer momento\n- Tudo fica salvo localmente em \`${root}\`\n`
    : `# Welcome to Notes\n\nYour notes and to-do items are saved as plain Markdown (\`.md\`) files in folders right on this computer.\n\n- Create folders to organize projects, work, and personal notes\n- Ask your assistant to read, create, or update your notes and to-dos anytime\n- Everything lives locally at \`${root}\`\n`;

  try {
    await notesFileRequest(root, "write", { path: join(root, todoFile), content: todoBody, maxBytes: MAX_NOTE_BYTES });
    await notesFileRequest(root, "write", { path: join(root, welcomeFile), content: welcomeBody, maxBytes: MAX_NOTE_BYTES });
  } catch {
    // Non-fatal if read-only or racing with another initialization.
  }
}

export async function getNotesWorkspaceAsync(userId: string): Promise<NotesWorkspace> {
  const cfg = currentNotesConfig(userId);
  if (cfg.provider === "notion") {
    return { provider: cfg.provider, rootPath: defaultNotesRoot(), tree: [] };
  }
  if (cfg.provider === "obsidian") {
    const workspace: NotesWorkspace = { provider: cfg.provider, rootPath: cfg.path ?? "", tree: [] };
    const grant = cfg.path && bestGrant(user(userId).folders, resolve(cfg.path));
    if (!grant || grant.requiresReauthorization) return { ...workspace, vaultIssue: "permission" };
    try {
      const ctx = resolveNotesWorker(userId, "read");
      return { ...workspace, tree: await listTreeSandboxed(ctx.request, ctx.root) };
    } catch {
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
  return { path: rel, name: basename(rel).replace(/\.md$/i, ""), content: out.text, updatedAt: out.modified ?? Date.now() };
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
  return { path: rel, name: basename(rel).replace(/\.md$/i, ""), content, updatedAt: out.modified ?? Date.now() };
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

export async function searchNotesAsync(
  userId: string,
  query: string,
  limit = 20,
  opts?: { scheduled?: boolean },
): Promise<{ path: string; match: string }[]> {
  const ctx = resolveNotesWorker(userId, "read", opts);
  const q = query.trim();
  if (!q) return [];
  const out = await ctx.request<{ hits: { path: string; match: string }[]; complete: boolean }>("search", {
    root: ctx.root,
    query: q,
    maxResults: limit,
  });
  return out.hits
    .filter((h) => extname(h.path).toLowerCase() === ".md")
    .map((h) => ({ path: relative(ctx.root, h.path).split(sep).join(posix.sep), match: h.match }));
}

function buildNotesMemoryText(provider: NotesProvider): string {
  const appName = brandCopy().name;
  if (provider === "obsidian") {
    return "Manage my notes and to-do items in my configured Obsidian vault (Markdown .md files; read and update them using the notes_* tools).";
  }
  if (provider === "notion") {
    return "Manage my notes and to-do items in Notion (search and update my Notion pages and databases when I ask about notes or to-dos).";
  }
  return `Manage my notes and to-do items using ${appName}'s built-in Notes workspace (hierarchical Markdown .md files; use the notes_* tools and keep to-do items in To-Do.md unless I name another note).`;
}

function saveNotesConfigAndMemory(userId: string, provider: NotesProvider, resolvedPath?: string): NotesConfig {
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
  };
  commitPermission(state.settings, { notes: config });
  emit(userId, { type: "settings", settings: state.settings });
  emit(userId, { type: "notes.changed" });
  return config;
}

/**
 * Persists the user's chosen Notes & To-Do manager (Built-in Notes, Obsidian, or Notion),
 * shares an Obsidian vault folder automatically when selected, seeds starter `.md` files
 * for Built-in Notes via the confined file-worker, and updates the always-in-mind memory.
 */
export async function configureNotesPreferenceAsync(
  userId: string,
  input: { provider: NotesProvider; path?: string },
): Promise<{ config: NotesConfig; workspace: NotesWorkspace }> {
  const state = user(userId);
  const provider = input.provider;
  if (provider !== "builtin" && provider !== "obsidian" && provider !== "notion") {
    throw new Error("Choose built-in Notes, Obsidian, or Notion.");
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
    resolvedPath = await getBrokerClient().call<string>("folders.verify", { path: rawPath });
    const blocked = unsafeNotesRoot(resolvedPath);
    if (blocked) throw new Error(blocked);
    const icloudReadErr = icloudPolicyError(state, resolvedPath, "read");
    if (icloudReadErr) throw new Error(icloudReadErr);
    const existingGrant = state.folders.find((g) => inside(g.path, resolvedPath!) && inside(resolvedPath!, g.path));
    if (!existingGrant && state.folders.some((g) => g.mode === "read" && inside(g.path, resolvedPath!))) {
      throw new Error("The vault is inside a read-only shared folder.");
    }
    const icloudReadOnly = Boolean(icloudPolicyError(state, resolvedPath, "write"));
    const mode = existingGrant ? (icloudReadOnly ? "read" : existingGrant.mode) : (icloudReadOnly ? "read" : "write");
    const approvedBefore = await getBrokerClient().call<{ path: string; mode: FolderGrant["mode"] }[]>("permissions.folders").catch(() => []);
    const priorHostMode = approvedBefore.find((g) => g.path === resolvedPath)?.mode ?? null;
    const { resolvedPath: confirmedPath } = await enrollHostFolder({
      commitHost: () => getBrokerClient().call<string>("permissions.folder", { path: resolvedPath, mode }),
      rollbackHost: async (confirmed) => {
        if (priorHostMode !== mode) {
          await getBrokerClient().call("permissions.folder", { path: confirmed, mode: priorHostMode });
        }
      },
      commitRuntime: (confirmed) => {
        if (!existingGrant) addVerifiedFolder(userId, confirmed, mode);
        else if (existingGrant.requiresReauthorization) restoreVerifiedFolder(userId, existingGrant.id, confirmed, mode);
      },
    });
    resolvedPath = confirmedPath;
  }

  const config = saveNotesConfigAndMemory(userId, provider, resolvedPath);
  return {
    config,
    workspace: await getNotesWorkspaceAsync(userId),
  };
}
