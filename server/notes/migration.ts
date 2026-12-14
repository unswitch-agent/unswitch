// Offline migration is limited to the literal built-in directory. Never take a
// provider setting, grant or user-supplied Notes path as a migration source.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { isSecretFile, MAX_HOST_WRITE_BYTES, norm } from "../files/rules.mjs";
import { brokerDirectory, writePrivateExclusive } from "../store/private.ts";
import { seal, SEAL_OVERHEAD } from "../store/sealed.ts";
import { decodeTree, encodeTree, newEntry, NOTES_TREE_LIMIT, readContent, validNotePath, type NoteEntry } from "./sealed.ts";

const unsafe = () => new Error("Built-in Notes contains an unsafe or unsupported entry. Original files have been preserved.");
const changed = () => new Error("Built-in Notes changed during migration. Stop all writers and retry.");

function sameEntry(a: Stats, b: Stats) {
  if (a.dev !== b.dev || a.ino !== b.ino || a.ctimeMs !== b.ctimeMs || a.size !== b.size || a.mode !== b.mode) throw changed();
}

function readFile(file: string, device: number, limit: number, expected = lstatSync(file)) {
  if (!expected.isFile() || expected.dev !== device || expected.nlink !== 1 || expected.size > limit ||
      realpathSync.native(file) !== file) throw unsafe();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    sameEntry(expected, fstatSync(fd));
    const bytes = readFileSync(fd);
    sameEntry(expected, fstatSync(fd));
    sameEntry(expected, lstatSync(file));
    if (bytes.length !== expected.size) throw changed();
    return bytes;
  } finally { closeSync(fd); }
}

function checkedRoot(dataDir: string) {
  const base = realpathSync.native(dataDir);
  const device = lstatSync(base).dev;
  const root = join(base, "notes");
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (st && (!st.isDirectory() || st.dev !== device || realpathSync.native(root) !== root)) throw unsafe();
  return { root, device, st };
}

export function verifyBuiltInNotes(dataDir: string): void {
  const { root, device } = checkedRoot(dataDir);
  const entries = decodeTree(readFile(join(root, "tree.enc"), device, NOTES_TREE_LIMIT));
  for (const entry of entries.values()) {
    if (entry.kind === "file") {
      readContent(entry, readFile(join(root, entry.id + ".enc"), device, entry.size + SEAL_OVERHEAD));
    }
  }
}

/** Requires a private, empty staging tree and the migration's runtime key. The caller owns cutover and cleanup. */
export function migrateBuiltInNotes(sourceDataDir: string, stagingDataDir: string): void {
  const source = checkedRoot(sourceDataDir);
  const target = checkedRoot(stagingDataDir);
  if (source.root === target.root || (target.st && readdirSync(target.root).length)) throw unsafe();
  const entries = new Map<string, NoteEntry>();
  const stats = new Map<string, Stats>();
  const visit = (dir: string, base: string, before: Stats) => {
    if (!before.isDirectory() || before.dev !== source.device || realpathSync.native(dir) !== dir) throw unsafe();
    const names = readdirSync(dir, { encoding: "buffer" });
    for (const bytes of names) {
      const name = bytes.toString("utf8");
      const path = base ? base + "/" + name : name;
      const full = join(dir, name);
      if (!bytes.equals(Buffer.from(name)) || !validNotePath(path) || entries.has(norm(path)) || isSecretFile(full)) throw unsafe();
      const st = lstatSync(full);
      if (st.dev !== source.device || (!st.isDirectory() && (!st.isFile() || st.nlink !== 1 ||
          !path.toLowerCase().endsWith(".md") || st.size > MAX_HOST_WRITE_BYTES))) throw unsafe();
      const entry = newEntry(path, st.isDirectory() ? "directory" : "file", st.isFile() ? st.size : 0, st.mode, st.mtimeMs);
      entries.set(norm(path), entry);
      stats.set(path, st);
      if (st.isDirectory()) visit(full, path, st);
    }
    sameEntry(before, lstatSync(dir));
  };
  if (source.st) {
    let dir = source.root;
    while (true) {
      if (lstatSync(join(dir, ".obsidian"), { throwIfNoEntry: false })) throw unsafe();
      if (dirname(dir) === dir) break;
      dir = dirname(dir);
    }
    visit(source.root, "", source.st);
  }

  const tree = encodeTree(entries.values());
  brokerDirectory(target.root);
  for (const entry of entries.values()) {
    if (entry.kind !== "file") continue;
    const content = readFile(join(source.root, entry.path), source.device, MAX_HOST_WRITE_BYTES, stats.get(entry.path));
    const output = join(target.root, entry.id + ".enc");
    writePrivateExclusive(output, seal("notes", entry.id, content));
    if (!readContent(entry, readFile(output, target.device, content.length + SEAL_OVERHEAD)).equals(content)) throw changed();
  }
  const file = join(target.root, "tree.enc");
  writePrivateExclusive(file, tree);
  const saved = decodeTree(readFile(file, target.device, NOTES_TREE_LIMIT));
  if (JSON.stringify([...saved.values()]) !== JSON.stringify([...entries.values()])) throw changed();
  if (source.st) sameEntry(source.st, lstatSync(source.root));
  for (const [path, stat] of stats) sameEntry(stat, lstatSync(join(source.root, path)));
}
