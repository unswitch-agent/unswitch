// What someone sent from elsewhere on this computer: files and folders from the file manager, selected text, links, or a part
// of the screen.
//
// Only the launcher can offer them: it signs the message with the secret of this start, which neither a page nor the
// runtime knows. Every location is checked here, by its name and again by where it really leads. What the page gets is an ID.
// It works once, for a minute, in a paired window on this computer, and leads to copies of these things and nothing else.
// Text and pictures are kept in memory only.

import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { MAX_CONNECTOR_FILE_BYTES } from "../../shared/connector-files.ts";
import { type Handed, type HandedFile, handedText, isHandedId, type LeftOut, MAX_HANDED, MAX_HANDED_BYTES, MAX_LEFT_NAMED, webLinks } from "../../shared/handed-files.ts";
import { isRecord } from "../../shared/record.ts";
import { isSkillId } from "../../shared/saved-skills.ts";
import { fromWindowsPath, toWindowsPath } from "../../shared/windows-paths.ts";
import { hasUnsafePathChars, inGitFolder, isAlwaysDenied, isSecretFile, isWindowsInternal, unshareable } from "../files/paths.ts";
import { bringMacFile } from "./mac-ui.ts";
import type { WinHostBridge } from "./win-host-bridge.ts";

/** For the window to open and ask. */
const WAIT_MS = 60_000;
/** For that window to fetch every file. */
const FETCH_MS = 10 * 60_000;
const MAX_WAITING = 8;
/** One reply, well below what fits in a message between the two processes. */
export const HANDED_PART_BYTES = 4 * 1024 ** 2;

/** What a location is. `id` changes when another file takes its place. `online` is a file whose contents are not on this disk yet. */
export interface Seen { path: string; folder: boolean; file: boolean; bytes: number; id: string; closed?: boolean; online?: boolean }
export interface HandedSource {
  /** Whether this place is private, judged by its name before the disk is asked, and again for where it really leads. */
  closed(location: string): boolean;
  /** Follows links to the real location. Fails when there is nothing. */
  look(location: string): Promise<Seen>;
  /** Waits until a file that was `online` is here. */
  bring?(seen: Seen, signal: AbortSignal): Promise<void>;
  /** At most `length` bytes of the file that was seen. */
  read(seen: Seen, offset: number, length: number): Promise<Buffer>;
}

const identity = (info: { dev: number; ino: number; size: number; mtimeMs: number }) => [info.dev, info.ino, info.size, info.mtimeMs].join(":");

const isPrivate = (location: string) => isAlwaysDenied(location) || isSecretFile(location) || inGitFolder(location);

const disk: HandedSource = {
  closed: isPrivate,
  async look(location) {
    const real = await realpath(location), info = await stat(real);
    // A file without any blocks is online only, or so small that asking for it takes no time.
    const online = process.platform === "darwin" && info.isFile() && info.size > 0 && info.blocks === 0;
    return { path: real, folder: info.isDirectory(), file: info.isFile(), bytes: info.size, id: identity(info), ...(online ? { online } : {}) };
  },
  bring: (seen, signal) => bringMacFile(seen.path, signal),
  async read(seen, offset, length) {
    // Never follows a link that was put in its place, and never waits for a pipe.
    const handle = await open(seen.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || identity(info) !== seen.id) throw new Error("This file changed while it was being read.");
      const part = Buffer.alloc(Math.max(0, Math.min(length, info.size - offset)));
      const { bytesRead } = await handle.read(part, 0, part.length, offset);
      return part.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  },
};

/**
 * On Windows this process has no drives, so the launcher looks and reads. It answers only for what was picked in the menu
 * a moment ago, and it knows where Windows really keeps its own files. Locations are in the form of `shared/windows-paths.ts`.
 */
