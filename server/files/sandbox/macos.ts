// macOS Seatbelt (/usr/bin/sandbox-exec) sandbox driver for the file worker.
// Uses a deny-default profile with minimal Node runtime permissions, case-insensitive
// APFS deny regexes, intermediate-ancestor unlink protection, bare Git protection,
// and full secret-file/secret-dir parity with `server/files/rules.mjs`.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { hasUnsafePathChars, insideFolded, realTarget, SECRET_BASENAMES, SECRET_DIRS } from "../paths.ts";
import {
  PRIVATE_KEY_ALGORITHMS,
  SAFE_ENV_TEMPLATE_SUFFIXES,
  SECRET_BACKUP_EXTENSIONS,
  SECRET_EXTENSIONS,
  SECRET_JSON_EXACT_SUFFIXES,
  SECRET_JSON_RULES,
  SECRET_KEY_SUFFIX_EXTENSIONS,
  SECRET_NESTED_DIRS,
  SECRET_NESTED_FILES,
  SECRET_PREFIX_BASENAMES,
} from "../rules.mjs";
import { findSandboxShadows, workerCompanionFiles } from "./shadow.ts";
import type { GrantSpec, SandboxDriver, SpawnSpec } from "./types.ts";

/** Case-insensitive POSIX ERE blocking reads and writes inside `.git` and bare `*.git` on APFS. */
export const MACOS_GIT_DENY_RULE = String.raw`(deny file-read-data file-write* (regex #"/\.[gG][iI][tT](/|$)") (regex #"/[^/]+\.[gG][iI][tT](/|$)"))`;

/** macOS Keychain & authentication Mach services blocked from sandboxed processes. */
export const MACOS_KEYCHAIN_MACH_SERVICES = [
  "com.apple.SecurityServer",
  "com.apple.securityd",
  "com.apple.securityd.xpc",
  "com.apple.secd",
  "com.apple.ctkd.token-client",
  "com.apple.security.agent",
  "com.apple.security.authhost",
  "com.apple.security.KeychainStamping",
  "com.apple.LocalAuthentication.Daemon",
] as const;

function macosKeychainPaths(home = realTarget(os.homedir())): string[] {
  return [
    path.join(home, "Library", "Keychains"),
    "/Library/Keychains",
    "/System/Library/Keychains",
  ].map((p) => realTarget(p));
}

export function macosKeychainDenyLines(home = realTarget(os.homedir()), includeMach = true): string[] {
  const kcDirs = macosKeychainPaths(home);
  const lines = [
    `(deny file-read* file-write* ${kcDirs.map((p) => `(regex ${ciSubpathRegex(p)})`).join(" ")})`,
    `(deny process-exec* (literal "/usr/bin/security") (regex #"/[uU][nN][sS][wW][iI][tT][cC][hH]-[kK][eE][yY][cC][hH][aA][iI][nN]$"))`,
  ];
  if (includeMach) {
    lines.push(
      `(deny mach-lookup ${MACOS_KEYCHAIN_MACH_SERVICES.map((s) => `(global-name ${quoteSeatbelt(s)})`).join(" ")})`,
    );
  }
  return lines;
}

export const SANDBOX_SIGNAL_RULES = ["(deny signal)", "(allow signal (target self) (target same-sandbox))"];

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_REGEX_LITERAL_LEN = 512;

