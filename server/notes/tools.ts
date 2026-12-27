// Assistant tools for reading, searching, organizing, and updating hierarchical Markdown notes & to-dos.
// Automatically registered on the central ToolProvider registry (`server/core/tools.ts`).
//
// Security boundaries:
// - Every mutating tool (`notes_write`, `notes_organize`, `notes_delete`) flows through `RunSession.gate()`
//   with explicit review cards (defaulting to Ask first).
// - Both built-in Notes (`<DATA_DIR>/notes`) and Obsidian vaults execute exclusively inside the
//   OS-sandboxed file-worker (`notesFileRequest` / `fileRequest`) with TOCTOU snapshot validation.
// - Non-Markdown files can never be renamed into `.md` notes, and secret/git/symlink paths are refused.

import { extname } from "node:path";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { FolderGrant, NoteTreeNode } from "../../shared/types.ts";
import { registerToolProvider, type Review, type ToolContext, type ToolSpec } from "../core/tools.ts";
import { folderWriteOffer, resolveShared, type EffectiveFolderGrant } from "../files/grants.ts";
import { isTasksNote } from "../pages/tasks-note.ts";
import { readAsTasks } from "../pages/todo-note.ts";
import { recordSelfNoteWrite } from "../triggers/note-diff.ts";
import { decideHostWrite, norm, type HostWriteOptions } from "../files/rules.mjs";
import { emit, user } from "../store/db.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import {
  ensureBuiltInStarterNotesAsync,
  listTreeSandboxed,
  MAX_NOTE_BYTES,
  resolveLexicalNotePath,
  resolveNotesWorker,
  type NotesWorkerContext,
} from "./store.ts";
import { scheduleNotesIndexSync, searchNotesSemanticAsync } from "./search.ts";

const CARD_PREVIEW_CHARS = 12_000;

function renderTree(nodes: NoteTreeNode[], depth = 0): string[] {
  const lines: string[] = [];
  const indent = "  ".repeat(depth);
  for (const node of nodes) {
    if (node.kind === "folder") {
      lines.push(`${indent}- ${node.path}/`);
      if (node.children?.length) lines.push(...renderTree(node.children, depth + 1));
    } else {
      lines.push(`${indent}- ${node.path}`);
    }
  }
  return lines;
}

function tryNotesAccess(userId: string, mode: "read" | "write", opts?: { scheduled?: boolean }): { ok: true; access: NotesWorkerContext } | { ok: false; reason: string } {
  try {
    return { ok: true, access: resolveNotesWorker(userId, mode, opts) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : "Notes are unavailable." };
  }
}

/**
 * The shared folder that decides for one path in an Obsidian vault: the most specific one around
 * that path (the same rule files_write uses), not the one around the vault root, so a folder shared
 * inside the vault keeps its own read-only and ask-first settings.
 */
function grantForChange(userId: string, full: string, opts?: { scheduled?: boolean }): EffectiveFolderGrant {
  return resolveShared(user(userId), full, "write", opts).grant;
}

interface EntrySnapshot {
  identity?: string;
  path: string;
  kind: "file" | "directory" | "missing";
  mode: number;
  size: number;
  empty?: boolean;
}

function entryFromContext(full: string, reviewedTarget?: string): EntrySnapshot {
  if (reviewedTarget) {
    let parsed: (Partial<EntrySnapshot> & { inspectError?: unknown }) | undefined;
    try {
      parsed = JSON.parse(reviewedTarget) as Partial<EntrySnapshot> & { inspectError?: unknown };
    } catch {
      // Malformed snapshot falls through to missing/refuse below.
    }
    if (parsed && typeof parsed.inspectError === "string" && parsed.inspectError) {
      throw new Error(parsed.inspectError);
    }
    if (parsed && (parsed.kind === "file" || parsed.kind === "directory" || parsed.kind === "missing")) {
      return {
        path: parsed.path ?? full,
        kind: parsed.kind,
        mode: typeof parsed.mode === "number" ? parsed.mode : 0,
        size: typeof parsed.size === "number" ? parsed.size : 0,
        empty: parsed.empty === true,
      };
    }
  }
  throw new Error("The note has not been inspected. Review it again.");
}