export function windowsSource(launcher: Pick<WinHostBridge, "seeHandedFile" | "readHandedFile">): HandedSource {
  const outside = (location: string): string => {
    const windowsPath = toWindowsPath(fromWindowsPath(location) ?? location);
    if (!windowsPath) throw new Error("This is not on a drive of this computer.");
    return windowsPath;
  };
  return {
    closed: location => {
      const at = fromWindowsPath(location) ?? location, windowsPath = toWindowsPath(at);
      return windowsPath !== null && (isPrivate(at) || isWindowsInternal(windowsPath));
    },
    async look(location) {
      const { path: real, ...seen } = await launcher.seeHandedFile(outside(location)), at = fromWindowsPath(real);
      if (!at) throw new Error("This is not on a drive of this computer.");
      return { ...seen, path: at };
    },
    read: (seen, offset, length) => launcher.readHandedFile(outside(seen.path), seen.id, offset, length),
  };
}

/** Hands out a picture of the screen once. The launcher took it a moment ago and gave it this ID. */
export type TakePicture = (id: string) => Promise<Buffer | undefined>;

const PNG = Buffer.from("89504e470d0a1a0a", "hex");

/** The launcher leaves a picture in this private folder. It is gone from the disk before anything is done with it. */
export function picturesIn(folder: string): TakePicture {
  return async id => {
    const file = path.join(folder, `${id}.png`);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
    if (!handle) return;
    try {
      await rm(file);
      const info = await handle.stat();
      return info.isFile() && info.size <= MAX_CONNECTOR_FILE_BYTES ? await handle.readFile() : undefined;
    } finally {
      await handle.close();
    }
  };
}

/** On Windows the launcher keeps the picture in its own memory, and this process has no drive to find it on. */
export function windowsPictures(launcher: Pick<WinHostBridge, "readHandedPicture">): TakePicture {
  return async id => {
    const parts: Buffer[] = [];
    for (let got = 0, bytes = 1; got < bytes;) {
      const next = await launcher.readHandedPicture(id, got, HANDED_PART_BYTES).catch(() => undefined);
      if (!next?.part.length || next.bytes > MAX_CONNECTOR_FILE_BYTES) return;
      parts.push(next.part);
      got += next.part.length;
      bytes = next.bytes;
    }
    return Buffer.concat(parts);
  };
}

/** Something that was never a file of the person's, and is only kept here. */
interface Loose { from: NonNullable<HandedFile["from"]>; data: Buffer }

interface Batch { until: number; owner?: string; loose: Loose[]; links: string[]; cut?: true; seen: Seen[]; folders: { name: string; path: string }[]; left: Handed["left"]; more: number; skill?: string; choose?: true }

export class HandedFiles {
  private readonly batches = new Map<string, Batch>();

  constructor(private readonly source: HandedSource = disk, private readonly now: () => number = Date.now, private readonly takePicture?: TakePicture) {}

  private live(id: string): Batch | undefined {
    for (const [key, batch] of this.batches) if (batch.until <= this.now()) this.batches.delete(key);
    return this.batches.get(id);
  }