export function quoteSeatbelt(p: string): string {
  if (CONTROL_CHAR_RE.test(p)) throw new Error("Sandbox path contains control characters.");
  return `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
const quote = quoteSeatbelt;

/**
 * Converts an ASCII string into a case-insensitive POSIX ERE literal for Seatbelt regexes.
 * Rejects control characters and maps `"` to `[^/]` so a path can never break out of `#"..."`
 * while still denying the exact path on APFS.
 */
export function ciRegexLiteral(str: string): string {
  if (CONTROL_CHAR_RE.test(str)) throw new Error("Sandbox regex input contains control characters.");
  let out = "";
  for (const ch of str) {
    if (/[a-zA-Z]/.test(ch)) {
      out += `[${ch.toLowerCase()}${ch.toUpperCase()}]`;
    } else if (ch === "\\") {
      out += "\\\\";
    } else if (/[\^$.*+?()[\]{}|]/.test(ch)) {
      out += `\\${ch}`;
    } else if (ch === '"') {
      out += "[^/]";
    } else {
      out += ch;
    }
  }
  return out;
}

/** Formats a POSIX ERE pattern for Seatbelt `(regex ...)` without exceeding libsandbox's string literal limit. */
export function seatbeltRegex(pattern: string): string {
  if (pattern.length <= MAX_REGEX_LITERAL_LEN) return `#"${pattern}"`;
  const chunks: string[] = [];
  let current = "";
  for (let i = 0; i < pattern.length; i++) {
    let token = pattern[i] ?? "";
    if (!token) continue;
    if (token === "\\" && i + 1 < pattern.length) {
      token += pattern[++i] ?? "";
    } else if (token === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end > i) {
        token = pattern.slice(i, end + 1);
        i = end;
      }
    }
    if (current.length + token.length > 200 && current.length > 0) {
      chunks.push(quote(current));
      current = token;
    } else {
      current += token;
    }
  }
  if (current.length > 0) chunks.push(quote(current));
  return `(string-append ${chunks.join(" ")})`;
}

/** Case-insensitive subpath POSIX ERE matching `absPath` and everything inside it on APFS. */
export function ciSubpathRegex(absPath: string): string {
  const trimmed = absPath.replace(/\/+$/, "");
  return seatbeltRegex(`^${ciRegexLiteral(trimmed)}(/|$)`);
}

/** Case-insensitive exact-path POSIX ERE matching `absPath` itself (not its children). */
export function ciExactRegex(absPath: string): string {
  const trimmed = absPath.replace(/\/+$/, "");
  return seatbeltRegex(`^${ciRegexLiteral(trimmed)}$`);
}

/** The `.env` template names that are not secrets, generated directly from `SAFE_ENV_TEMPLATE_SUFFIXES` in `rules.mjs` (`F65`/`F69`). */
export const ENV_TEMPLATE_REGEX = `#"/${ciRegexLiteral(".env.")}(${SAFE_ENV_TEMPLATE_SUFFIXES.map(ciRegexLiteral).join("|")})$"`;

/**
 * Shared deny-default macOS Seatbelt Node.js preamble used by both the confined file worker
 * and offline local ML / document workers.
 */
export function macosDenyDefaultNodeBase(
  nodeExec: string,
  opts: { networkLines?: readonly string[]; allowDynamicCodeGen?: boolean } = {},
): string[] {
  return [
    "(version 1)",
    "(deny default)",
    ...(opts.networkLines ?? ["(deny network*)"]),
    "(deny process-fork)",
    "(deny ipc-posix*)",
    "(deny ipc-sysv*)",
    `(allow process-exec* (literal ${quote(nodeExec)}))`,
    ...SANDBOX_SIGNAL_RULES,
    "(allow sysctl-read)",
    ...(opts.allowDynamicCodeGen ? ["(allow dynamic-code-generation)"] : []),
    "(allow process-info-pidinfo (target self))",
    "(allow process-info-rusage (target self))",
    "(allow mach-lookup (global-name \"com.apple.system.logger\") (global-name \"com.apple.system.notification_center\"))",
    "(allow file-read-metadata)",
    "(allow file-read-data (literal \"/\"))",
    "(allow file-read-data file-map-executable (subpath \"/usr/lib\") (subpath \"/System/Library\") (subpath \"/System/Cryptexes\") (subpath \"/Library/Apple\") (subpath \"/private/var/db/dyld\"))",
    "(allow file-read-data (subpath \"/usr/share/zoneinfo\") (literal \"/private/etc/localtime\") (literal \"/dev/null\") (literal \"/dev/urandom\") (literal \"/dev/random\") (literal \"/dev/dtracehelper\"))",
    "(allow file-write* (literal \"/dev/null\") (literal \"/dev/dtracehelper\"))",
    `(allow file-read-data file-map-executable ${nodeReads().map((p) => `(subpath ${quote(p)})`).join(" ")})`,
  ];
}

/**
 * Canonical macOS Seatbelt `(deny file-read-data file-write* ...)` rules generated directly from
 * the declarative secret-file tables in `server/files/rules.mjs` (including `.env` template and
 * `.pub` + backup-suffix exceptions, `F69`). Shared by both the file worker and process sandboxes.
 */
