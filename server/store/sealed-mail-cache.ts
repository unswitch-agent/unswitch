// What the Inbox page keeps of each account, so it is there at once after a restart. One encrypted file for each account, next
// to the other caches in `memory-index/`: never in a backup or an export, and never written while the profile has no key.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { privateDir, scrubLogMessage, writePrivate } from "./private.ts";
import { isSealed, seal, unseal } from "./sealed.ts";

const DOMAIN = "mail-cache", FILE = /^mail-[a-f0-9]{64}\.enc(?:\.tmp-.*)?$/;
const folderOf = (root: string) => join(root, "memory-index");
const nameOf = (account: string) => `mail-${createHash("sha256").update(account).digest("hex")}.enc`;

const missing = (err: unknown) => err instanceof Error && "code" in err && err.code === "ENOENT";
const warn = (what: string, err: unknown) => console.warn(`[mail-cache] ${what}:`, scrubLogMessage(err));

/** Nothing when there is no copy, or when it can't be trusted. It can always be read from the account again. */
export function loadMailCache(root: string, account: string): unknown {
  if (!isSealed()) return;
  const name = nameOf(account), file = join(folderOf(root), name);
  try {
    return JSON.parse(unseal(DOMAIN, name, readFileSync(file)).toString("utf8")) as unknown;
  } catch (err) {
    if (missing(err)) return;
    warn("discarding an unreadable copy", err);
    rmSync(file, { force: true });
  }
}

export function saveMailCache(root: string, account: string, value: object): void {
  if (!isSealed()) return;
  const name = nameOf(account);
  try {
    writePrivate(join(privateDir(folderOf(root)), name), seal(DOMAIN, name, Buffer.from(JSON.stringify(value), "utf8")));
  } catch (err) { warn("could not keep a copy", err); }
}

/** Deletes every copy but those of the accounts that are still shown. */
export function keepMailCaches(root: string, accounts: readonly string[]): void {
  const kept = new Set(accounts.map(nameOf));
  let names: string[];
  try { names = readdirSync(folderOf(root)); } catch (err) {
    if (!missing(err)) warn("could not look for old copies", err);
    return;
  }
  for (const name of names) if (FILE.test(name) && !kept.has(name)) rmSync(join(folderOf(root), name), { force: true });
}
