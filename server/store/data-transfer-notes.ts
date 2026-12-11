import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type { NoteTreeNode } from "../../shared/types.ts";
import { notesFileRequest, sandboxAllowsFiles } from "../files/sandbox/index.ts";
import { defaultNotesRoot, listTreeSandboxed, MAX_NOTE_BYTES, resolveLexicalNotePath } from "../notes/store.ts";
import { DataTransferError, MAX_IMPORT_NOTES } from "./data-transfer-limits.ts";
import { privateDir } from "./private.ts";

export async function collectBuiltInNotesForExport() {
  const notes: { relPath: string; content: string; updatedAt: number }[] = [];
  const emptyFolders: { relPath: string; updatedAt: number }[] = [];
  const root = defaultNotesRoot();
  if (!existsSync(root)) return { notes, emptyFolders };
  if (!sandboxAllowsFiles()) {
    throw new DataTransferError("Local Notes are unavailable. Restore local file access before exporting.", 422);
  }
  const request = <T>(op: string, args: object) => notesFileRequest<T>(root, op, args);
  const walk = async (nodes: readonly NoteTreeNode[]): Promise<void> => {
    for (const node of nodes) {
      const { rel, full } = resolveLexicalNotePath(root, node.path, { requireMarkdown: node.kind === "note" });
      if (node.kind === "folder") {
        if (!node.children?.length) emptyFolders.push({ relPath: rel, updatedAt: node.updatedAt ?? Date.now() });
        else await walk(node.children);
      } else {
        const read = await request<{ text: string; modified?: number }>("read", {
          path: full, maxBytes: MAX_NOTE_BYTES, failIfTooLarge: true,
        });
        notes.push({ relPath: rel, content: read.text, updatedAt: read.modified ?? node.updatedAt ?? Date.now() });
      }
    }
  };
  try {
    await walk(await listTreeSandboxed(request, root, undefined, MAX_IMPORT_NOTES, true));
  } catch {
    throw new DataTransferError("Could not export all built-in Notes. Check for unreadable notes, oversized files or too many items in a folder.", 422);
  }
  return { notes, emptyFolders };
}

interface CreatedEntry { path: string; identity: string; directory: boolean }
interface Note { rel: string; full: string; content: string }

/** A create-only journal. Never undo a later edit or delete a pre-existing directory. */
export class NoteRestore {
  private readonly created: CreatedEntry[] = [];
  constructor(private readonly root: string) {}

  async apply(dirs: { full: string }[], notes: Note[]): Promise<number> {
    if (!existsSync(this.root)) privateDir(this.root);
    const missing: { note: Note; expected: string }[] = [];
    for (const note of notes) {
      const target = await notesFileRequest<{ exists: boolean }>(this.root, "inspect", { path: note.full });
      if (!target.exists) {
        missing.push({ note, expected: JSON.stringify(target) });
        continue;
      }
      const existing = await notesFileRequest<{ text: string }>(this.root, "read", {
        path: note.full, maxBytes: MAX_NOTE_BYTES, failIfTooLarge: true,
      });
      if (existing.text !== note.content) {
        throw new DataTransferError(`Note "${note.rel}" already has different content. Rename it before importing.`, 409);
      }
    }
    const folders = new Set<string>();
    const addFolder = (dir: string) => {
      if (dir === this.root || folders.has(dir)) return;
      if (dir === dirname(dir)) throw new DataTransferError("Invalid note folder.");
      addFolder(dirname(dir));
      folders.add(dir);
    };
    for (const dir of dirs) addFolder(dir.full);
    for (const { note } of missing) addFolder(dirname(note.full));
    for (const path of folders) {
      const entry = await notesFileRequest<{ created: boolean; identity: string }>(this.root, "mkdir", { path, parents: false });
      if (entry.created) this.created.push({ path, identity: entry.identity, directory: true });
    }
    for (const { note, expected } of missing) {
      const result = await notesFileRequest<{ identity: string }>(this.root, "write", {
        path: note.full, content: note.content, maxBytes: MAX_NOTE_BYTES, expected,
      });
      this.created.push({ path: note.full, identity: result.identity, directory: false });
    }
    return missing.length;
  }

  async rollback(): Promise<boolean> {
    let complete = true;
    for (const entry of this.created.reverse()) {
      try {
        const { path, directory } = entry;
        let identity = entry.identity;
        if (directory) {
          // Children change directory ctime. Verify device/inode, then bind removal to the current generation.
          const now = await notesFileRequest<{ identity: string; empty: boolean }>(this.root, "inspectEntry", { path });
          if (!now.empty || now.identity.split("/", 2).join("/") !== identity.split("/", 2).join("/")) {
            complete = false;
            continue;
          }
          identity = now.identity;
        }
        await notesFileRequest(this.root, "remove", { path, expected: JSON.stringify({ identity }), requireMarkdown: true });
      } catch {
        complete = false;
      }
    }
    return complete;
  }
}
