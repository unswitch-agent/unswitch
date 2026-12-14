// Cross-platform envelope encryption & OS master-key manager for Unswitch's secret vault.
//
// Resolution order for the 256-bit AES-GCM master key (KEK):
//   1. `UNSWITCH_MASTER_KEY` environment variable (64 hex chars — headless Linux/systemd/Docker).
//   2. Native OS secret store: macOS Keychain, Linux Secret Service (`secret-tool`), or Windows DPAPI.
//   3. Isolated test-only file fallback (`file-fallback`) when explicitly requested in tests.
//
// Fail-closed guarantee: if `<DATA_DIR>/broker-private/vault.enc` already exists and the OS keyring returns an
// error or does not have the key (and no fallback key exists), we NEVER generate a replacement
// key or overwrite the existing Keychain item / vault.enc.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { BRAND, envName } from "../../../shared/brand.ts";
import { privateDir, writePrivate } from "../private.ts";
import { vaultDir, vaultFile } from "../vault-paths.ts";
import { linuxKeyringDriver } from "./linux.ts";
import { macosKeyringDriver } from "./macos.ts";
import type { KeyringDriver, KeyringStatus } from "./types.ts";
import { windowsKeyringDriver } from "./windows.ts";

export type { KeyringDriver, KeyringStatus };

const HEX_KEY = /^[a-f0-9]{64}$/i;
const VAULT_AAD = Buffer.from(`${BRAND.id}-vault-v1`, "utf8");

interface VaultEnvelope {
  v: 1;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ct: string;
}

export function encryptVault(plaintext: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(VAULT_AAD);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope: VaultEnvelope = {
    v: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ct: ct.toString("base64"),
  };
  return JSON.stringify(envelope);
}

export function decryptVault(serialized: string, key: Buffer): string {
  const parsed = JSON.parse(serialized) as Partial<VaultEnvelope>;
  if (parsed.v !== 1 || parsed.alg !== "aes-256-gcm" || !parsed.iv || !parsed.tag || !parsed.ct) {
    throw new Error("Unrecognized encrypted vault format.");
  }
  // The full 16-byte tag is required. GCM accepts shorter tags, and a shorter tag is easier to
  // forge, so a vault file carrying one is refused before anything is decrypted.
  const tag = Buffer.from(parsed.tag, "base64");
  const iv = Buffer.from(parsed.iv, "base64");
  if (tag.length !== 16 || iv.length !== 12) throw new Error("Unrecognized encrypted vault format.");
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  decipher.setAAD(VAULT_AAD);
  decipher.setAuthTag(tag);
  const out = Buffer.concat([decipher.update(Buffer.from(parsed.ct, "base64")), decipher.final()]);
  return out.toString("utf8");
}

export function selectKeyringDriver(): KeyringDriver | null {
  if (macosKeyringDriver.available()) return macosKeyringDriver;
  if (linuxKeyringDriver.available()) return linuxKeyringDriver;
  if (windowsKeyringDriver.available()) return windowsKeyringDriver;
  return null;
}

export function keyringCoordinates(dataDir: string): { service: string; account: string } {
  return {
    service: `${BRAND.bundleId}.vault`,
    account: `vault-${createHash("sha256").update(resolve(dataDir)).digest("hex").slice(0, 16)}`,
  };
}

export interface ResolvedMasterKey {
  key: Buffer;
  status: KeyringStatus;
}

const FALLBACK_KEY_FILE = (dataDir: string) => vaultFile(dataDir, "vault.key");
const VAULT_FILE = (dataDir: string) => vaultFile(dataDir, "vault.enc");

function readFallbackKey(dataDir: string): string | null {
  const file = FALLBACK_KEY_FILE(dataDir);
  if (!existsSync(file)) return null;
  try {
    const raw = readFileSync(file, "utf8").trim();
    return HEX_KEY.test(raw) ? raw.toLowerCase() : null;
  } catch {
    return null;
  }
}

function writeFallbackKey(dataDir: string, keyHex: string): void {
  privateDir(dataDir);
  writePrivate(FALLBACK_KEY_FILE(dataDir), `${keyHex}\n`);
}

function opensVault(dataDir: string, key: Buffer): boolean {
  try {
    decryptVault(readFileSync(VAULT_FILE(dataDir), "utf8"), key);
    return true;
  } catch {
    return false;
  }
}

