// Host-only key management. The address of a slot never depends on the
// installation path or release. Existing slots are only ever read.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { constants, fstatSync, openSync, closeSync, readFileSync, existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { BRAND, envName } from "../../shared/brand.ts";
import {
  keyringCoordinates,
  resolveMasterKey,
  selectKeyringDriver,
  type KeyringDriver,
  type ResolvedMasterKey,
} from "./keyring/index.ts";
import { decryptRecord, encryptRecord, subkey } from "./sealed.ts";

export interface ProfileHeader {
  format: 2;
  store: string;
  slot: string;
  device: string;
  recovery: string;
}
export interface KeySource {
  open: (slot: string, create: boolean) => Promise<ResolvedMasterKey>;
  legacy: () => ResolvedMasterKey | null;
}
export type RecoveryPrompt = (offer: string | null, bytes: number) => Promise<string>;
export const storageId = () => randomBytes(16).toString("hex");

export function readHeader(raw: string): ProfileHeader {
  const h = JSON.parse(raw) as ProfileHeader;
  if (
    h?.format !== 2 ||
    ![h.store, h.slot].every((s) => typeof s === "string" && /^[a-f0-9]{32}$/.test(s)) ||
    ![h.device, h.recovery].every((s) => typeof s === "string" && /^[a-zA-Z0-9+/]{112}$/.test(s))
  ) {
    throw new Error("Unrecognized encrypted profile header. Use a compatible release or recover from backup.");
  }
  return h;
}
export function recoverySecret(input: string) {
  const value = input.replace(/[\s-]/g, "");
  if (!/^[0-9a-fA-F]{64}$/.test(value)) throw new Error("Expected a 256-bit Unswitch recovery code.");
  return Buffer.from(value, "hex");
}

export function readRecoveryFile(file: string, dataDir: string) {
  const install = process.env[envName("HOME")] || join(homedir(), ".local", "lib", BRAND.id);
  const forbidden = [dataDir, install].map((d) => (existsSync(d) ? realpathSync(d) : resolve(d)));
  const source = realpathSync(file);
  if (forbidden.some((d) => source.startsWith(resolve(d) + sep)))
    throw new Error("Keep the recovery code outside Unswitch storage.");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const s = fstatSync(fd);
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      s.size > 256 ||
      (process.platform !== "win32" && (s.mode & 0o077) !== 0) ||
      (process.getuid && s.uid !== process.getuid() && s.uid !== 0)
    )
      throw new Error("Use an owner-only recovery file.");
    return recoverySecret(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

export function openRoot(header: ProfileHeader, kind: "device" | "recovery", key: Buffer) {
  const id = kind === "device" ? header.store + "/" + header.slot : header.store;
  const root = decryptRecord(key, kind, id, Buffer.from(header[kind], "base64"));
  if (root.length !== 32) throw new Error("Invalid store key.");
  return root;
}

export function wrapRoot(store: string, slot: string, root: Buffer, device: Buffer, recovery: Buffer): ProfileHeader {
  if (timingSafeEqual(device, recovery)) throw new Error("The recovery code must be independent of the device key.");
  const header: ProfileHeader = {
    format: 2,
    store,
    slot,
    device: encryptRecord(device, "device", store + "/" + slot, root).toString("base64"),
    recovery: encryptRecord(recovery, "recovery", store, root).toString("base64"),
  };
  if (!openRoot(header, "device", device).equals(root) || !openRoot(header, "recovery", recovery).equals(root)) {
    throw new Error("Could not verify encryption key slots.");
  }
  return header;
}

export function vaultKey(root: Buffer, device: ResolvedMasterKey): ResolvedMasterKey {
  return { key: subkey(root, "vault"), status: device.status };
}

export function platformKeys(
  dir: string,
  options: {
    stdinKey?: Buffer | null;
    driver?: KeyringDriver | null;
    windowsSlot?: KeySource["open"];
    previousDir?: string;
  } = {},
): KeySource {
  const driver = options.driver === undefined ? selectKeyringDriver() : options.driver;
  const external =
    options.stdinKey ||
    process.env[envName("MASTER_KEY")] ||
    process.env[envName("MASTER_KEY_FILE")] ||
    (process.env.CREDENTIALS_DIRECTORY && existsSync(join(process.env.CREDENTIALS_DIRECTORY, "master-key")))
      ? resolveMasterKey(dir, {
          stdinKey: options.stdinKey,
          stdinSource: options.windowsSlot ? "windows-dpapi" : "headless",
          driver: null,
          readOnly: true,
        })
      : null;
  return {
    legacy() {
      if (external) return external;
      if (options.windowsSlot) return null;
      const { service, account } = keyringCoordinates(options.previousDir ?? dir);
      const found = driver?.loadKey(service, account, dir);
      if (found?.status === "error") throw new Error("Unable to read the original key store. Unlock it and retry.");
      if (!driver || found?.status !== "ok") return null;
      return { key: Buffer.from(found.key, "hex"), status: { backend: driver.backend, detail: driver.label } };
    },
    async open(slot, create) {
      if (!/^[a-f0-9]{32}$/.test(slot)) throw new Error("Invalid device slot.");
      if (options.windowsSlot) return options.windowsSlot(slot, create);
      if (external) return external;
      if (!driver) throw new Error("Unlock the system key store or supply your existing headless master key.");
      const service = BRAND.bundleId + ".storage.v2";
      const account = "device-" + slot;
      const loaded = driver.loadKey(service, account, dir);
      const status = { backend: driver.backend, detail: "Encrypted using " + driver.label + "." };
      if (loaded.status === "ok" && !create) return { key: Buffer.from(loaded.key, "hex"), status };
      if (!create || loaded.status !== "not-found")
        throw new Error("The device key is unavailable. Unlock the key store or use recovery.");
      const hex = randomBytes(32).toString("hex");
      if (!driver.saveKey(service, account, hex, dir, { overwrite: false }))
        throw new Error("Could not add a new device key.");
      const saved = driver.loadKey(service, account, dir);
      if (saved.status !== "ok" || saved.key !== hex) throw new Error("Could not verify the new device key.");
      return { key: Buffer.from(hex, "hex"), status };
    },
  };
}
