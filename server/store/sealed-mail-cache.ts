// What the Inbox page keeps of each account, so it is there at once after a restart: one encrypted file with its lists, and
// more of them with the mail that is kept to be read and searched here, see kept-mail.ts. They are next to the other caches
// in `memory-index/`: never in a backup or an export, and never written while the profile has no key.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { privateDir, scrubLogMessage, writePrivate } from "./private.ts";
import { isSealed, seal, unseal } from "./sealed.ts";

const DOMAIN = "mail-cache", FILE = /^(mail-[a-f0-9]{64})(?:-([a-z0-9-]+))?\.enc(?:\.tmp-.*)?$/;
const folderOf = (root: string) => join(root, "memory-index");
const stemOf = (account: string) => `mail-${createHash("sha256").update(account).digest("hex")}`;
const nameOf = (account: string, part?: string) => `${stemOf(account)}${part ? "-" + part : ""}.enc`;

const missing = (err: unknown) => err instanceof Error && "code" in err && err.code === "ENOENT";
const warn = (what: string, err: unknown) => console.warn(`[mail-cache] ${what}:`, scrubLogMessage(err));

/** Nothing when there is no copy, or when it can't be trusted. It can always be read from the account again. */
export function loadMailPart(root: string, account: string, part?: string): Buffer | undefined {
  if (!isSealed()) return;
  const name = nameOf(account, part), file = join(folderOf(root), name);
  try {
    return unseal(DOMAIN, name, readFileSync(file));
  } catch (err) {
    if (missing(err)) return;
    warn("discarding an unreadable copy", err);
    rmSync(file, { force: true });
  }
}

/** Says whether it is on the disk now. */
export function saveMailPart(root: string, account: string, data: Buffer, part?: string): boolean {
  if (!isSealed()) return false;
  const name = nameOf(account, part);
  try {
    writePrivate(join(privateDir(folderOf(root)), name), seal(DOMAIN, name, data));
    return true;
  } catch (err) { warn("could not keep a copy", err); return false; }
}

export function loadMailCache(root: string, account: string): unknown {
  const data = loadMailPart(root, account);
  if (!data) return;
  try { return JSON.parse(data.toString("utf8")) as unknown; } catch (err) { warn("discarding an unreadable copy", err); }
}
export const saveMailCache = (root: string, account: string, value: object) => saveMailPart(root, account, Buffer.from(JSON.stringify(value), "utf8"));

/** Deletes every file that `goes` says something about: the account it is of, and which part of its mail. */
function remove(root: string, goes: (stem: string, part?: string) => boolean): void {
  let names: string[];
  try { names = readdirSync(folderOf(root)); } catch (err) {
    if (!missing(err)) warn("could not look for old copies", err);
    return;
  }
  for (const name of names) {
    const [, stem, part] = FILE.exec(name) ?? [];
    if (stem && goes(stem, part)) rmSync(join(folderOf(root), name), { force: true });
  }
}
/** Deletes every copy but those of the accounts that are still shown. */
export function keepMailCaches(root: string, accounts: readonly string[]): void {
  const kept = new Set(accounts.map(stemOf));
  remove(root, stem => !kept.has(stem));
}
/** Deletes the parts of one account's mail that nothing refers to any more. Its lists stay. */
export function keepMailParts(root: string, account: string, parts: ReadonlySet<string>): void {
  const own = stemOf(account);
  remove(root, (stem, part) => stem === own && part !== undefined && !parts.has(part));
}
export const removeMailPart = (root: string, account: string, part: string) => rmSync(join(folderOf(root), nameOf(account, part)), { force: true });
