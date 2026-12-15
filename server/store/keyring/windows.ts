// Windows DPAPI (ProtectedData, CurrentUser scope) master-key driver.
// Uses built-in .NET cryptography via PowerShell over stdin/stdout (zero external dependencies,
// zero secrets on CLI argv). Legacy keys stay in the vault directory. Device
// slots use the same per-user paths and DPAPI entropy as the Windows launcher.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { brokerDirectory, writePrivateExclusive } from "../private.ts";
import { vaultDir, vaultFile } from "../vault-paths.ts";
import type { KeyLoadResult, KeyringDriver } from "./types.ts";

const HEX_KEY = /^[a-f0-9]{64}$/i;
const SYSTEM_SECURITY_ASSEMBLY =
  "System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a";

function location(account: string, dataDir: string, create: boolean) {
  if (!account.startsWith("device-")) {
    if (create) vaultDir(dataDir);
    return { file: vaultFile(dataDir, "vault.key.dpapi"), entropy: "$null" };
  }
  const slot = account.slice("device-".length);
  const local = process.env.LOCALAPPDATA;
  if (!/^[0-9a-f]{32}$/.test(slot) || !local || !path.isAbsolute(local)) {
    throw new Error("Invalid Windows device slot.");
  }
  const root = path.join(local, "Unswitch");
  const dir = path.join(root, "storage-keys");
  for (const parent of [root, dir]) {
    if (create) brokerDirectory(parent);
    if (!fs.lstatSync(parent).isDirectory()) throw new Error("Unsafe Windows key path.");
  }
  if (create) {
    // POSIX mode bits alone do not set a Windows DACL. Restrict the directory
    // before creating any temporary file so the published slot inherits it.
    runPsWithStdin([
      "$ErrorActionPreference = 'Stop'",
      "$PSModuleAutoLoadingPreference = 'None'",
      "$dir = [System.IO.Path]::Combine($env:LOCALAPPDATA, 'Unswitch', 'storage-keys')",
      "$owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User",
      "$acl = [System.Security.AccessControl.DirectorySecurity]::new()",
      "$acl.SetAccessRuleProtection($true, $false)",
      "$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($owner, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')",
      "$acl.AddAccessRule($rule)",
      "[System.IO.Directory]::SetAccessControl($dir, $acl)",
    ].join("; "));
  }
  return {
    file: path.join(dir, slot + ".dpapi"),
    entropy: "[System.Text.Encoding]::UTF8.GetBytes('Unswitch/storage/v2/" + slot + "')",
  };
}