function readHeadlessKeyFile(filePath: string, sourceLabel: string): ResolvedMasterKey {
  if (process.platform !== "linux") {
    throw new Error(process.platform === "darwin"
      ? `Remove ${sourceLabel} and use the macOS Keychain.`
      : `${sourceLabel} is supported only on headless Linux.`);
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new Error(`${sourceLabel} must point to a regular file, not a symbolic link.`);
    }
    throw err;
  }
  let raw: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${sourceLabel} must point to a regular file.`);
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`${sourceLabel} must not be group- or world-readable (use mode 0400 or 0600).`);
    }
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid && st.uid !== 0) {
      throw new Error(`${sourceLabel} must be owned by the current user or root.`);
    }
    if (st.size > 4096) {
      throw new Error(`${sourceLabel} must contain exactly 64 hexadecimal characters (256 bits).`);
    }
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const trimmed = raw.trim();
  if (!HEX_KEY.test(trimmed)) {
    throw new Error(`${sourceLabel} must contain exactly 64 hexadecimal characters (256 bits).`);
  }
  return {
    key: Buffer.from(trimmed, "hex"),
    status: {
      backend: "env",
      detail: `Encrypted with master key loaded from ${sourceLabel}.`,
    },
  };
}

/**
 * Loads or initializes the 256-bit AES-GCM master key for `dataDir`.
 * Fails closed without creating or overwriting keys if `vault.enc` already exists and the key
 * cannot be loaded.
 */
export function resolveMasterKey(
  dataDir: string,
  options: {
    readOnly?: boolean;
    envKey?: string;
    keyFile?: string;
    stdinKey?: Buffer | null;
    /** Set by the broker from the established launcher bridge before lazy vault initialization. */
    stdinSource?: "windows-dpapi" | "headless";
    backendOverride?: string;
    requireOsKeyring?: boolean;
    driver?: KeyringDriver | null;
    /** Test-only platform override. */
    platform?: NodeJS.Platform;
  } = {},
): ResolvedMasterKey {
  const platform = process.env.NODE_ENV === "test" && options.platform ? options.platform : process.platform;
  if (!options.readOnly) vaultDir(dataDir);
  if (options.stdinKey !== undefined && options.stdinKey !== null) {
    if (platform !== "linux") {
      throw new Error(
        platform === "darwin"
          ? `Remove ${envName("MASTER_KEY_STDIN")} and use the macOS Keychain.`
          : "Stdin master key is supported only on Linux.",
      );
    }
    if (!Buffer.isBuffer(options.stdinKey) || options.stdinKey.length !== 32) {
      throw new Error("Stdin master key must contain exactly 256 bits.");
    }
    return {
      key: Buffer.from(options.stdinKey),
      status: options.stdinSource === "windows-dpapi"
        ? {
            backend: "windows-dpapi",
            detail: "Encrypted with Windows DPAPI master key provided by the host launcher.",
          }
        : {
            backend: "env",
            detail: "Encrypted with master key provided over private stdin pipe.",
          },
    };
  }
  const explicitKeyFile = options.keyFile ?? process.env[envName("MASTER_KEY_FILE")];
  if (explicitKeyFile !== undefined && explicitKeyFile.trim() !== "") {
    return readHeadlessKeyFile(explicitKeyFile.trim(), envName("MASTER_KEY_FILE"));
  }
  const credDir = process.env.CREDENTIALS_DIRECTORY?.trim();
  if (process.platform === "linux" && credDir && options.envKey === undefined) {
    const systemdKeyFile = join(credDir, "master-key");
    if (existsSync(systemdKeyFile)) {
      return readHeadlessKeyFile(systemdKeyFile, "CREDENTIALS_DIRECTORY/master-key");
    }
  }
  const envKey = options.envKey ?? process.env[envName("MASTER_KEY")];
  if (envKey !== undefined && envKey.trim() !== "") {
    const varName = envName("MASTER_KEY");
    if (process.platform !== "linux") throw new Error(process.platform === "darwin" ? `Remove ${varName} and use the macOS Keychain.` : `${varName} is supported only on headless Linux.`);
    const trimmed = envKey.trim();
    if (!HEX_KEY.test(trimmed)) {
      throw new Error(`${envName("MASTER_KEY")} must be exactly 64 hexadecimal characters (256 bits).`);
    }
    return {
      key: Buffer.from(trimmed, "hex"),
      status: {
        backend: "env",
        detail: `Encrypted with ${envName("MASTER_KEY")} from the environment.`,
      },
    };
  }

  if (options.readOnly) throw new Error("No supplied master key available.");

  // Legacy file recovery is available only to explicitly injected callers.
  // A launch setting cannot replace a production OS keyring with a disk key.
  const backendOverride = options.backendOverride;
  const requireOs = options.requireOsKeyring ?? backendOverride !== "file";

  const { service, account } = keyringCoordinates(dataDir);
  const driver = backendOverride === "file" ? null : options.driver !== undefined ? options.driver : selectKeyringDriver();

  const existingFallback = readFallbackKey(dataDir);
  const vaultExists = existsSync(VAULT_FILE(dataDir));

  if (driver) {
    const loaded = driver.loadKey(service, account, dataDir);
    if (loaded.status === "ok") {
      const keyringKey = Buffer.from(loaded.key, "hex");
      // A stale keyring item must not lock out a vault that was written with the fallback key file
      // (first run while the keyring was unavailable). Neither key is overwritten or deleted here.
      if (vaultExists && existingFallback && !requireOs && !opensVault(dataDir, keyringKey)) {
        const fallbackKey = Buffer.from(existingFallback, "hex");
        if (opensVault(dataDir, fallbackKey)) {
          return {
            key: fallbackKey,
            status: {
              backend: "file-fallback",
              detail: `Encrypted locally with the 0600 key file vault.key. The key stored in ${driver.label} (${service}) does not open this vault, so it was not used; neither key was changed.`,
            },
          };
        }
      }
      return {
        key: keyringKey,
        status: { backend: driver.backend, detail: `Encrypted at rest using ${driver.label} (${service}).` },
      };
    }

    if (loaded.status === "error") {
      if (vaultExists || requireOs) {
        throw new Error(
          `${driver.label} could not be read (${loaded.detail}). Refusing to generate a replacement key so vault.enc is not overwritten. Unlock your system keyring and restart.`,
        );
      }
      // Fresh install with an unavailable/locked keyring and no existing vault: fall through to file fallback below.
    } else {
      // status === "not-found"
      if (vaultExists && !existingFallback) {
        throw new Error(
          `Encrypted vault exists at ${VAULT_FILE(dataDir)}, but its master key was not found in ${driver.label}. Refusing to create a new key that would lose stored credentials.`,
        );
      }
      // Either migrating an existing vault.key into the OS keyring, or initializing a fresh vault.
      if (existingFallback && vaultExists && !opensVault(dataDir, Buffer.from(existingFallback, "hex"))) {
        throw new Error("The original key could not authenticate this vault. Recovery required.");
      }
      const candidate = existingFallback ?? randomBytes(32).toString("hex");
      if (driver.saveKey(service, account, candidate, dataDir, { overwrite: false })) {
        const saved = driver.loadKey(service, account, dataDir);
        if (saved.status !== "ok" || saved.key !== candidate) throw new Error("Could not verify the stored key.");
        if (existingFallback) rmSync(FALLBACK_KEY_FILE(dataDir), { force: true });
        return {
          key: Buffer.from(candidate, "hex"),
          status: { backend: driver.backend, detail: `Encrypted at rest using ${driver.label} (${service}).` },
        };
      }
      if (requireOs) {
        throw new Error(`Could not save vault master key to ${driver.label}. Unlock your system keyring and try again.`);
      }
    }
  }

  if (requireOs) {
    throw new Error(
      `No OS keyring is available. Configure macOS Keychain, Linux Secret Service (secret-tool), or Windows DPAPI. Headless Linux also supports ${envName("MASTER_KEY")}.`,
    );
  }

  if (vaultExists && !existingFallback) {
    throw new Error(
      `Encrypted vault exists at ${VAULT_FILE(dataDir)}, but no master key is available. Refusing to generate a new key that would overwrite stored credentials.`,
    );
  }

  const fallbackHex = existingFallback ?? randomBytes(32).toString("hex");
  if (!existingFallback) writeFallbackKey(dataDir, fallbackHex);
  return {
    key: Buffer.from(fallbackHex, "hex"),
    status: {
      backend: "file-fallback",
      detail: "Encrypted locally with a 0600 key file (no OS keyring was available when the runtime started).",
    },
  };
}
