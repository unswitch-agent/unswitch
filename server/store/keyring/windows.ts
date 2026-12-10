// Windows DPAPI (ProtectedData, CurrentUser scope) master-key driver.
// Uses built-in .NET cryptography via PowerShell over stdin/stdout (zero external dependencies,
// zero secrets on CLI argv). Stores the DPAPI-encrypted blob in `<DATA_DIR>/broker-private/vault.key.dpapi`.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { privateDir, writePrivate } from "../private.ts";
import { vaultFile } from "../vault-paths.ts";
import type { KeyLoadResult, KeyringDriver } from "./types.ts";

const HEX_KEY = /^[a-f0-9]{64}$/i;
const DPAPI_FILE = (dataDir: string) => vaultFile(dataDir, "vault.key.dpapi");

function powershellBin(): string {
  const sysRoot = process.env.SystemRoot;
  if (!sysRoot) throw new Error("SystemRoot is not set; refusing to search PATH for PowerShell.");
  const candidate = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!fs.existsSync(candidate)) {
    throw new Error("Windows PowerShell executable was not found at its SystemRoot path.");
  }
  return candidate;
}

function minimalWindowsEnv(): NodeJS.ProcessEnv {
  const keys = ["SystemRoot", "WINDIR", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "PATHEXT", "ComSpec"] as const;
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (process.env.SystemRoot) {
    env.PATH = `${path.join(process.env.SystemRoot, "System32")};${process.env.SystemRoot}`;
  }
  return env;
}

/**
 * Runs a static PowerShell script via `-EncodedCommand` while delivering sensitive data on stdin
 * so neither command-line arguments nor PowerShell Script Block Logging (Event 4104) ever record secrets (`F252`).
 */
function runPsWithStdin(script: string, stdinData: string): string {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return execFileSync(powershellBin(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    input: `${stdinData}\n`,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 10_000,
    env: minimalWindowsEnv(),
  }).trim();
}

export const windowsKeyringDriver: KeyringDriver = {
  backend: "windows-dpapi",
  label: "Windows DPAPI",

  available(): boolean {
    return process.platform === "win32";
  },

  loadKey(_service: string, _account: string, dataDir: string): KeyLoadResult {
    const file = DPAPI_FILE(dataDir);
    if (!fs.existsSync(file)) return { status: "not-found" };
    try {
      const b64 = fs.readFileSync(file, "utf8").trim();
      if (!/^[A-Za-z0-9+/=]+$/.test(b64)) {
        return { status: "error", detail: "vault.key.dpapi is corrupted." };
      }
      const script = [
        "Add-Type -AssemblyName System.Security",
        "$b64 = [Console]::In.ReadLine()",
        "$enc = [Convert]::FromBase64String($b64)",
        "$raw = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "[System.Text.Encoding]::UTF8.GetString($raw)",
      ].join("\n");
      const out = runPsWithStdin(script, b64);
      if (!HEX_KEY.test(out)) return { status: "error", detail: "Windows DPAPI returned a malformed key." };
      return { status: "ok", key: out.toLowerCase() };
    } catch (err) {
      return { status: "error", detail: err instanceof Error ? err.message : "Could not unprotect Windows DPAPI key." };
    }
  },

  saveKey(_service: string, _account: string, keyHex: string, dataDir: string, options?: { overwrite?: boolean }): boolean {
    if (!HEX_KEY.test(keyHex)) return false;
    if (options?.overwrite !== true && fs.existsSync(DPAPI_FILE(dataDir))) return false;
    try {
      const lower = keyHex.toLowerCase();
      const script = [
        "Add-Type -AssemblyName System.Security",
        "$secret = [Console]::In.ReadLine()",
        "$raw = [System.Text.Encoding]::UTF8.GetBytes($secret)",
        "$enc = [System.Security.Cryptography.ProtectedData]::Protect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "[Convert]::ToBase64String($enc)",
      ].join("\n");
      const b64 = runPsWithStdin(script, lower);
      if (!/^[A-Za-z0-9+/=]+$/.test(b64)) return false;
      privateDir(dataDir);
      writePrivate(DPAPI_FILE(dataDir), `${b64}\n`);
      const check = this.loadKey("", "", dataDir);
      return check.status === "ok" && check.key === lower;
    } catch {
      return false;
    }
  },

  deleteKey(_service: string, _account: string, dataDir: string): void {
    fs.rmSync(DPAPI_FILE(dataDir), { force: true });
  },
};