function existingModeFrom(reviewedTarget?: string): number {
  if (!reviewedTarget) return 0;
  try {
    const parsed = JSON.parse(reviewedTarget) as { mode?: unknown };
    return typeof parsed?.mode === "number" ? parsed.mode : 0;
  } catch {
    return 0;
  }
}

function appendRefusalFrom(reviewedTarget?: string): string | null {
  if (!reviewedTarget) return null;
  try {
    const parsed = JSON.parse(reviewedTarget) as { appendRejected?: unknown };
    return typeof parsed?.appendRejected === "string" && parsed.appendRejected ? parsed.appendRejected : null;
  } catch {
    return null;
  }
}

function inspectWriteTarget(full: string, reviewedTarget?: string): { ok: true } | { ok: false; reason: string } {
  if (!reviewedTarget) return { ok: false, reason: "The note could not be inspected. Review it again." };
  let parsed: Partial<EntrySnapshot> & { exists?: unknown; inspectError?: unknown };
  try {
    parsed = JSON.parse(reviewedTarget) as Partial<EntrySnapshot> & { exists?: unknown; inspectError?: unknown };
  } catch {
    return { ok: false, reason: "The note could not be inspected. Review it again." };
  }
  if (!parsed || typeof parsed !== "object") return { ok: false, reason: "The note could not be inspected. Review it again." };
  if (typeof parsed.inspectError === "string" && parsed.inspectError) return { ok: false, reason: parsed.inspectError };
  if (parsed.kind === "directory") return { ok: false, reason: "A folder already exists at that note path." };
  const validSnapshot = typeof parsed.exists === "boolean" || parsed.kind === "file" || parsed.kind === "missing";
  if (!validSnapshot) {
    return { ok: false, reason: "The note could not be inspected. Review it again." };
  }
  if (typeof parsed.path !== "string" || norm(parsed.path) !== norm(full)) {
    return { ok: false, reason: "The note path changed. Review it again." };
  }
  return { ok: true };
}

function existingTargetFrom(reviewedTarget?: string): boolean {
  if (!reviewedTarget) return false;
  try {
    const parsed = JSON.parse(reviewedTarget) as { exists?: unknown; kind?: unknown };
    return parsed?.exists === true || parsed?.kind === "file" || parsed?.kind === "directory";
  } catch {
    return false;
  }
}

function noteDecision(dir: string, full: string, grant: EffectiveFolderGrant | FolderGrant | null, options: Partial<HostWriteOptions>, reviewedTarget?: string) {
  return decideHostWrite({
    path: full,
    notesRoot: dir,
    grant: grant ?? { path: dir, mode: "write" },
    existingMode: options.existingMode ?? existingModeFrom(reviewedTarget),
    existingTarget: options.existingTarget ?? existingTargetFrom(reviewedTarget),
    ...options,
  });
}

function planMove(
  dir: string,
  fromRaw: unknown,
  toRaw: unknown,
  reviewedTarget?: string,
): { src: ReturnType<typeof resolveLexicalNotePath>; dst: ReturnType<typeof resolveLexicalNotePath>; folder: boolean; srcMode: number } {
  const src = resolveLexicalNotePath(dir, String(fromRaw ?? ""), { requireMarkdown: false });
  const info = entryFromContext(src.full, reviewedTarget);
  if (info.kind === "missing") throw new Error(`"${src.rel}" was not found.`);
  const folder = info.kind === "directory";
  if (!folder && extname(src.rel).toLowerCase() !== ".md") {
    throw new Error("Only Markdown (.md) notes and folders can be renamed or moved here.");
  }
  const dst = resolveLexicalNotePath(dir, String(toRaw ?? ""), { requireMarkdown: !folder, forChange: true });
  if (folder && !info.empty) throw new Error("Only empty folders can be moved or deleted.");
  return { src, dst, folder, srcMode: info.mode };
}

