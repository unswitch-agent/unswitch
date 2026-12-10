// The smoke harness loads this fixture from the checkout, never from an installed
// application's resources. Substituting only the OS keyring keeps vault encryption,
// pairing and the real broker startup path under test without changing a login keychain.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const { macosKeyringDriver } = await import(pathToFileURL(path.resolve("server/store/keyring/macos.ts")).href);
const storeFile = process.env.UNSWITCH_SMOKE_KEYRING_FILE || "";
const readEntries = () => {
  if (!storeFile) return null;
  try { return new Map(Object.entries(JSON.parse(fs.readFileSync(storeFile, "utf8")))); } catch { return new Map(); }
};
const entries = readEntries() ?? new Map();
const persist = () => {
  if (storeFile) fs.writeFileSync(storeFile, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
};
Object.assign(macosKeyringDriver, {
  available: () => true,
  loadKey(service, account) {
    const current = readEntries() ?? entries;
    const key = current.get(service + ":" + account);
    return key ? { status: "ok", key } : { status: "not-found" };
  },
  saveKey(service, account, key, _dir, options) {
    const id = service + ":" + account;
    if (entries.has(id) && !options?.overwrite) return false;
    entries.set(id, key);
    persist();
    return true;
  },
  deleteKey(service, account) { entries.delete(service + ":" + account); persist(); },
});