export function secretFileSeatbeltRules(): string[] {
  const ci = ciRegexLiteral;
  const backupTail = `(([.](${SECRET_BACKUP_EXTENSIONS.map(ci).join("|")})|~| ${ci("copy")}( [0-9]+)?| \\([0-9]+\\)| [0-9]+)*)`;
  const pubWithBackup = `#"\\.${ci("pub")}${backupTail}$"`;
  const keyTail = `(([._~]|-)[^/]*| ${ci("copy")}( [0-9]+)?| \\([0-9]+\\)| [0-9]+)*`;
  const extMid = Math.ceil(SECRET_EXTENSIONS.length / 2);
  const extFirst = SECRET_EXTENSIONS.slice(0, extMid).map(ci).join("|");
  const extSecond = SECRET_EXTENSIONS.slice(extMid).map(ci).join("|");
  const secretFilters: string[] = [
    ...SECRET_NESTED_FILES.map(({ parents, file }) => {
      const parentExpr = parents.map((seg) => (seg === "*" ? "[^/]+" : ci(seg))).join("/");
      return `(regex #"/${parentExpr}/${ci(file)}${backupTail}$")`;
    }),
    ...SECRET_NESTED_DIRS.map((segs) => `(regex #"/${segs.map(ci).join("/")}(/|$)")`),
    `(regex #"/${ci(".envrc")}([.][^/]*)?$")`,
    `(regex #"/${ci("wg")}[0-9]*${ci(".conf")}${backupTail}$")`,
    `(regex #"/[^/]*[.](${SECRET_KEY_SUFFIX_EXTENSIONS.map(ci).join("|")})([._~]|-)[^/]*$")`,
    ...[...SECRET_DIRS].map((d) => `(regex #"/${ci(d)}(/|$)")`),
    ...[...SECRET_BASENAMES].map((b) => `(regex #"/${ci(b)}${backupTail}$")`),
    ...SECRET_PREFIX_BASENAMES.map((prefix) => `(regex #"/${ci(prefix)}[^/]*$")`),
    `(regex #"\\.(${extFirst})${backupTail}$")`,
    `(regex #"\\.(${extSecond})${backupTail}$")`,
    `(regex #"(${SECRET_JSON_EXACT_SUFFIXES.map(ci).join("|")})${backupTail}$")`,
    ...SECRET_JSON_RULES.map((rule) => {
      if (rule.kind === "prefix-sep") return `(regex #"/${ci(rule.first)}[-_]${ci(rule.second)}[^/]*${ci(".json")}${backupTail}$")`;
      if (rule.kind === "contains") return `(regex #"/[^/]*${ci(rule.word)}[^/]*${ci(".json")}${backupTail}$")`;
      if (rule.kind === "prefix") return `(regex #"/${ci(rule.word)}[^/]*${ci(".json")}${backupTail}$")`;
      return `(regex #"/[^/]*${ci(rule.first)}[-_]${ci(rule.second)}[^/]*${ci(".json")}${backupTail}$")`;
    }),
  ];
  // Anchored to basename so directories like `/my.env/readme.md` are not over-denied.
  const envFile = `#"/[^/]*${ci(".env")}(([._~]|-)[^/]*|${backupTail})?$"`;
  const privateKey = `#"/[iI][dD]_(${PRIVATE_KEY_ALGORITHMS.map(ci).join("|")}|[^/]*_${ci("sk")})${keyTail}$"`;
  const skKey = `#"/[^/]+_${ci("sk")}${keyTail}$"`;
  return [
    `(deny file-read-data file-write* (require-all (regex ${skKey}) (require-not (regex ${pubWithBackup}))))`,
    `(deny file-read-data file-write* ${secretFilters.join(" ")})`,
    `(deny file-read-data file-write* (require-all (regex ${envFile}) (require-not (regex ${ENV_TEMPLATE_REGEX}))))`,
    `(deny file-read-data file-write* (require-all (regex ${privateKey}) (require-not (regex ${pubWithBackup}))))`,
  ];
}

/**
 * What Node needs to read in order to start, when it is installed somewhere outside system libs
 * (such as Homebrew or a version manager under the home folder). Only program binaries/libs
 * are opened up, never user data or settings. The one exception is the OpenSSL file below.
 */
