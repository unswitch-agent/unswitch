// Up to 0.1.22 an upgrade kept the files of private tools as encrypted records until the tools were first used.
// Profiles that never used them again still have those records, so the first use of the volume imports them.
import { createHash } from "node:crypto";
import { chmodSync } from "node:fs";
import { basename, join } from "node:path";
import { ensureFolder, fingerprint, makeFolder, move, present, readOwned, retireTree } from "../store/profile-files.ts";
import { syncPrivateDirectory, writePrivateChunks } from "../store/private.ts";
import { decryptRecord } from "../store/sealed.ts";

type Item = { path: string[]; file?: { chunks: string[]; hash: string; mode: number } };
type Manifest = { items: Item[] };
const conflict = () => new Error("Private tool data changed. Both copies have been preserved.");

function* readFile(base: string, key: Buffer, file: NonNullable<Item["file"]>) {
  const hash = createHash("sha256");
  for (const id of file.chunks) {
    if (!/^[0-9a-f]{32}$/.test(id)) throw conflict();
    const data = decryptRecord(key, "child-file", id, readOwned(join(base, id)));
    hash.update(data);
    yield data;
  }
  if (hash.digest("hex") !== file.hash) throw conflict();
}

function load(dir: string, key: Buffer): Manifest {
  ensureFolder(dir);
  const raw = decryptRecord(key, "child-files", "inventory", readOwned(join(dir, "manifest")));
  const result: Manifest = JSON.parse(raw.toString());
  for (const { path } of result.items) {
    if (path.length === 0 || path.some(n => !n || n === "." || n === ".." || basename(n) !== n)) throw conflict();
  }
  return result;
}

export function importChildFiles(point: string, base: string, key: Buffer) {
  const pending = join(base, "pending");
  if (!present(pending)) return;
  const manifest = load(pending, key);
  for (const { path, file } of manifest.items) {
    const target = join(point, ...path);
    if (!file) {
      if (!present(target)) makeFolder(target);
      if (ensureFolder(target).dev !== ensureFolder(point).dev) throw conflict();
      continue;
    }
    if (!present(target)) writePrivateChunks(target, readFile(pending, key, file), { exclusive: true });
    if (fingerprint(target, ensureFolder(point).dev).hash !== file.hash) throw conflict();
    chmodSync(target, file.mode);
  }
  syncPrivateDirectory(point);
}

export function finishChildFiles(base: string) {
  const pending = join(base, "pending");
  const retired = join(base, "imported");
  if (present(pending)) move(pending, retired);
  if (present(retired)) retireTree(retired);
}
