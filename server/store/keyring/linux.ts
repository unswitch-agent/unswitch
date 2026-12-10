// Linux Freedesktop Secret Service (GNOME Keyring / KWallet) driver using `secret-tool`.
// Secrets are piped over stdin so the master key never appears in process arguments (`ps`).

import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { brandCopy } from "../../../shared/brand.ts";
import { resolveTrustedExecutable } from "../../security/sealed-binary.ts";
import type { KeyLoadResult, KeyringDriver } from "./types.ts";

const HEX_KEY = /^[a-f0-9]{64}$/i;

function secretToolEnv(): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    HOME: process.env.HOME || os.homedir(),
    ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
    ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
    ...(process.env.DISPLAY ? { DISPLAY: process.env.DISPLAY } : {}),
    LANG: "C",
  };
}

function findSecretTool(): string | null {
  const dirs = (process.env.PATH ?? "/usr/bin:/bin").split(":").filter(Boolean);
  const candidates = ["/usr/bin/secret-tool", "/bin/secret-tool", ...dirs.map((d) => path.join(d, "secret-tool"))];
  return resolveTrustedExecutable(candidates, { requireTrustedOwner: true });
}

export const linuxKeyringDriver: KeyringDriver = {
  backend: "linux-secret-service",
  label: "Linux Secret Service",

  available(): boolean {
    if (process.platform !== "linux") return false;
    // Without a D-Bus user session (e.g. headless SSH/Docker), Secret Service cannot answer.
    if (!process.env.DBUS_SESSION_BUS_ADDRESS) return false;
    return findSecretTool() !== null;
  },

  loadKey(service: string, account: string): KeyLoadResult {
    const bin = findSecretTool();
    if (!bin) return { status: "error", detail: "secret-tool binary not found." };
    try {
      const out = execFileSync(bin, ["lookup", "service", service, "account", account], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
        env: secretToolEnv(),
      }).trim();
      if (!out) return { status: "not-found" };
      if (!HEX_KEY.test(out)) return { status: "error", detail: "Linux Secret Service returned a malformed key." };
      return { status: "ok", key: out.toLowerCase() };
    } catch (err) {
      const e = err as { status?: number; stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
      const stderr = (typeof e.stderr === "string" ? e.stderr : e.stderr?.toString("utf8") ?? "").trim();
      const stdout = (typeof e.stdout === "string" ? e.stdout : e.stdout?.toString("utf8") ?? "").trim();
      // `secret-tool lookup` exits 1 with empty stderr/stdout when no matching secret exists.
      if (e.status === 1 && !stderr && !stdout) return { status: "not-found" };
      return { status: "error", detail: stderr || e.message || "Could not read Linux Secret Service." };
    }
  },

  saveKey(service: string, account: string, keyHex: string, _dataDir: string, options?: { overwrite?: boolean }): boolean {
    const bin = findSecretTool();
    if (!bin || !HEX_KEY.test(keyHex)) return false;
    if (options?.overwrite !== true) {
      const existing = this.loadKey(service, account, "");
      if (existing.status !== "not-found") return false;
    }
    const label = `${brandCopy().name} Vault Key`;
    try {
      execFileSync(bin, ["store", "--label", label, "service", service, "account", account], {
        input: keyHex.toLowerCase(),
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 5_000,
        env: secretToolEnv(),
      });
      const check = this.loadKey(service, account, "");
      return check.status === "ok" && check.key === keyHex.toLowerCase();
    } catch {
      return false;
    }
  },

  deleteKey(service: string, account: string): void {
    const bin = findSecretTool();
    if (!bin) return;
    try {
      execFileSync(bin, ["clear", "service", service, "account", account], {
        stdio: "ignore",
        timeout: 5_000,
        env: secretToolEnv(),
      });
    } catch {
      // Already absent.
    }
  },
};
