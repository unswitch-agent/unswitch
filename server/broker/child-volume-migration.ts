// A detached, authenticated snapshot bridges legacy directories to first use of
// the new encrypted mount. No private plaintext staging area or CLI is needed.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ensureFolder, fingerprint, makeFolder, matches, move, present, readOwned, retireTree, type Fingerprint } from "../store/profile-files.ts";
import { syncPrivateDirectory, writePrivateChunks, writePrivateExclusive } from "../store/private.ts";
import { decryptRecord, encryptRecord } from "../store/sealed.ts";

type Item = { path: string[]; file?: { chunks: string[]; hash: string; mode: number } };
type Manifest = { source: Fingerprint; items: Item[] };
const conflict = () => new Error("Private tool data changed. Both copies have been preserved.");
const knownWork = /^(?:claude(?:-config|-tmp)?|agent-(?:desktop|tmp)|observer-(?:code|tmp)|(?:tls|ad|turn|vm|browser)-[a-zA-Z0-9_.-]+)$/;
const CHUNK = 1024 * 1024;

function capture(path: string, dest: string, key: Buffer) {
  const chunks: string[] = [];
  const hash = createHash("sha256");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) throw conflict();
    const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(stat.size, CHUNK)));
    for (;;) {
      const length = readSync(fd, buffer, 0, buffer.length, null);
      if (!length) break;
      const data = buffer.subarray(0, length);
      const id = randomBytes(16).toString("hex");
      writePrivateExclusive(join(dest, id), encryptRecord(key, "child-file", id, data));
      hash.update(data);
      chunks.push(id);
    }
    return { chunks, hash: hash.digest("hex"), mode: stat.mode & 0o700 };
  } finally { closeSync(fd); }
}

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

export function stageChildFiles(source: string, retired: string, base: string, key: Buffer, signal: boolean) {
  const pending = join(base, "pending");
  const exists = present(source) && (signal || readdirSync(source).length > 0);
  if (!exists && !present(retired) && !present(pending)) return;
  if (!present(pending)) {
    if (!exists || present(retired)) throw conflict();
    const identity = fingerprint(source, ensureFolder(dirname(source)).dev);
    const staging = makeFolder(join(base, "staging-" + randomBytes(16).toString("hex")));
    const items: Item[] = [];
    function save(dir: string, path: string[]) {
      const stat = lstatSync(dir);
      if (stat.dev !== ensureFolder(dirname(source)).dev || stat.isSymbolicLink()) throw conflict();
      if (stat.isDirectory()) {
        if (path.length) items.push({ path });
        for (const name of readdirSync(dir)) {
          if (!path.length && !knownWork.test(name)) throw conflict();
          save(join(dir, name), [...path, name]);
        }
      } else {
        const file = capture(dir, staging, key);
        if (fingerprint(dir, stat.dev).hash !== file.hash) throw conflict();
        items.push({ path, file });
      }
    }
    save(source, signal ? ["device"] : []);
    const manifest: Manifest = { source: identity, items };
    const encoded = Buffer.from(JSON.stringify(manifest));
    writePrivateExclusive(join(staging, "manifest"), encryptRecord(key, "child-files", "inventory", encoded));
    if (JSON.stringify(load(staging, key)) !== encoded.toString()) throw conflict();
    move(staging, pending);
  }
  const saved = load(pending, key);
  for (const item of saved.items) {
    if (item.file) for (const chunk of readFile(pending, key, item.file)) chunk.fill(0);
  }
  if (exists) {
    matches(source, saved.source, true);
    move(source, retired);
  }
  if (present(retired)) {
    const info = ensureFolder(retired);
    if (info.dev + "/" + info.ino !== saved.source.identity) throw conflict();
    retireTree(retired);
    syncPrivateDirectory(dirname(retired));
  }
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