export function nodeReads(): string[] {
  const nodeBin = realTarget(process.execPath);
  const nodeDir = path.dirname(nodeBin);
  const installRoot = path.dirname(nodeDir);
  const reads = [nodeBin];
  if (path.basename(nodeDir) === "bin" && fs.existsSync(path.join(installRoot, "lib", "node_modules", "npm", "package.json"))) {
    reads.push(path.join(installRoot, "lib", "node_modules", "npm"));
  }
  for (const prefix of ["/opt/homebrew", "/usr/local"]) {
    if (!nodeDir.startsWith(`${prefix}/`)) continue;
    reads.push(`${prefix}/Cellar`, `${prefix}/opt`, `${prefix}/lib`);
    // Homebrew's Node uses Homebrew's OpenSSL. That does without its settings file when there is none,
    // but ends Node when the file is there and may not be read. Open this file only: the folder around
    // it also holds private keys.
    const settings = realTarget(`${prefix}/etc/openssl@${process.versions.openssl.split(".")[0]}/openssl.cnf`);
    if (settings.startsWith(`${prefix}/`) && fs.existsSync(settings)) reads.push(settings);
  }
  return [...new Set(reads)];
}

/** Collects intermediate directories strictly between writable grants and protected nested paths so they cannot be renamed/unlinked out from under deny rules. */
export function protectedAncestors(writableGrants: string[], protectedPaths: string[]): string[] {
  const ancestors = new Set<string>();
  for (const rw of writableGrants) {
    for (const target of protectedPaths) {
      if (!insideFolded(rw, target) || insideFolded(target, rw)) continue;
      let cur = target;
      while (true) {
        if (!insideFolded(rw, cur) || insideFolded(cur, rw)) break;
        ancestors.add(cur);
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
  }
  return [...ancestors];
}

/**
 * Builds a deny-default macOS Seatbelt profile. For the same operation, later rules win:
 *   1. `(deny default)` — blocks network, process-fork, exec, IPC, and all file I/O by default.
 *   2. Minimal runtime allows required for Node.js (`process-exec*` for Node only, system libs,
 *      `/dev/null`, `/dev/urandom`, `sysctl-read`, `file-read-metadata`).
 *   3. Re-allow granted folders outermost-first (with case-insensitive write denial on nested RO grants).
 *   4. Re-deny `alwaysDenied()` (case-insensitive for APFS), intermediate parent unlink/rename,
 *      `/private/var/tmp`, `.git` & bare Git writes, and full secret-file/secret-dir parity.
 *   5. Re-allow Node's binary/libraries, `worker.mjs`, and its companion rules/framing files last.
 */
export function buildMacProfile(grants: GrantSpec[], workerPath: string, denied: string[], strict = true): string {
  const nodeExec = realTarget(process.execPath);
  const workerReal = realTarget(workerPath);
  const workerFiles = [workerReal, ...workerCompanionFiles(workerReal)];
  const ordered = grants.map((g) => ({ path: g.path, mode: g.mode })).sort((a, b) => a.path.length - b.path.length);
  const writableGrants = ordered.filter((g) => g.mode === "write").map((g) => g.path);
  const readonlyGrants = ordered.filter((g) => g.mode !== "write").map((g) => g.path);

  const lines: string[] = [
    ...macosDenyDefaultNodeBase(nodeExec),
  ];

  // When strict === false (probe fallback for unusual system layouts), allow reading system dirs
  // outside personal folders while keeping personal/tmp/var-tmp/network/writes strictly denied.
  if (!strict) {
    lines.push(
      "(allow file-read-data (subpath \"/opt\") (subpath \"/usr/local\") (subpath \"/Library\"))",
      "(deny file-read-data (subpath \"/Library/Keychains\"))",
    );
  }

  // Always close `/private/tmp`, `/private/var/tmp`, `/private/var/folders`, and `/private/var/root`
  // unless explicitly granted below.
  lines.push(
    "(deny file-read-data file-write* (subpath \"/private/tmp\") (subpath \"/private/var/tmp\") (subpath \"/private/var/folders\") (subpath \"/private/var/root\"))",
  );

  // Grant shared folders outermost-first; nested read-only folders re-deny writes case-insensitively.
  for (const g of ordered) {
    const p = quote(g.path);
    if (g.mode === "write") {
      lines.push(`(allow file-read-data file-write* (subpath ${p}))`);
    } else {
      lines.push(`(allow file-read-data (subpath ${p}))`, `(deny file-write* (regex ${ciSubpathRegex(g.path)}))`);
    }
  }

  // Case-insensitive deny for alwaysDenied() paths (APFS safe).
  if (denied.length) {
    lines.push(`(deny file-read-data file-write* ${denied.map((p) => `(regex ${ciSubpathRegex(p)})`).join(" ")})`);
  }

  // Case-insensitive POSIX ERE blocks both reads and writes inside `.git` and bare `*.git` on APFS.
  lines.push(MACOS_GIT_DENY_RULE);

  // Also scan existing grants for non-`.git`-named bare Git repositories (HEAD + objects + refs).
  // Seatbelt regexes already cover `.git`, `*.git`, `SECRET_DIRS`, and `isSecretFile` at any depth,
  // so `bareGitOnly: true` avoids silently denying ordinary deep folders or `node_modules`.
  const bareGitDirs: string[] = [];
  const unscannedDirs: string[] = [];
  for (const g of ordered) {
    if (fs.existsSync(g.path)) {
      const scan = findSandboxShadows(g.path, { bareGitOnly: true });
      for (const dir of scan.bareGitDirs) {
        if (hasUnsafePathChars(dir)) throw new Error("The shared folder could not be inspected safely.");
        bareGitDirs.push(dir);
      }
      for (const dir of scan.unscannedDirs) {
        if (hasUnsafePathChars(dir)) throw new Error("The shared folder could not be inspected safely.");
        unscannedDirs.push(dir);
        lines.push(`(deny file-read-data file-write* (regex ${ciSubpathRegex(dir)}))`);
      }
    }
  }
  const uniqBareGitDirs = [...new Set(bareGitDirs)];
  const uniqUnscannedDirs = [...new Set(unscannedDirs)];
  if (uniqBareGitDirs.length) {
    lines.push(`(deny file-read-data file-write* ${uniqBareGitDirs.map((d) => `(regex ${ciSubpathRegex(d)})`).join(" ")})`);
  }

  // Prevent renaming/unlinking intermediate ancestor directories between writable grants and
  // nested read-only grants, alwaysDenied() subtrees, bare Git repos, or unscanned subtrees
  // (which would move them out from under deny rules).
  const pinnedAncestors = protectedAncestors(writableGrants, [...readonlyGrants, ...denied, ...uniqBareGitDirs, ...uniqUnscannedDirs]);
  if (pinnedAncestors.length) {
    lines.push(`(deny file-write-unlink ${pinnedAncestors.map((p) => `(regex ${ciExactRegex(p)})`).join(" ")})`);
  }

  // Full secret-directory and secret-file parity with server/files/rules.mjs.
  for (const grant of ordered) lines.push(`(deny file-write-mode process-exec* (regex ${ciSubpathRegex(grant.path)}))`);
  lines.push(...secretFileSeatbeltRules(), ...macosKeychainDenyLines());

  // Last, so worker.mjs, its companion rules/framing files, and Node remain readable even when under a denied tree.
  const workerLiterals = workerFiles.map((f) => `(literal ${quote(f)})`).join(" ");
  lines.push(`(allow file-read-data ${workerLiterals} ${nodeReads().map((p) => `(subpath ${quote(p)})`).join(" ")})`);
  return lines.join("\n");
}

export const macosSandboxDriver: SandboxDriver = {
  engine: "macos-seatbelt",
  label: "macOS Seatbelt",
  strictDeniedSample: "/private/etc/hosts",

  available() {
    if (process.platform !== "darwin") {
      return { ok: false, reason: "Not running on macOS.", remediation: "" };
    }
    if (!fs.existsSync(SANDBOX_EXEC)) {
      return {
        ok: false,
        reason: "/usr/bin/sandbox-exec was not found on this Mac.",
        remediation: "Restore macOS system binaries or run on a standard macOS installation.",
      };
    }
    return { ok: true };
  },

  spawnSpec(grants, workerPath, configJson, { strict, denied }): SpawnSpec {
    return {
      command: SANDBOX_EXEC,
      args: ["-p", buildMacProfile(grants, workerPath, denied, strict), process.execPath, "--disable-sigusr1", workerPath, configJson],
      cwd: "/",
      env: { PATH: "/usr/bin:/bin" },
    };
  },
};
