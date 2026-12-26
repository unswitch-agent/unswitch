// Checks the literal built-in directory. Never take a provider setting, grant or user-supplied Notes path.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { join } from "node:path";
import { SEAL_OVERHEAD } from "../store/sealed.ts";
import { decodeTree, NOTES_TREE_LIMIT, readContent } from "./sealed.ts";

const unsafe = () => new Error("Built-in Notes contains an unsafe or unsupported entry. Original files have been preserved.");
const changed = () => new Error("Built-in Notes changed while they were checked. Stop all writers and retry.");

function sameEntry(a: Stats, b: Stats) {
  if (a.dev !== b.dev || a.ino !== b.ino || a.ctimeMs !== b.ctimeMs || a.size !== b.size || a.mode !== b.mode) throw changed();
}

function readFile(file: string, device: number, limit: number) {
  const expected = lstatSync(file);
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
  return { root, device };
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