export function buildNotesTools(userId: string): ToolSpec[] {
  /** Only counts, never words of the note, so the assistant sees at once when a line was not written as a task. */
  const asTasks = (path: string, content: string) => isTasksNote(user(userId), path) ? ` ${readAsTasks(content)}` : "";
  const readOnlyReview = (ctx: ToolContext): Review => {
    const access = tryNotesAccess(userId, "read", { scheduled: ctx.scheduled });
    return access.ok ? { outcome: "allow" } : { outcome: "refuse", reason: access.reason };
  };

  return [
    {
      name: "notes_list",
      label: "List notes",
      app: "notes",
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: true,
      description:
        "List all folders and Markdown (.md) notes in the user's built-in Notes workspace (or Obsidian vault if configured). Use this first to see existing notes such as To-Do.md.",
      parameters: obj({}),
      running: () => "Checking your notes",
      review: (_a, ctx) => readOnlyReview(ctx),
      run: async (_a, ctx) => {
        const ctxWorker = resolveNotesWorker(userId, "read", { scheduled: ctx.scheduled });
        if (!ctxWorker.obsidian) await ensureBuiltInStarterNotesAsync(ctxWorker.root, user(userId).settings.locale);
        const tree = await listTreeSandboxed(ctxWorker.request, ctxWorker.root);
        const lines = renderTree(tree);
        const header = `Notes workspace (${ctxWorker.obsidian ? "Obsidian vault" : "Built-in Notes"}) at ${ctxWorker.root}:`;
        return {
          text: lines.length
            ? wrapUntrusted("notes", `${header}\n${lines.join("\n")}`, "your notes")
            : `${header}\n(No notes yet — use notes_write to create To-Do.md or another note.)`,
          summary: lines.length ? `Listed ${lines.length} note entr${lines.length === 1 ? "y" : "ies"}` : "Notes folder is empty",
        };
      },
    },

    {
      name: "notes_search",
      label: "Search notes",
      app: "notes",
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: true,
      description: "Search across all Markdown notes and to-do lists by meaning and keyword, returning matching note paths and excerpts.",
      parameters: obj({
        query: str({ description: "Topic, question, keyword, or phrase to search for." }),
      }),
      running: (a) => `Searching notes for “${String(a?.query ?? "").slice(0, 40)}”`,
      review: (_a, ctx) => readOnlyReview(ctx),
      run: async (args, ctx) => {
        const query = String(args.query ?? "").trim();
        const res = await searchNotesSemanticAsync(userId, query, { limit: 15, scheduled: ctx.scheduled });
        if (!res.hits.length) return { text: `No notes matched "${query}".`, summary: "No matching notes", citationKeys: [] };
        const lines = res.hits.map(
          (h, i) => `${i + 1}. ${h.path} (${h.matchType})${h.snippet ? ` — ${h.snippet}` : ""}`,
        );
        const noteCitations = new Map(res.hits.map((h, i) => [i, { path: h.path }]));
        return {
          text: wrapUntrusted("notes", `Matches for "${query}" (${res.hits.length}, ${res.mode}):\n${lines.join("\n")}`, "your notes"),
          citationKeys: res.hits.map(hit => hit.path),
          noteCitations,
          summary: `Found ${res.hits.length} matching note${res.hits.length === 1 ? "" : "s"}`,
        };
      },
    },

    {
      name: "notes_read",
      label: "Read note",
      app: "notes",
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: true,
      description: 'Read a Markdown note by relative path (for example "To-Do.md" or "Work/Sprint.md").',
      parameters: obj({
        path: str({ description: 'Relative path inside the notes folder, e.g. "To-Do.md" or "Work/Ideas.md".' }),
      }),
      running: (a) => `Reading ${String(a?.path ?? "note").slice(0, 50)}`,
      review: (_a, ctx) => readOnlyReview(ctx),
      run: async (args, ctx) => {
        const access = resolveNotesWorker(userId, "read", { scheduled: ctx.scheduled });
        if (!access.obsidian) await ensureBuiltInStarterNotesAsync(access.root, user(userId).settings.locale);
        const { rel, full } = resolveLexicalNotePath(access.root, String(args.path ?? ""), { requireMarkdown: true });
        const out = await access.request<{ path: string; text: string; size: number }>("read", {
          path: full,
          maxBytes: MAX_NOTE_BYTES,
          failIfTooLarge: true,
        });
        return {
          text: wrapUntrusted("note", `# ${rel}\n\n${out.text}`, "your notes") + asTasks(rel, out.text),
          citationKeys: [rel],
          noteCitations: new Map([[0, { path: rel }]]),
          notePaths: [rel],
          summary: `Read ${rel}`,
        };
      },
    },

    {
      name: "notes_write",
      label: "Write or update note",
      app: "notes",
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: false,
      description:
        'Create or update a Markdown (.md) note or to-do list. Parent folders are created automatically (e.g. "Projects/Alpha.md"). Use mode "append" to add new items to an existing note like To-Do.md, or "replace" (default) to write the full Markdown content. A task is one line, "- [ ] Title 📅 YYYY-MM-DD" ([/] in progress, [x] done). Load the skill task-management before you write or reorganize a to-do list.',
      parameters: obj({
        path: str({ description: 'Relative path inside the notes folder, e.g. "To-Do.md" or "Work/Meeting Notes.md".' }),
        content: str({ description: "Markdown text to write or append." }),
        mode: opt(oneOf(["replace", "append"], { description: '"replace" (default) overwrites or creates the note; "append" adds content to the end.' })),
      }),
      running: (a) => `Updating ${String(a?.path ?? "note").slice(0, 50)}`,
      targetIdentity: async (args, ctx) => {
        const sched = { scheduled: ctx.scheduled };
        const checked = tryNotesAccess(userId, "write", sched);
        if (!checked.ok) return JSON.stringify({ inspectError: checked.reason });
        try {
          const { full } = resolveLexicalNotePath(checked.access.root, String(args.path ?? ""), { requireMarkdown: true, forChange: true });
          if (checked.access.obsidian) grantForChange(userId, full, sched);
          const mode = args.mode === "append" ? "append" : "replace";
          return JSON.stringify(
            await checked.access.request("inspect", {
              path: full,
              ...(mode === "append" ? { appendContent: String(args.content ?? ""), maxBytes: MAX_NOTE_BYTES } : {}),
            }),
          );
        } catch (err) {
          return JSON.stringify({ inspectError: err instanceof Error ? err.message : "That note cannot be inspected." });
        }
      },
      review: (args, ctx: ToolContext): Review => {
        const sched = { scheduled: ctx.scheduled };
        const checked = tryNotesAccess(userId, "write", sched);
        if (!checked.ok) return { outcome: "refuse", reason: checked.reason };
        const { root, obsidian } = checked.access;
        const incoming = String(args.content ?? "");
        if (Buffer.byteLength(incoming, "utf8") > MAX_NOTE_BYTES) {
          return { outcome: "refuse", reason: "Note content exceeds the 512 KB limit." };
        }
        let target: { rel: string; full: string };
        try {
          target = resolveLexicalNotePath(root, String(args.path ?? ""), { requireMarkdown: true, forChange: true });
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "Invalid note path." };
        }
        let grant: EffectiveFolderGrant | null = null;
        if (obsidian) {
          try {
            grant = grantForChange(userId, target.full, sched);
          } catch (err) {
            return { outcome: "refuse", reason: err instanceof Error ? err.message : "That note cannot be changed." };
          }
        }
        const inspected = inspectWriteTarget(target.full, ctx.reviewedTarget);
        if (!inspected.ok) return { outcome: "refuse", reason: inspected.reason };
        const mode = args.mode === "append" ? "append" : "replace";
        const appendRefusal = mode === "append" ? appendRefusalFrom(ctx.reviewedTarget) : null;
        if (appendRefusal) return { outcome: "refuse", reason: appendRefusal };
        const decision = noteDecision(root, target.full, grant, { content: incoming, externalUntrustedRead: ctx.externalUntrustedRead }, ctx.reviewedTarget);
        if (decision.outcome === "refuse") return decision;
        if (decision.outcome === "allow") return decision;
        const partial = incoming.length > CARD_PREVIEW_CHARS;
        return {
          outcome: "ask",
          request: {
            kind: "write",
            app: "notes",
            title: mode === "append" ? `Append to note "${target.rel}"` : `Save note "${target.rel}"`,
            fields: [
              { label: "Note", value: target.rel },
              { label: "Workspace", value: obsidian ? "Obsidian vault" : "Built-in Notes" },
              { label: "Mode", value: mode === "append" ? "Append to end" : "Create or replace" },
            ],
            body: partial ? `${incoming.slice(0, CARD_PREVIEW_CHARS)}\n…` : incoming,
            details: partial ? incoming : undefined,
            partial,
            ...(grant ? folderWriteOffer(grant, target.full) : { noAlways: true, oneTimeReason: "sensitive-file-write" as const }),
          },
        };
      },
      run: async (args, ctx) => {
        const sched = { scheduled: ctx.scheduled };
        const access = resolveNotesWorker(userId, "write", sched);
        const targetPath = String(args.path ?? "");
        const incoming = String(args.content ?? "");
        const mode = args.mode === "append" ? "append" : "replace";
        const { rel, full } = resolveLexicalNotePath(access.root, targetPath, { requireMarkdown: true, forChange: true });
        if (access.obsidian) resolveShared(user(userId), full, "write", sched);

        let finalContent = incoming;
        if (mode === "append") {
          try {
            const existing = (await access.request<{ text: string }>("read", { path: full, maxBytes: MAX_NOTE_BYTES, failIfTooLarge: true })).text;
            const sepStr = existing.endsWith("\n") ? "\n" : "\n\n";
            finalContent = existing.trim() ? `${existing}${sepStr}${incoming}` : incoming;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === "ENOENT" || /\bENOENT\b|was not found|no such file/i.test(msg)) {
              finalContent = incoming;
            } else {
              throw err;
            }
          }
        }
        if (Buffer.byteLength(finalContent, "utf8") > MAX_NOTE_BYTES) {
          throw new Error("Note content exceeds the 512 KB limit.");
        }
        await access.request("write", { path: full, content: finalContent, maxBytes: MAX_NOTE_BYTES, expected: ctx.reviewedTarget });
        recordSelfNoteWrite(userId, rel, finalContent);
        emit(userId, { type: "notes.changed", path: rel });
        scheduleNotesIndexSync(userId, rel);
        return {
          text: `Saved "${rel}" (${finalContent.length} chars). It is now visible live in the Notes menu.${asTasks(rel, finalContent)}`,
          confirmedAction: true,
          notePaths: [rel],
          summary: `Saved ${rel}`,
        };
      },
    },

    {
      name: "notes_organize",
      label: "Organize notes",
      app: "notes",
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: false,
      description: 'Create a folder ("create_folder") or rename/move a Markdown note or folder ("rename") inside the notes workspace.',
      parameters: obj({
        action: oneOf(["create_folder", "rename"], { description: '"create_folder" or "rename".' }),
        path: str({ description: "Folder path to create, or existing Markdown note/folder path to rename/move." }),
        new_path: opt(str({ description: 'New relative path when action is "rename".' })),
      }),
      running: (a) => (a?.action === "create_folder" ? `Creating folder ${String(a?.path ?? "")}` : `Moving ${String(a?.path ?? "")}`),
      targetIdentity: async (args, ctx) => {
        if (args.action === "create_folder") return "";
        const checked = tryNotesAccess(userId, "write", { scheduled: ctx.scheduled });
        if (!checked.ok) return "";
        try {
          const target = resolveLexicalNotePath(checked.access.root, String(args.path ?? ""), { requireMarkdown: false });
          return JSON.stringify(await checked.access.request("inspectEntry", { path: target.full }));
        } catch (err) {
          return JSON.stringify({ inspectError: err instanceof Error ? err.message : "That note cannot be inspected." });
        }
      },
      review: (args, ctx: ToolContext): Review => {
        const sched = { scheduled: ctx.scheduled };
        const checked = tryNotesAccess(userId, "write", sched);
        if (!checked.ok) return { outcome: "refuse", reason: checked.reason };
        const { root, obsidian } = checked.access;
        const action = args.action === "create_folder" ? "create_folder" : "rename";
        try {
          if (action === "create_folder") {
            const src = resolveLexicalNotePath(root, String(args.path ?? ""), { requireMarkdown: false });
            const grant = obsidian ? grantForChange(userId, src.full, sched) : null;
            const decision = noteDecision(root, src.full, grant, { operation: "mkdir", directory: true, existingMode: 0 });
            if (decision.outcome === "refuse") return decision;
            if (decision.outcome === "allow") return decision;
            return {
              outcome: "ask",
              request: {
                kind: "write",
                app: "notes",
                title: `Create notes folder "${src.rel}/"`,
                fields: [
                  { label: "Folder", value: `${src.rel}/` },
                  { label: "Workspace", value: obsidian ? "Obsidian vault" : "Built-in Notes" },
                ],
                ...(grant ? folderWriteOffer(grant, src.full) : { noAlways: true, oneTimeReason: "sensitive-file-write" as const }),
              },
            };
          }
          const { src, dst, folder, srcMode } = planMove(root, args.path, args.new_path, ctx.reviewedTarget);
          const srcGrant = obsidian ? grantForChange(userId, src.full, sched) : null;
          const dstGrant = obsidian ? grantForChange(userId, dst.full, sched) : null;
          const decisions = [
            noteDecision(root, src.full, srcGrant, { operation: "rename", directory: folder, empty: true, existingMode: srcMode, externalUntrustedRead: ctx.externalUntrustedRead }, ctx.reviewedTarget),
            noteDecision(root, dst.full, dstGrant, { operation: "rename", directory: folder, empty: true, existingMode: 0, sourcePath: src.full, externalUntrustedRead: ctx.externalUntrustedRead }, ctx.reviewedTarget),
          ];
          for (const decision of decisions) if (decision.outcome === "refuse") return decision;
          if (decisions.every((d) => d.outcome === "allow")) return { outcome: "allow" };
          const singleGrant = srcGrant && dstGrant && srcGrant.id === dstGrant.id ? srcGrant : null;
          return {
            outcome: "ask",
            request: {
              kind: "write",
              app: "notes",
              title: folder ? `Move folder "${src.rel}/" to "${dst.rel}/"` : `Move "${src.rel}" to "${dst.rel}"`,
              fields: [
                { label: "From", value: folder ? `${src.rel}/` : src.rel },
                { label: "To", value: folder ? `${dst.rel}/` : dst.rel },
                { label: "Workspace", value: obsidian ? "Obsidian vault" : "Built-in Notes" },
              ],
              ...(singleGrant ? folderWriteOffer(singleGrant, src.full, dst.full) : { noAlways: true, oneTimeReason: "ungrantable-action" as const }),
            },
          };
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "Invalid note path." };
        }
      },
      run: async (args, ctx) => {
        const sched = { scheduled: ctx.scheduled };
        const access = resolveNotesWorker(userId, "write", sched);
        if (args.action === "create_folder") {
          const { rel, full } = resolveLexicalNotePath(access.root, String(args.path ?? ""), { requireMarkdown: false });
          if (access.obsidian) resolveShared(user(userId), full, "write", sched);
          await access.request("mkdir", { path: full });
          emit(userId, { type: "notes.changed" });
          return { text: `Created folder "${rel}/".`, summary: `Created folder ${rel}` };
        }
        const { src, dst } = planMove(access.root, args.path, args.new_path, ctx.reviewedTarget);
        if (access.obsidian) {
          resolveShared(user(userId), src.full, "write", sched);
          resolveShared(user(userId), dst.full, "write", sched);
        }
        await access.request("rename", { from: src.full, to: dst.full, expected: ctx.reviewedTarget, requireMarkdown: true });
        emit(userId, { type: "notes.changed", path: dst.rel });
        scheduleNotesIndexSync(userId);
        return { text: `Moved to "${dst.rel}".`, summary: `Moved to ${dst.rel}` };
      },
    },

    {
      name: "notes_delete",
      label: "Delete note",
      app: "notes",
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: false,
      description: "Delete a note or an empty folder from the user's Notes workspace, subject to its folder permission.",
      parameters: obj({
        path: str({ description: "Relative path of the note or folder to delete." }),
      }),
      running: (a) => `Deleting ${String(a?.path ?? "note").slice(0, 50)}`,
      targetIdentity: async (args, ctx) => {
        const checked = tryNotesAccess(userId, "write", { scheduled: ctx.scheduled });
        if (!checked.ok) return "";
        try {
          const target = resolveLexicalNotePath(checked.access.root, String(args.path ?? ""), { requireMarkdown: false });
          return JSON.stringify(await checked.access.request("inspectEntry", { path: target.full }));
        } catch (err) {
          return JSON.stringify({ inspectError: err instanceof Error ? err.message : "That note cannot be inspected." });
        }
      },
      review: (args, ctx: ToolContext): Review => {
        const sched = { scheduled: ctx.scheduled };
        const checked = tryNotesAccess(userId, "write", sched);
        if (!checked.ok) return { outcome: "refuse", reason: checked.reason };
        const { root, obsidian } = checked.access;
        let rel: string;
        let folder: boolean;
        try {
          const target = resolveLexicalNotePath(root, String(args.path ?? ""), { requireMarkdown: false });
          rel = target.rel;
          const info = entryFromContext(target.full, ctx.reviewedTarget);
          if (info.kind === "missing") return { outcome: "refuse", reason: `"${rel}" was not found.` };
          folder = info.kind === "directory";
          if (!folder && extname(rel).toLowerCase() !== ".md") {
            return { outcome: "refuse", reason: "Only Markdown (.md) notes and folders can be deleted through notes." };
          }
          const decision = noteDecision(
            root,
            target.full,
            obsidian ? grantForChange(userId, target.full, sched) : null,
            { operation: "delete", directory: folder, empty: folder && info.empty === true, existingMode: info.mode, externalUntrustedRead: ctx.externalUntrustedRead },
            ctx.reviewedTarget,
          );
          if (decision.outcome === "refuse") return decision;
          if (decision.outcome === "allow") return decision;
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "Invalid note path." };
        }
        const what = folder ? "folder" : extname(rel).toLowerCase() === ".md" ? "note" : "file";
        return {
          outcome: "ask",
          request: {
            kind: "delete",
            app: "notes",
            title: folder ? `Delete folder "${rel}/"` : `Delete ${what} "${rel}"`,
            fields: [
              { label: folder ? "Folder" : "Path", value: folder ? `${rel}/` : rel },
              { label: "Workspace", value: obsidian ? "Obsidian vault" : "Built-in Notes" },
            ],
            noAlways: true,
            oneTimeReason: "destructive-delete",
          },
        };
      },
      run: async (args, ctx) => {
        const sched = { scheduled: ctx.scheduled };
        const access = resolveNotesWorker(userId, "write", sched);
        const { rel, full } = resolveLexicalNotePath(access.root, String(args.path ?? ""), { requireMarkdown: false });
        if (access.obsidian) resolveShared(user(userId), full, "write", sched);
        const out = await access.request<{ folder?: boolean }>("remove", { path: full, expected: ctx.reviewedTarget, requireMarkdown: true });
        emit(userId, { type: "notes.changed" });
        scheduleNotesIndexSync(userId);
        return { text: out.folder ? `Deleted the folder "${rel}/".` : `Deleted "${rel}".`, summary: `Deleted ${rel}` };
      },
    },
  ];
}

registerToolProvider({
  id: "notes",
  tools: ({ userId }) => buildNotesTools(userId),
});