  /** What the launcher sent, once its signature is checked. Returns the ID, or nothing when there is nothing to take. */
  async offer(body: string): Promise<string | undefined> {
    let raw: unknown;
    try { raw = JSON.parse(body); } catch { return; }
    if (!isRecord(raw) || raw.skill !== undefined && !isSkillId(raw.skill)) return;
    const asked = Array.isArray(raw.paths) ? [...new Set(raw.paths.filter(item => typeof item === "string" && item !== ""))] as string[] : [];
    const selected = handedText(raw.text), alone = selected && !/\s/.test(selected.text.trim()) ? webLinks([selected.text]) : [];
    // An address that was selected as text is a link as well.
    const text = alone.length ? undefined : selected, links = webLinks([...(Array.isArray(raw.links) ? raw.links : []), ...alone]);
    const picture = isHandedId(raw.picture) ? await this.takePicture?.(raw.picture) : undefined;
    const loose: Loose[] = [
      ...(text ? [{ from: "selection" as const, data: Buffer.from(text.text) }] : []),
      ...(picture?.subarray(0, PNG.length).equals(PNG) ? [{ from: "screen" as const, data: picture }] : []),
    ];
    // A skill that was picked in a menu, or the list of them, can also start with nothing at all.
    if (!asked.length && !loose.length && !links.length && raw.skill === undefined && raw.choose !== true) return;
    const batch: Batch = { until: 0, loose, links, ...(text && (text.cut || raw.cut === true) ? { cut: true as const } : {}), seen: [], folders: [], left: [], more: Number.isSafeInteger(raw.more) ? Math.max(0, Number(raw.more)) : 0, ...(isSkillId(raw.skill) ? { skill: raw.skill } : {}), ...(raw.choose === true ? { choose: true as const } : {}) };
    let bytes = loose.reduce((sum, item) => sum + item.data.length, 0);
    for (const location of asked) {
      const name = location.split(/[\\/]/).filter(Boolean).at(-1) ?? location;
      const leave = (why: LeftOut) => { batch.left.push({ name: hasUnsafePathChars(name) ? "?" : name.slice(0, 255), why }); };
      if (loose.length + batch.seen.length + batch.folders.length >= MAX_HANDED) { if (batch.left.length < MAX_LEFT_NAMED) leave("many"); else batch.more++; continue; }
      if (hasUnsafePathChars(location) || this.source.closed(location)) { leave("private"); continue; }
      const seen = await this.source.look(location).catch(() => undefined);
      if (!seen) leave("missing");
      else if (hasUnsafePathChars(seen.path) || seen.closed || this.source.closed(seen.path)) leave("private");
      else if (seen.folder) {
        if (unshareable(seen.path)) leave("folder");
        else batch.folders.push({ name, path: seen.path });
      } else if (!seen.file) leave("kind");
      else if (seen.bytes > MAX_CONNECTOR_FILE_BYTES) leave("large");
      else if (bytes + seen.bytes > MAX_HANDED_BYTES) leave("many");
      else { bytes += seen.bytes; batch.seen.push(seen); }
    }
    this.live("");
    while (this.batches.size >= MAX_WAITING) this.batches.delete(this.batches.keys().next().value!);
    const id = randomBytes(16).toString("hex");
    batch.until = this.now() + WAIT_MS;
    this.batches.set(id, batch);
    return id;
  }

  /** The first window that asks gets them, and no other. */
  take(id: unknown, session: unknown): Omit<Handed, "folders"> & { folders: { name: string; path: string }[] } | undefined {
    const batch = isHandedId(id) && typeof session === "string" && session ? this.live(id) : undefined;
    if (!batch || batch.owner !== undefined) return;
    batch.owner = String(session);
    batch.until = this.now() + FETCH_MS;
    return {
      files: [
        ...batch.loose.map(({ from, data }, index) => ({ index, name: "", bytes: data.length, from })),
        ...batch.seen.map((seen, at) => ({ index: batch.loose.length + at, name: path.basename(seen.path), bytes: seen.bytes })),
      ],
      folders: batch.folders, left: batch.left, ...(batch.links.length ? { links: batch.links } : {}), ...(batch.cut ? { cut: true as const } : {}), ...(batch.more ? { more: batch.more } : {}), ...(batch.skill ? { skill: batch.skill } : {}), ...(batch.choose ? { choose: true as const } : {}),
    };
  }

  /** The next part of a file, for the window that took it. `signal` ends the wait for a file that is online only. */
  async read(id: unknown, session: unknown, index: unknown, offset: unknown, signal?: AbortSignal): Promise<Buffer> {
    const batch = isHandedId(id) ? this.live(id) : undefined, at = Number(offset);
    const mine = batch && batch.owner !== undefined && batch.owner === session ? batch : undefined, place = Number(index);
    const loose = mine?.loose[place], seen = mine?.seen[place - mine.loose.length];
    if (!loose && !seen || !Number.isSafeInteger(at) || at < 0) throw new Error("This file is not here anymore.");
    if (loose) return loose.data.subarray(at, at + HANDED_PART_BYTES);
    if (!seen) throw new Error("This file is not here anymore.");
    if (seen.online) {
      const enough = AbortSignal.timeout(FETCH_MS);
      await this.source.bring?.(seen, signal ? AbortSignal.any([signal, enough]) : enough);
      // Its contents arrived, which is a change. It has to be the same place and size as before.
      const here = await this.source.look(seen.path);
      if (here.path !== seen.path || !here.file || here.bytes !== seen.bytes) throw new Error("This file changed while it was being read.");
      Object.assign(seen, { id: here.id, online: false });
    }
    return this.source.read(seen, at, HANDED_PART_BYTES);
  }

  clear(): void { this.batches.clear(); }
}
