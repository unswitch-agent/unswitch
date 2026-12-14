// The logical tree and Markdown are authenticated independently. Only opaque ciphertext
// and fixed-format object IDs cross the dedicated Notes worker's storage interface.
import { createHash, randomUUID } from "node:crypto";
import { basename, join, relative, sep } from "node:path";
import { assertNoteMovePermissions, decideHostWrite, hasUnsafePathChars, inGitFolder, isSecretFile, MAX_HOST_WRITE_BYTES, norm, type HostWriteOptions } from "../files/rules.mjs";
import { seal, unseal } from "../store/sealed.ts";

export interface NoteEntry {
  path: string;
  kind: "directory" | "file";
  id: string;
  version: string;
  size: number;
  mode: number;
  modified: number;
}

export const NOTES_TREE_LIMIT = 8 * 1024 * 1024;
const objectId = /^[a-f0-9]{32}$/;
const newId = () => randomUUID().replaceAll("-", "");
const identity = (entry: NoteEntry) => ["note", entry.id, entry.version].join("/");
const changed = () => new Error("The note changed. Review the request again.");
const invalid = () => new Error("The encrypted Notes workspace is damaged or unsupported. Restore a verified backup.");
const key = (name: string) => norm(name);
const parent = (name: string) => name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : "";

export function newEntry(path: string, kind: NoteEntry["kind"], size: number, mode: number, modified: number): NoteEntry {
  return { path, kind, id: newId(), version: newId(), size, mode, modified };
}