function slotIsAbsent(account: string, dataDir: string): boolean {
  try {
    const stored = location(account, dataDir, false);
    fs.lstatSync(stored.file);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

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
  const keys = [
    "SystemRoot",
    "SystemDrive",
    "WINDIR",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "PATHEXT",
    "ComSpec",
    "ProgramData",
    "ALLUSERSPROFILE",
    "ProgramFiles",
    "CommonProgramFiles",
    "COMPUTERNAME",
    "USERNAME",
    "USERDOMAIN",
    "HOMEDRIVE",
    "HOMEPATH",
    "OS",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
  ] as const;
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (process.env.SystemRoot) {
    env.PATH = `${path.join(process.env.SystemRoot, "System32")};${process.env.SystemRoot}`;
    env.PSModulePath = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules");
  }
  env.PSDisableModuleAnalysisCacheCleanup = "1";
  return env;
}

/**
 * Runs a static pure-.NET PowerShell script via `-Command` with `-InputFormat None` while
 * delivering sensitive data on stdin so neither command-line arguments nor PowerShell Script
 * Block Logging (Event 4104) ever record secrets (`F252`), avoiding module auto-loading,
 * CommandAnalysis cache rebuilds, and encoded-command AMSI stalls.
 */
function runPsWithStdin(script: string, stdinData?: string): string {
  const args = ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-OutputFormat", "Text", "-Command", script];
  return execFileSync(powershellBin(), args, {
    ...(stdinData !== undefined
      ? { input: `${stdinData}\n`, stdio: ["pipe", "pipe", "pipe"] as const }
      : { stdio: ["ignore", "pipe", "pipe"] as const }),
    encoding: "utf8",
    timeout: 30_000,
    env: minimalWindowsEnv(),
  }).trim();
}

export const windowsKeyringDriver: KeyringDriver = {
  backend: "windows-dpapi",
  label: "Windows DPAPI",

  available(): boolean {
    return process.platform === "win32";
  },

  loadKey(_service: string, account: string, dataDir: string): KeyLoadResult {
    let stored;
    try {
      stored = location(account, dataDir, false);
      const s = fs.lstatSync(stored.file);
      if (!s.isFile() || s.nlink !== 1 || s.size > 65536) throw new Error("Unsafe Windows key file.");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { status: "not-found" };
      return { status: "error", detail: "Cannot verify the Windows key path." };
    }
    try {
      const b64 = fs.readFileSync(stored.file, "utf8").trim();
      if (!/^[A-Za-z0-9+/=]+$/.test(b64)) {
        return { status: "error", detail: "vault.key.dpapi is corrupted." };
      }
      const script = [
        "$ErrorActionPreference = 'Stop'",
        "$PSModuleAutoLoadingPreference = 'None'",
        "$b64 = [System.Console]::In.ReadLine()",
        "if (-not $b64) { throw 'Empty input' }",
        `[void][System.Reflection.Assembly]::Load('${SYSTEM_SECURITY_ASSEMBLY}')`,
        "$enc = [System.Convert]::FromBase64String($b64.Trim())",
        "$entropy = " + stored.entropy,
        "$raw = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "try { [System.Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($raw)); [System.Console]::Out.Flush() } finally { [System.Array]::Clear($raw, 0, $raw.Length) }",
      ].join("; ");
      const out = runPsWithStdin(script, b64);
      if (!HEX_KEY.test(out)) return { status: "error", detail: "Windows DPAPI returned a malformed key." };
      return { status: "ok", key: out.toLowerCase() };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { status?: number | null };
      const reason = e?.code === "ETIMEDOUT" ? " (timed out)" : typeof e?.status === "number" ? ` (exit ${e.status})` : "";
      return { status: "error", detail: `Could not unprotect Windows DPAPI key${reason}.` };
    }
  },

  saveKey(service: string, account: string, keyHex: string, dataDir: string): boolean {
    if (!HEX_KEY.test(keyHex) || !slotIsAbsent(account, dataDir)) return false;
    try {
      const stored = location(account, dataDir, true);
      const lower = keyHex.toLowerCase();
      const script = [
        "$ErrorActionPreference = 'Stop'",
        "$PSModuleAutoLoadingPreference = 'None'",
        "$secret = [System.Console]::In.ReadLine()",
        "if (-not $secret) { throw 'Empty input' }",
        `[void][System.Reflection.Assembly]::Load('${SYSTEM_SECURITY_ASSEMBLY}')`,
        "$raw = [System.Text.Encoding]::UTF8.GetBytes($secret.Trim())",
        "$entropy = " + stored.entropy,
        "try { $enc = [System.Security.Cryptography.ProtectedData]::Protect($raw, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser) } finally { [System.Array]::Clear($raw, 0, $raw.Length) }",
        "[System.Console]::Out.Write([System.Convert]::ToBase64String($enc))",
        "[System.Console]::Out.Flush()",
      ].join("; ");
      const b64 = runPsWithStdin(script, lower);
      if (!/^[A-Za-z0-9+/=]+$/.test(b64)) return false;
      writePrivateExclusive(stored.file, b64);
      const check = this.loadKey(service, account, dataDir);
      return check.status === "ok" && check.key === lower;
    } catch {
      return false;
    }
  },

  deleteKey(_service: string, account: string, dataDir: string): void {
    if (account.startsWith("device-")) throw new Error("Windows storage slots cannot be removed by reset.");
    fs.rmSync(vaultFile(dataDir, "vault.key.dpapi"), { force: true });
  },
};
