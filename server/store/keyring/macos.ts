// macOS Keychain master-key driver.
//
// The broker calls the system Keychain tool directly. Keys travel over pipes.
//
// Crucially, `loadKey` distinguishes `not-found` (exit status 44 / errSecItemNotFound) from
// errors (locked keychain, permission denied, timeout), and `saveKey` omits `-U` by default so
// an existing master key is never silently overwritten.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { brandCopy } from "../../../shared/brand.ts";
import type { KeyLoadResult, KeyringDriver } from "./types.ts";

const SECURITY_BIN = "/usr/bin/security";
const HEX_KEY = /^[a-f0-9]{64}$/i;
const ERR_SEC_ITEM_NOT_FOUND = 44;

function securityEnv(): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    HOME: process.env.HOME || os.homedir(),
    ...(process.env.USER ? { USER: process.env.USER } : {}),
    LANG: "C",
  };
}

function sanitizeAttr(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "");
}

export const macosKeyringDriver: KeyringDriver = {
  backend: "macos-keychain",
  label: "macOS Keychain",

  available(): boolean {
    return process.platform === "darwin" && fs.existsSync(SECURITY_BIN);
  },

  loadKey(service: string, account: string): KeyLoadResult {
    const svc = sanitizeAttr(service);
    const acct = sanitizeAttr(account);
    try {
      const out = execFileSync(SECURITY_BIN, ["find-generic-password", "-s", svc, "-a", acct, "-w"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
        env: securityEnv(),
      }).trim();
      if (!HEX_KEY.test(out)) {
        return { status: "error", detail: "macOS Keychain returned a malformed vault master key." };
      }
      return { status: "ok", key: out.toLowerCase() };
    } catch (err) {
      const e = err as { status?: number; stderr?: string | Buffer; message?: string };
      if (e.status === ERR_SEC_ITEM_NOT_FOUND) {
        return { status: "not-found" };
      }
      const stderr = (typeof e.stderr === "string" ? e.stderr : e.stderr?.toString("utf8") ?? "").trim();
      return {
        status: "error",
        detail: stderr || e.message || `macOS Keychain read failed (exit ${e.status ?? "unknown"}).`,
      };
    }
  },

  saveKey(service: string, account: string, keyHex: string, _dataDir: string, options?: { overwrite?: boolean }): boolean {
    if (!HEX_KEY.test(keyHex)) return false;
    const svc = sanitizeAttr(service);
    const acct = sanitizeAttr(account);
    const overwrite = options?.overwrite === true;

    const label = `${brandCopy().name.replace(/[^A-Za-z0-9 _-]/g, "") || "Assistant"} Vault Key`;
    // Passed via interactive stdin (`-i`), never on argv. Omit `-U` on initial save so an
    // existing Keychain item is never silently overwritten if Keychain was locked/unreadable.
    const updateFlag = overwrite ? "-U " : "";
    const cmd = `add-generic-password ${updateFlag}-s "${svc}" -a "${acct}" -l "${label}" -w "${keyHex.toLowerCase()}"\n`;
    try {
      execFileSync(SECURITY_BIN, ["-i"], {
        input: cmd,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 5_000,
        env: securityEnv(),
      });
      const check = this.loadKey(svc, acct, "");
      return check.status === "ok" && check.key === keyHex.toLowerCase();
    } catch {
      return false;
    }
  },

  deleteKey(service: string, account: string): void {
    const svc = sanitizeAttr(service);
    const acct = sanitizeAttr(account);
    try {
      execFileSync(SECURITY_BIN, ["delete-generic-password", "-s", svc, "-a", acct], {
        stdio: "ignore",
        timeout: 5_000,
        env: securityEnv(),
      });
    } catch {
      // Already absent.
    }
  },
};