export function validNotePath(name: string): boolean {
  const parts = name.split("/");
  return parts.length <= 12 && parts.every(p => p && !p.startsWith(".") && p.trim() === p &&
    p.length <= 120 && !/[<>:"\\|?*]/.test(p) && !hasUnsafePathChars(p));
}

export function encodeTree(entries: Iterable<NoteEntry>): Buffer {
  const bytes = seal("notes", "tree", Buffer.from(JSON.stringify({ version: 1, entries: [...entries] })));
  if (bytes.length > NOTES_TREE_LIMIT) throw new Error("The encrypted Notes index exceeds the size limit.");
  return bytes;
}

export function decodeTree(bytes: Buffer): Map<string, NoteEntry> {
  if (bytes.length > NOTES_TREE_LIMIT) throw invalid();
  const tree: { version: number; entries: NoteEntry[] } = JSON.parse(unseal("notes", "tree", bytes).toString("utf8"));
  if (tree.version !== 1 || !Array.isArray(tree.entries)) throw invalid();
  const entries = new Map<string, NoteEntry>();
  const ids = new Set<string>();
  for (const entry of tree.entries) {
    if (!entry || typeof entry.path !== "string" || !validNotePath(entry.path) ||
        !objectId.test(entry.id) || !objectId.test(entry.version) || ids.has(entry.id) ||
        !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > MAX_HOST_WRITE_BYTES ||
        !Number.isFinite(entry.modified) || !Number.isSafeInteger(entry.mode) ||
        (entry.kind !== "directory" && entry.kind !== "file") ||
        (entry.kind === "file" ? !entry.path.toLowerCase().endsWith(".md") : entry.size !== 0) ||
        entries.has(key(entry.path))) throw invalid();
    ids.add(entry.id);
    entries.set(key(entry.path), entry);
  }
  for (const { path } of entries.values()) {
    if (parent(path) && entries.get(key(parent(path)))?.kind !== "directory") throw invalid();
  }
  return entries;
}

export function readContent(entry: NoteEntry, bytes: Buffer): Buffer {
  const content = unseal("notes", entry.id, bytes);
  if (entry.kind !== "file" || content.length !== entry.size) throw invalid();
  return content;
}

type WorkerRequest = <T>(op: string, args: object) => Promise<T>;
interface NoteArgs {
  path?: string;
  root?: string;
  from?: string;
  to?: string;
  maxBytes?: number;
  expected?: string;
  content?: string;
  appendContent?: string;
  failIfTooLarge?: boolean;
  parents?: boolean;
  maxResults?: number;
  query?: string;
  createOnly?: boolean;
}

function assertPath(root: string, target: string | undefined, allowRoot = false): string {
  if (target === root && allowRoot) return "";
  if (typeof target !== "string") throw new Error("A Notes path is required.");
  const rel = relative(root, target).split(sep).join("/");
  if (!validNotePath(rel) || join(root, rel) !== target || isSecretFile(target) || inGitFolder(target)) {
    throw new Error("That path is not available in Notes.");
  }
  return rel;
}

async function request(root: string, worker: WorkerRequest, op: string, args: NoteArgs) {
  const read = async (id: string) => Buffer.from(await worker<string>("readSealed", { id }), "base64");
  const original = await read("tree");
  const entries = decodeTree(original);
  const get = (name: string) => entries.get(key(name));
  const children = (dir: string) => [...entries.values()].filter(e => key(parent(e.path)) === key(dir));
  const content = async (entry: NoteEntry) => {
    if (entry.kind !== "file") throw new Error("That path is a folder.");
    return readContent(entry, await read(entry.id));
  };
  const check = (name: string, options: Omit<HostWriteOptions, "path" | "grant" | "notesRoot">) => {
    const decision = decideHostWrite({ path: join(root, name), grant: { path: root, mode: "write" }, notesRoot: root, ...options });
    if (decision.outcome === "refuse") throw new Error(decision.reason);
  };
  const touch = (dir: string) => {
    const entry = get(dir);
    if (entry) { entry.version = newId(); entry.modified = Date.now(); }
  };
  const ensureParents = (name: string) => {
    let current = "";
    for (const part of name.split("/").slice(0, -1)) {
      const next = current ? current + "/" + part : part;
      const entry = get(next);
      if (entry && entry.kind !== "directory") throw new Error("A parent path is already a note.");
      if (!entry) {
        if (args.parents === false) throw new Error("Parent folder was not found.");
        check(next, { operation: "mkdir", directory: true });
        entries.set(key(next), newEntry(next, "directory", 0, 0o40700, Date.now()));
        touch(current);
      }
      current = entry?.path ?? next;
    }
    return current ? current + "/" + basename(name) : basename(name);
  };
  const commit = async (blob?: { id: string; bytes: Buffer }, remove?: string) =>
    worker<{ allRemoved: boolean }>("commitSealed", {
      expected: createHash("sha256").update(original).digest("hex"),
      tree: encodeTree(entries.values()).toString("base64"),
      ...(blob ? { blob: { id: blob.id, data: seal("notes", blob.id, blob.bytes).toString("base64") } } : {}),
      ...(remove ? { remove } : {}), clear: op === "clearBuiltinNotes",
    });

  if (op === "clearBuiltinNotes") {
    entries.clear();
    return commit();
  }
  const rel = assertPath(root, op === "rename" ? args.from : op === "search" ? args.root : args.path,
    op === "search" || op === "list");
  const full = join(root, rel);
  const entry = get(rel);
  const directory = entry?.kind === "directory";
  const size = entry?.size ?? 0;
  const mode = entry?.mode ?? 0;
  const snapshot = { path: full, exists: !!entry, mode, size, identity: entry ? identity(entry) : "" };
  const expected = args.expected === undefined ? undefined : JSON.parse(args.expected);
  if (args.expected !== undefined && (!expected || expected.identity !== snapshot.identity ||
      (op === "write" && (expected.path !== full || expected.exists !== !!entry ||
        expected.mode !== mode || expected.size !== size)))) throw changed();

  const limit = Math.min(args.maxBytes && args.maxBytes > 0 ? args.maxBytes : MAX_HOST_WRITE_BYTES, MAX_HOST_WRITE_BYTES);
  const tooLarge = () => new Error(`Note content exceeds the ${Math.round(limit / 1024)} KB limit.`);
  switch (op) {
    case "inspectEntry":
      return { path: full, kind: entry?.kind ?? "missing", mode, size, empty: directory && !children(rel).length,
        ...(entry ? { identity: identity(entry) } : {}) };
    case "inspect": {
      if (directory) throw new Error("A folder already exists at that note path.");
      if (args.appendContent !== undefined) {
        const current = entry ? (await content(entry)).toString("utf8") : "";
        const separator = current.endsWith("\n") ? "\n" : "\n\n";
        const final = current.trim() ? current + separator + args.appendContent : args.appendContent;
        if (Buffer.byteLength(final) > limit) throw tooLarge();
        check(rel, { existingMode: mode, content: final });
      }
      return { ...snapshot, notesRoot: root };
    }
    case "list": {
      if (rel && !directory) throw new Error("Folder was not found.");
      const items = children(rel).map(e => ({
        name: basename(e.path), kind: e.kind === "directory" ? "folder" : "file", size: e.size, modified: e.modified,
      }));
      return { path: full, entries: items.slice(0, 400), truncated: items.length > 400 };
    }
    case "search": {
      const words = String(args.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const hits = [];
      for (const item of entries.values()) {
        if (item.kind !== "file" || (rel && !key(item.path).startsWith(key(rel) + "/"))) continue;
        const path = join(root, item.path);
        assertPath(root, path);
        const name = basename(path).toLowerCase();
        let match = words.every(w => name.includes(w)) ? "name" : "";
        if (!match) {
          const text = (await content(item)).toString("utf8").toLowerCase();
          if (words.every(w => text.includes(w))) match = "content";
        }
        if (match) hits.push({ path, match, size: item.size, modified: item.modified });
        if (hits.length >= (args.maxResults ?? 40)) return { hits, complete: false };
      }
      return { hits, complete: true };
    }
    case "read": {
      if (!entry) throw new Error("Note was not found.");
      if (args.failIfTooLarge && size > limit) throw tooLarge();
      const bytes = await content(entry);
      return { path: full, text: bytes.subarray(0, limit).toString("utf8"), size, truncated: size > limit, modified: entry.modified };
    }
    case "write": {
      if (args.createOnly && entry) throw changed();
      if (directory || !rel.toLowerCase().endsWith(".md")) throw new Error("Only Markdown notes can be saved.");
      const bytes = Buffer.from(args.content ?? "", "utf8");
      if (bytes.length > limit) throw tooLarge();
      check(rel, { existingMode: mode, content: bytes });
      if (entry) await content(entry); // Never silently replace an unreadable note.
      const next = newEntry(entry?.path ?? ensureParents(rel), "file", bytes.length, 0o100644, Date.now());
      entries.set(key(rel), next);
      touch(parent(rel));
      await commit({ id: next.id, bytes }, entry?.id);
      return { path: full, bytes: bytes.length, created: !entry, modified: next.modified, identity: identity(next) };
    }
    case "mkdir": {
      check(rel, { operation: "mkdir", directory: true });
      if (entry && !directory) throw new Error("A file already exists at that path.");
      if (entry) return { path: full, created: false, identity: identity(entry) };
      const folder = newEntry(ensureParents(rel), "directory", 0, 0o40700, Date.now());
      entries.set(key(rel), folder);
      touch(parent(rel));
      await commit();
      return { path: full, created: true, identity: identity(folder) };
    }
    case "remove":
    case "rename": {
      if (!entry) throw new Error("The entry was not found.");
      const operation = op === "remove" ? "delete" : "rename";
      const options = { directory, empty: directory && !children(rel).length, existingMode: mode };
      check(rel, { operation, ...options });
      if (operation === "delete") {
        if (!directory) await content(entry);
        entries.delete(key(rel));
        touch(parent(rel));
        await commit(undefined, directory ? undefined : entry.id);
        return { path: full, folder: directory };
      }
      const dest = assertPath(root, args.to);
      if (!directory && !dest.toLowerCase().endsWith(".md")) throw new Error("Only Markdown notes can be renamed.");
      if (!directory) assertNoteMovePermissions(mode, true);
      check(dest, { operation, ...options, sourcePath: full, content: directory ? undefined : await content(entry) });
      if (key(dest).startsWith(key(rel) + "/")) throw new Error("Cannot move a folder inside itself.");
      if (get(dest) && get(dest) !== entry) throw new Error("An entry already exists at the destination.");
      const path = ensureParents(dest);
      entries.delete(key(rel));
      entries.set(key(dest), { ...entry, path, version: newId() });
      touch(parent(rel));
      touch(parent(dest));
      await commit();
      return { path: join(root, dest) };
    }
    default: throw new Error("Unknown encrypted Notes operation.");
  }
}

// Serialize the read/validate/publish cycle. The worker checks the old tree digest again at publication.
let queue = Promise.resolve();
export function sealedNoteRequest(root: string, worker: WorkerRequest, op: string, args: NoteArgs): Promise<unknown> {
  const next = queue.then(() => request(root, worker, op, args));
  queue = next.then(() => undefined, () => undefined);
  return next;
}
