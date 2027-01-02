import { spawnSync } from "node:child_process";
import { accessVerdict, networkNamespaceVerdict, probeOutput } from "./sandbox-evidence.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BRAND, envName } from "../../shared/brand.ts";
import { alwaysDenied, APP_ROOT, inside, insideFolded, isAlwaysDenied, realTarget } from "../files/paths.ts";
import { ciExactRegex, protectedAncestors, ciRegexLiteral, ciSubpathRegex, nodeReads, quoteSeatbelt, seatbeltRegex, secretFileSeatbeltRules } from "../files/sandbox/macos.ts";
import { claudeConfigDir } from "../broker/claude-invocation.ts";
import { DATA_DIR } from "../store/data-dir.ts";
import { brokerDirectory, privateDir } from "../store/private.ts";
import {
  SANDBOX_EXEC,
  SANDBOX_SIGNAL_RULES,
  type ProcessSandboxEngine,
  type WrappedSpawn,
  VAULT_PRIVATE_FILES,
  ENV_TEMPLATE_REGEX,
  findBwrap,
  safeNodeMounts,
  macosAncestorMetadataLines,
  macosVaultDenyLines,
  macosPersonalDocPaths,
  macosDenyDefaultNodeBase,
  macosKeychainDenyLines,
  ownNodeReadLines,
  canonicalParent,
  pinRoots,
  writeAllowlistLines,
  macosAllowDefaultBase,
  macosServiceRestrictions,
  MACOS_GIT_DENY_RULE,
  applyBwrapShadows,
  bwrapBaseArgs,
  probeRemediation,
  sandboxRemediation,
  withoutEngine,
  detectProcessSandboxEngine,
  stripLinuxSecretEnv,
  bwrapEnvArgs,
  LINUX_OFFLINE_SYSTEM_RO_MOUNTS,
  LINUX_TLS_SYSTEM_RO_MOUNTS,
  LINUX_SYSTEM_RO_MOUNTS,
} from "./sandbox-platform.ts";
export {
  type ProcessSandboxEngine,
  type WrappedSpawn,
  detectProcessSandboxEngine,
  spawnWrapped,
} from "./sandbox-platform.ts";

// Shared OS process-sandbox profile builders & wrappers for macOS Seatbelt and Linux Bubblewrap.
//
// Moves OS confinement beyond the file worker so EVERY agent-driven process runs inside an OS sandbox:
//  1. `claude-code`          — Claude Code subprocess (denies vault.enc, DATA_DIR except its private
//                              `claude-config`, `claude-work`, `claude-tmp`, and single-turn `runDir`,
//                              key dirs, personal docs, and `/usr/bin/security`).
//  2. `ml-worker`            — Voice (Whisper/tinyasr/Kokoro) & Memory (E5-small/SQLite) workers: true `(deny default)`
//                              + `(deny network*)` / `bwrap --unshare-all` for their entire lifetime.
//  3. `egress-worker`        — Zero-dependency offline HTTP/mail workers (`http-worker.mjs`, `mail-relay.mjs`).
//  4. `computer-use`         — `agent-desktop` & native observer helpers: `(deny network*)` + Keychain +
//                              DATA_DIR + key dirs denied while permitting local Accessibility/WindowServer IPC.
//  5. `runtime`              — Main agent runtime process spawned by the Vault Broker supervisor:
//                              denies vault.enc, vault.key, Keychain/Secret Service, and host key dirs.
//  6. `disclosure-reviewer`  — Native C++ GGUF disclosure classifier (zero network, zero writes, read-only weights).
//  7. `run-guest`            — Gondolin host VM monitor & controller (separate profiles and work dirs).

// Child-specific local sockets, when required, are admitted after these denies.
const OFFLINE_NETWORK = [
  "(deny network*)", "(deny network-outbound)", "(deny network-inbound)", "(deny network-bind)",
  '(deny mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.mDNSResponder"))',
];

function executableReadRules(executable?: string, opts: { includeTlsAndResolver?: boolean } = {}) {
  const safeDevs = '(literal "/dev/null") (literal "/dev/zero") (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/dtracehelper") (regex #"^/dev/fd/")';
  const tlsAndResolver = opts.includeTlsAndResolver
    ? ' (subpath "/private/etc/ssl") (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf")'
    : "";
  return [
    "(deny file-read-data file-map-executable)",
    `(allow file-read-data file-map-executable (literal "/") (subpath "/Library/Apple") (subpath "/System") (subpath "/usr/lib") (subpath "/usr/bin") (subpath "/bin") (subpath "/usr/share") (subpath "/private/var/db/dyld") ${safeDevs}${tlsAndResolver} (literal "/private/etc/localtime"))`,
    `(allow file-read-data file-map-executable ${nodeReads().map((p) => `(subpath ${quoteSeatbelt(p)})`).join(" ")}${executable ? ` (literal ${quoteSeatbelt(realTarget(executable))})` : ""})`,
  ];
}

// ============================================================================
// 1. Claude Code subprocess (`claude-code`)
// ============================================================================

export interface ClaudeCodeSandboxOptions {
  /** Absolute path to the `claude` CLI binary. */
  binaryPath: string;
  /** Broker-selected private work directory. */
  workDir: string;
  /** Read-only snapshot for this invocation. */
  runDir?: string;
  /** Unswitch-owned directory for the official CLI login. */
  claudeConfigDir?: string;
  /** The subscription gateway accepts provider HTTPS and this turn’s exact MCP route (`F319`). */
  gatewayPort: number;
  /** Linux Unix socket path for `claude-relay.mjs` (required on Linux). */
  gatewaySocket?: string;
  /** Only the broker-selected login command starts the CLI’s private OAuth callback. */
  login?: boolean;
  /** A temp folder of its own (its `TMPDIR`). */
  tmpDir?: string;
  dataDir?: string;
  appRoot?: string;
  homeDir?: string;
  /** Additive paths appended to `alwaysDenied()` (never replaces the base deny list, `F318`). */
  extraDenied?: string[];
  existingPaths?: Set<string>;
}

/** Builds a macOS Seatbelt profile confining the Claude Code CLI subprocess. */
export function buildClaudeCodeMacProfile(opts: ClaudeCodeSandboxOptions): string {
  if (!Number.isInteger(opts.gatewayPort) || opts.gatewayPort < 1 || opts.gatewayPort > 65535) {
    throw new Error("Claude Code sandbox requires a valid local gatewayPort.");
  }
  const home = realTarget(opts.homeDir ?? os.homedir());
  const dataDir = realTarget(opts.dataDir ?? DATA_DIR);
  const appRoot = realTarget(opts.appRoot ?? APP_ROOT);
  const workDirReal = canonicalParent(opts.workDir);
  const runDirReal = opts.runDir ? canonicalParent(opts.runDir) : null;
  const claudeDir = canonicalParent(opts.claudeConfigDir ?? claudeConfigDir(dataDir));

  // Keep the full alwaysDenied() list intact; Claude's dedicated config directory sits under DATA_DIR
  // and is explicitly reopened below (`F243`, `F318`).
  const denied = [
    ...new Set([
      ...alwaysDenied(),
      ...(opts.extraDenied ?? []),
      dataDir,
      appRoot,
      ...macosPersonalDocPaths(home),
    ].map((p) => realTarget(p))),
  ];

  const lines: string[] = [
    ...macosAllowDefaultBase(),
    ...executableReadRules(opts.binaryPath, { includeTlsAndResolver: true }),
    // macOS resolves /etc/localtime and /usr/share/zoneinfo into this system database.
    // Bun's date formatter can crash or spin on startup if it cannot read the zone.
    '(allow file-read-data (subpath "/private/var/db/timezone"))',
    ...macosKeychainDenyLines(home, true),
    // It writes only in its own private config, persistent claude-work, and temp folders (opened below).
    ...writeAllowlistLines([]),
    // Deny DATA_DIR (including vault.enc, vault.key, state.json, sibling runs), APP_ROOT, key dirs, and personal docs.
    `(deny file-read* file-write* ${denied.map((p) => `(regex ${ciSubpathRegex(p)})`).join(" ")})`,
    ...ownNodeReadLines(denied),
    ...macosAncestorMetadataLines([claudeDir, workDirReal, opts.tmpDir, runDirReal, ...nodeReads()], { canonicalize: canonicalParent }),
    // Deny secret files anywhere outside Claude's own config.
    ...secretFileSeatbeltRules(),
    MACOS_GIT_DENY_RULE,
    // Its dedicated configuration and scratch are writable. Turn files are read-only.
    `(allow file-read* file-read-data file-write* (subpath ${quoteSeatbelt(claudeDir)}) (subpath ${quoteSeatbelt(workDirReal)})${opts.tmpDir ? ` (subpath ${quoteSeatbelt(canonicalParent(opts.tmpDir))})` : ""})`,
  ];
  lines.push(...pinRoots(workDirReal, claudeDir, opts.tmpDir, runDirReal));
  if (runDirReal) {
    lines.push(`(allow file-read-data file-read-metadata (subpath ${quoteSeatbelt(runDirReal)}))`);
  }

  // Re-deny vault files explicitly last as defense-in-depth in case DATA_DIR overlaps anything.
  lines.push(...macosVaultDenyLines(dataDir));

  lines.push(...OFFLINE_NETWORK);
  lines.push(`(allow network-outbound (remote tcp "localhost:${opts.gatewayPort}"))`);

  if (opts.login) {
    // The official CLI starts a loopback listener even when using its printed manual-code URL.
    // Only this fixed login command can listen. The trusted UI opens the provider's hosted URL.
    lines.push('(allow network-bind (local tcp "localhost:*"))', '(allow network-inbound (local tcp "localhost:*"))',
      '(deny process-exec* (literal "/usr/bin/open"))');
  }
  return lines.join("\n");
}

/** Builds Linux Bubblewrap argv confining the Claude Code CLI subprocess. */
export function buildClaudeCodeBwrapArgs(
  cliArgs: string[],
  env: Record<string, string>,
  opts: ClaudeCodeSandboxOptions,
): string[] {
  if (!Number.isInteger(opts.gatewayPort) || opts.gatewayPort < 1 || opts.gatewayPort > 65535 || !opts.gatewaySocket) {
    throw new Error("Claude Code Linux sandbox requires gatewaySocket and gatewayPort.");
  }
  const home = realTarget(opts.homeDir ?? os.homedir());
  const workDirReal = realTarget(opts.workDir);
  const runDirReal = opts.runDir ? realTarget(opts.runDir) : null;
  const claudeDir = realTarget(opts.claudeConfigDir ?? claudeConfigDir(opts.dataDir ?? DATA_DIR));
  const binReal = realTarget(opts.binaryPath);
  const exists = (p: string) => (opts.existingPaths ? opts.existingPaths.has(p) : fs.existsSync(p));
  const cleanEnv = stripLinuxSecretEnv(env);

  const args: string[] = [
    ...bwrapBaseArgs({ env: cleanEnv, tmpfsTmp: 67108864 }),
    "--size", "67108864", "--tmpfs", home,
    "--chdir", workDirReal,
  ];

  for (const sysPath of LINUX_SYSTEM_RO_MOUNTS) {
    if (exists(sysPath)) args.push("--ro-bind", sysPath, sysPath);
  }
  const nodeExec = realTarget(process.execPath);
  for (const file of safeNodeMounts(nodeExec, alwaysDenied().map(realTarget), exists)) {
    args.push("--ro-bind", file, file);
  }
  if (exists(binReal)) args.push("--ro-bind", binReal, binReal);
  // Mount ONLY Claude's own config, empty workDir, and the single per-turn runDir (RO).
  if (exists(claudeDir)) args.push("--bind", claudeDir, claudeDir);
  if (exists(workDirReal)) args.push("--bind", workDirReal, workDirReal);
  if (opts.tmpDir && exists(realTarget(opts.tmpDir))) args.push("--bind", realTarget(opts.tmpDir), realTarget(opts.tmpDir));
  if (runDirReal && exists(runDirReal)) args.push("--ro-bind", runDirReal, runDirReal);

  const relay = path.join(APP_ROOT, "server/broker/claude-relay.mjs");
  args.push("--ro-bind", opts.gatewaySocket, "/run/unswitch-gateway", "--ro-bind", relay, "/run/claude-relay.mjs",
    "--remount-ro", "/", "--", realTarget(process.execPath), "--disable-sigusr1", "/run/claude-relay.mjs", "/run/unswitch-gateway", String(opts.gatewayPort), binReal, ...cliArgs);
  return args;
}

export function wrapClaudeCodeCommand(
  cliArgs: string[],
  env: Record<string, string>,
  opts: ClaudeCodeSandboxOptions,
): WrappedSpawn {
  const engine = detectProcessSandboxEngine();
  if (engine === "macos-seatbelt") {
    const profile = buildClaudeCodeMacProfile(opts);
    return {
      command: SANDBOX_EXEC,
      args: ["-p", profile, opts.binaryPath, ...cliArgs],
      env,
      engine,
      profile,
    };
  }
  if (engine === "linux-bwrap") {
    const bwrap = findBwrap() ?? "/usr/bin/bwrap";
    return {
      command: bwrap,
      args: buildClaudeCodeBwrapArgs(cliArgs, env, opts),
      env: stripLinuxSecretEnv(env),
      engine,
    };
  }
  return withoutEngine("claude-code", "Claude Code");
}

// ============================================================================
// 2. Voice & Memory ML Workers (`ml-worker`)
// ============================================================================

export interface MlWorkerSandboxOptions {
  workerPath: string;
  /** Optional model cache directory. Omit for zero-write workers (e.g. document rendering). */
  cacheDir?: string;
  /** Extra writable directories needed by the worker (e.g., `<DATA_DIR>/memory-index` for SQLite). */
  extraWriteDirs?: string[];
  /** Extra Node CLI flags (e.g. `--max-old-space-size=256`). */
  nodeArgs?: string[];
  appRoot?: string;
  dataDir?: string;
  homeDir?: string;
  nodePath?: string;
  existingPaths?: Set<string>;
}

/**
 * Builds a true `(deny default)` macOS Seatbelt profile for local ML and document workers.
 * Always enforces `(deny network*)` at the kernel level — model downloads happen outside the worker.
 */
export function buildMlWorkerMacProfile(opts: MlWorkerSandboxOptions): string {
  const nodeExec = realTarget(opts.nodePath ?? process.execPath);
  const workerReal = realTarget(opts.workerPath);
  const appRoot = realTarget(opts.appRoot ?? APP_ROOT);
  const cacheReal = opts.cacheDir ? canonicalParent(opts.cacheDir) : undefined;
  const extraWrite = (opts.extraWriteDirs ?? []).map((p) => canonicalParent(p));
  const home = realTarget(opts.homeDir ?? os.homedir());
  const dataDir = realTarget(opts.dataDir ?? DATA_DIR);

  const lines: string[] = [
    ...macosDenyDefaultNodeBase(nodeExec, { networkLines: OFFLINE_NETWORK, allowDynamicCodeGen: true }),

    // Read-only access to app code + native ML addons (`onnxruntime-node`, `better-sqlite3`, `@huggingface/transformers`).
    `(allow file-read-data file-map-executable (literal ${quoteSeatbelt(workerReal)}) (subpath ${quoteSeatbelt(path.join(appRoot, "server"))}) (subpath ${quoteSeatbelt(path.join(appRoot, "shared"))}) (subpath ${quoteSeatbelt(path.join(appRoot, "node_modules"))}) (literal ${quoteSeatbelt(path.join(appRoot, "package.json"))}))`,
  ];

  // Model cache directory is strictly read-only inside the worker.
  if (cacheReal) {
    lines.push(`(allow file-read-data (subpath ${quoteSeatbelt(cacheReal)}))`);
  }

  for (const dir of extraWrite) {
    lines.push(`(allow file-read-data file-write* (subpath ${quoteSeatbelt(dir)}))`);
  }

  lines.push(...pinRoots(cacheReal, ...extraWrite));
  // Defense-in-depth explicit denies for vault files and Keychain.
  lines.push(
    ...macosKeychainDenyLines(home, true),
    ...macosVaultDenyLines(dataDir),
  );

  return lines.join("\n");
}

/** Builds Linux Bubblewrap argv for local ML and document workers (always offline with `--unshare-all`). */
export function buildMlWorkerBwrapArgs(
  configJson: string,
  env: Record<string, string>,
  opts: MlWorkerSandboxOptions,
): string[] {
  const nodePath = realTarget(opts.nodePath ?? process.execPath);
  const workerReal = realTarget(opts.workerPath);
  const appRoot = realTarget(opts.appRoot ?? APP_ROOT);
  const cacheReal = opts.cacheDir ? realTarget(opts.cacheDir) : undefined;
  const exists = (p: string) => (opts.existingPaths ? opts.existingPaths.has(p) : fs.existsSync(p));
  const cleanEnv = stripLinuxSecretEnv(env);
  const extraNodeArgs = opts.nodeArgs ?? [];

  const args: string[] = bwrapBaseArgs({
    env: cleanEnv,
    tmpfsTmp: cacheReal || (opts.extraWriteDirs && opts.extraWriteDirs.length) ? 67108864 : "ro",
    chdir: "/",
  });

  for (const sysPath of LINUX_OFFLINE_SYSTEM_RO_MOUNTS) {
    if (exists(sysPath)) args.push("--ro-bind", sysPath, sysPath);
  }
  for (const file of safeNodeMounts(nodePath, alwaysDenied().map(realTarget), exists)) {
    args.push("--ro-bind", file, file);
  }
  for (const sub of ["server", "shared", "node_modules", "package.json"]) {
    const full = path.join(appRoot, sub);
    if (exists(full)) args.push("--ro-bind", full, full);
  }
  args.push("--ro-bind", workerReal, workerReal);
  if (cacheReal) {
    args.push("--ro-bind", cacheReal, cacheReal);
  }
  for (const dir of opts.extraWriteDirs ?? []) {
    const real = realTarget(dir);
    if (exists(real)) args.push("--bind", real, real);
  }

  args.push("--remount-ro", "/", "--", nodePath, "--disable-sigusr1", ...extraNodeArgs, workerReal, ...(configJson ? [configJson] : []));
  return args;
}

export function wrapMlWorkerCommand(
  configJson: string,
  env: Record<string, string>,
  opts: MlWorkerSandboxOptions,
): WrappedSpawn {
  const engine = detectProcessSandboxEngine();
  const nodeExec = realTarget(opts.nodePath ?? process.execPath);
  const extraNodeArgs = opts.nodeArgs ?? [];
  if (engine === "macos-seatbelt") {
    const profile = buildMlWorkerMacProfile(opts);
    return {
      command: SANDBOX_EXEC,
      args: ["-p", profile, nodeExec, "--disable-sigusr1", ...extraNodeArgs, opts.workerPath, ...(configJson ? [configJson] : [])],
      env,
      engine,
      profile,
    };
  }
  if (engine === "linux-bwrap") {
    const bwrap = findBwrap() ?? "/usr/bin/bwrap";
    return {
      command: bwrap,
      args: buildMlWorkerBwrapArgs(configJson, env, opts),
      env: stripLinuxSecretEnv(env),
      engine,
    };
  }
  return withoutEngine("ml-worker", "The local voice and memory models");
}

// ============================================================================
// 3. Minimal Offline Egress Workers (`http-worker.mjs`, `mail-relay.mjs`)
// ============================================================================

export interface EgressWorkerSandboxOptions {
  dataDir?: string;
  homeDir?: string;
  nodePath?: string;
  nodeArgs?: string[];
  existingPaths?: Set<string>;
}

/**
 * Minimal `(deny default)` macOS Seatbelt profile for zero-dependency broker egress workers.
 * Grants read access ONLY to Node itself and the single worker script — never `server/`, `shared/`, or `node_modules/`.
 */
export function buildEgressWorkerMacProfile(workerPath: string, opts: EgressWorkerSandboxOptions = {}): string {
  const nodeExec = realTarget(opts.nodePath ?? process.execPath);
  const workerReal = realTarget(workerPath);
  const home = realTarget(opts.homeDir ?? os.homedir());
  const dataDir = realTarget(opts.dataDir ?? DATA_DIR);
  return [
    ...macosDenyDefaultNodeBase(nodeExec, { networkLines: OFFLINE_NETWORK }),
    `(allow file-read-data (literal ${quoteSeatbelt(workerReal)}))`,
    ...macosKeychainDenyLines(home, true),
    ...macosVaultDenyLines(dataDir),
  ].join("\n");
}

/** Minimal Linux Bubblewrap argv for zero-dependency offline egress workers (`--unshare-all`, single script mount). */
export function buildEgressWorkerBwrapArgs(workerPath: string, opts: EgressWorkerSandboxOptions = {}): string[] {
  const nodePath = realTarget(opts.nodePath ?? process.execPath);
  const workerReal = realTarget(workerPath);
  const exists = (p: string) => (opts.existingPaths ? opts.existingPaths.has(p) : fs.existsSync(p));
  const extraNodeArgs = opts.nodeArgs ?? ["--max-old-space-size=128"];
  const args: string[] = bwrapBaseArgs({ env: { LANG: "C" }, chdir: "/" });
  for (const sysPath of LINUX_TLS_SYSTEM_RO_MOUNTS) {
    if (exists(sysPath)) args.push("--ro-bind", sysPath, sysPath);
  }
  for (const file of safeNodeMounts(nodePath, alwaysDenied().map(realTarget), exists)) {
    args.push("--ro-bind", file, file);
  }
  args.push("--ro-bind", workerReal, workerReal, "--remount-ro", "/", "--", nodePath, "--disable-sigusr1", ...extraNodeArgs, workerReal);
  return args;
}

export function wrapEgressWorkerCommand(workerPath: string, opts: EgressWorkerSandboxOptions = {}): WrappedSpawn {
  const engine = detectProcessSandboxEngine();
  const nodeExec = realTarget(opts.nodePath ?? process.execPath);
  const extraNodeArgs = opts.nodeArgs ?? ["--max-old-space-size=128"];
  if (engine === "macos-seatbelt") {
    const profile = buildEgressWorkerMacProfile(workerPath, opts);
    return {
      command: SANDBOX_EXEC,
      // Homebrew's Node trusts the certificates in Homebrew's OpenSSL folder, which this profile keeps
      // closed. Every Node carries its own list, so name that one and each build trusts the same.
      args: ["-p", profile, nodeExec, "--disable-sigusr1", "--use-bundled-ca", ...extraNodeArgs, workerPath],
      env: { LANG: "C" },
      engine,
      profile,
    };
  }
  if (engine === "linux-bwrap") {
    const bwrap = findBwrap() ?? "/usr/bin/bwrap";
    return {
      command: bwrap,
      args: buildEgressWorkerBwrapArgs(workerPath, opts),
      env: { LANG: "C" },
      engine,
    };
  }
  return withoutEngine("egress-worker", "Isolated network workers");
}

// ============================================================================
// 4. Computer Use helper (`agent-desktop`)
// ============================================================================

export interface ComputerUseSandboxOptions {
  /** Isolated per-invocation state folder for agent-desktop (`<DATA_DIR>/child-work/ad-*`). */
  agentDesktopHome?: string;
  /** The resolved `agent-desktop` binary. `wrapComputerUseCommand` fills this in. */
  binaryPath?: string;
  /** A temp folder of its own (its `TMPDIR`). */
  tmpDir?: string;
  dataDir?: string;
  appRoot?: string;
  homeDir?: string;
  /** Additive paths appended to `alwaysDenied()` (never replaces the base deny list, `F318`). */
  extraDenied?: string[];
  /** Narrow opt-in ONLY for broker app-bundle lookup (`resolveInstalledMacApp`): allows reading `Contents/Info.plist` under Applications dirs. */
  allowAppInfoPlistRead?: boolean;
  /** Narrow opt-in ONLY for broker `screenshot` invocations: allows `agent-desktop` to exec `/usr/sbin/screencapture`. */
  allowScreencapture?: boolean;
  /** Test-only virtual path existence set for deterministic Linux argv tests on any host. */
  existingPaths?: Set<string>;
}

/**
 * Builds a macOS Seatbelt profile for `agent-desktop`: keeps local Accessibility / WindowServer
 * working while kernel-denying ALL network, macOS Keychain, DATA_DIR/vault.enc, and host key dirs.
 */
const COMPUTER_USE_PREFERENCE_DOMAINS = [
  "com.apple.universalaccess",
  ".GlobalPreferences",
  "kCFPreferencesAnyApplication",
  "com.apple.CoreGraphics",
  "com.apple.HIToolbox",
  "com.apple.Accessibility",
  "com.apple.AppKit",
] as const;

/** Returns the declared shebang interpreter path if `bin` is a `#!` script, or null for native binaries. */
function readShebangInterpreter(bin: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(bin, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const buf = Buffer.alloc(160);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n < 3 || buf[0] !== 0x23 || buf[1] !== 0x21) return null;
    const line = buf.subarray(2, n).toString("utf8").split(/\r?\n/, 1)[0]?.trim() ?? "";
    const interp = line.split(/\s+/, 1)[0] ?? "";
    return interp.startsWith("/") ? interp : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best-effort fd cleanup */
      }
    }
  }
}

function appInfoPlistReadRules(home: string): string[] {
  const roots = [
    "/Applications",
    "/System/Applications",
    "/System/Volumes/Preboot/Cryptexes/App/System/Applications",
    "/System/Library/CoreServices",
    path.join(home, "Applications"),
  ];
  const suffix = "([^/]+/)?([^/]+/)?[^/]+\\.[aA][pP][pP]/[cC][oO][nN][tT][eE][nN][tT][sS]/[iI][nN][fF][oO]\\.[pP][lL][iI][sS][tT]$";
  return [
    `(allow file-read-data ${roots.map((r) => `(regex ${seatbeltRegex(`^${ciRegexLiteral(r)}/${suffix}`)})`).join(" ")})`,
  ];
}

export function buildComputerUseMacProfile(opts: ComputerUseSandboxOptions = {}): string {
  const home = realTarget(opts.homeDir ?? os.homedir());
  const dataDir = realTarget(opts.dataDir ?? DATA_DIR);
  const appRoot = realTarget(opts.appRoot ?? APP_ROOT);
  const adHome = opts.agentDesktopHome ? canonicalParent(opts.agentDesktopHome) : null;
  const uid = adHome && typeof process.getuid === "function" ? process.getuid() : null;
  const lockDir = uid !== null && Number.isInteger(uid) && uid >= 0 ? `/private/tmp/agent-desktop-${uid}` : null;
  const denied = [...new Set([...alwaysDenied(), ...(opts.extraDenied ?? []), ...macosPersonalDocPaths(home), dataDir, appRoot].map((p) => realTarget(p)))];

  const lines: string[] = [
    ...macosAllowDefaultBase({
      allowProcessInfo: true,
      allowDesktopMach: true,
      allowIokit: true,
      allowedPreferenceDomains: COMPUTER_USE_PREFERENCE_DOMAINS,
    }),
    ...executableReadRules(opts.binaryPath),
    ...(opts.allowAppInfoPlistRead ? appInfoPlistReadRules(home) : []),
    ...macosKeychainDenyLines(home, true),
    // It writes only in its own state folder (opened below), its temp folder, and agent-desktop's per-user interaction lock dir.
    // Launching apps via LaunchServices (`lsopen`) and Apple Events are denied by macosAllowDefaultBase.
    ...writeAllowlistLines([]),
    ...OFFLINE_NETWORK,
    `(deny file-read* file-read-data file-map-executable file-write* ${denied.map((p) => `(regex ${ciSubpathRegex(p)})`).join(" ")})`,
  ];
  for (const dir of [adHome, opts.tmpDir, lockDir]) {
    if (dir) lines.push(`(allow file-read* file-read-data file-write* (subpath ${quoteSeatbelt(canonicalParent(dir))}))`);
  }
  if (lockDir) {
    const lockReal = canonicalParent(lockDir);
    lines.push(
      `(allow network-bind network-inbound network-outbound (local unix-socket (subpath ${quoteSeatbelt(lockReal)})))`,
      `(allow network-outbound (remote unix-socket (subpath ${quoteSeatbelt(lockReal)})))`,
    );
  }
  // agent-desktop canonicalizes AGENT_DESKTOP_HOME (`lstat` on every ancestor directory, including
  // `dataDir` and `dataDir/child-work`) and accesses `/private/tmp/agent-desktop-<uid>` for its
  // per-user advisory interaction lock. Allow literal `file-read-metadata` traversal only on those
  // exact parent paths — never `file-read-data`, directory listings, or writes outside those subpaths.
  lines.push(...macosAncestorMetadataLines([adHome, opts.tmpDir, lockDir, opts.binaryPath], { canonicalize: canonicalParent }));
  lines.push(...pinRoots(adHome, opts.tmpDir, lockDir));
  lines.push("(deny process-exec*)");
  // The helper ships inside the installed bundle, which the deny above covers. That one file is
  // given back for reading and running; nothing else in the bundle or on disk is executable.
  if (opts.binaryPath) {
    const bin = realTarget(opts.binaryPath);
    lines.push(`(allow file-read* file-read-data file-map-executable process-exec* (literal ${quoteSeatbelt(bin)}))`, `(deny file-write* (literal ${quoteSeatbelt(bin)}))`);
    const interp = readShebangInterpreter(bin);
    if (interp) {
      const resolvedInterp = realTarget(interp);
      const interpBins = resolvedInterp === "/bin/sh" ? ["/bin/sh", "/bin/bash", "/bin/dash"] : [resolvedInterp];
      for (const b of interpBins) {
        lines.push(`(allow file-read* file-read-data file-map-executable process-exec* (literal ${quoteSeatbelt(b)}))`);
      }
    }
  }
  if (opts.allowScreencapture) {
    lines.push(
      '(allow file-read* file-read-data file-map-executable process-exec* (literal "/usr/sbin/screencapture"))',
      '(allow user-preference-read (preference-domain "com.apple.screencapture"))',
    );
  }
  lines.push(...secretFileSeatbeltRules(), ...macosVaultDenyLines(dataDir, "file-read* file-read-data file-map-executable file-write*"));
  return lines.join("\n");
}

/** Builds Linux Bubblewrap argv confining `agent-desktop` with offline namespaces and narrow desktop IPC sockets. */
export function buildComputerUseBwrapArgs(
  binary: string,
  cmdArgs: string[],
  env: Record<string, string>,
  opts: ComputerUseSandboxOptions = {},
): string[] {
  const binReal = realTarget(binary);
  const exists = (p: string) => (opts.existingPaths ? opts.existingPaths.has(p) : fs.existsSync(p));
  const cleanEnv = stripLinuxSecretEnv(env);
  const tmpReal = opts.tmpDir ? realTarget(opts.tmpDir) : undefined;
  const homeReal = opts.agentDesktopHome ? realTarget(opts.agentDesktopHome) : undefined;

  const args: string[] = [
    ...bwrapBaseArgs({ env: cleanEnv, tmpfsTmp: 67108864, chdir: tmpReal ?? "/" }),
  ];

  for (const sysPath of [...LINUX_OFFLINE_SYSTEM_RO_MOUNTS, "/etc/machine-id", "/etc/fonts", "/etc/xdg"]) {
    if (exists(sysPath)) args.push("--ro-bind", sysPath, sysPath);
  }
  if (exists(binReal)) args.push("--ro-bind", binReal, binReal);
  // Some npm/GitHub builds ship sibling `agent-desktop*` helper binaries/libs beside the entry binary.
  if (!opts.existingPaths) {
    const binDir = path.dirname(binReal);
    try {
      for (const ent of fs.readdirSync(binDir, { withFileTypes: true })) {
        if (!ent.name.startsWith("agent-desktop")) continue;
        const full = path.join(binDir, ent.name);
        if (full !== binReal && ent.isFile()) args.push("--ro-bind", full, full);
      }
    } catch {
      // Directory scan unavailable; binReal itself is already bound above.
    }
  }
  if (homeReal && exists(homeReal)) args.push("--bind", homeReal, homeReal);
  if (tmpReal && exists(tmpReal)) args.push("--bind", tmpReal, tmpReal);

  // Narrow desktop IPC sockets ONLY (explicitly never bind `$XDG_RUNTIME_DIR/bus` / D-Bus Secret Service).
  const xdgRuntime = env.XDG_RUNTIME_DIR?.trim() || "";
  if (xdgRuntime.startsWith("/")) {
    const atSpiDir = path.posix.join(xdgRuntime, "at-spi");
    if (exists(atSpiDir)) args.push("--bind", atSpiDir, atSpiDir);
    const atSpiAddr = env.AT_SPI_BUS_ADDRESS?.trim() || "";
    if (atSpiAddr.startsWith("unix:path=")) {
      const sock = atSpiAddr.slice("unix:path=".length).split(",")[0]?.trim() || "";
      if (sock && inside(xdgRuntime, sock, false) && sock !== path.posix.join(xdgRuntime, "bus") && exists(sock)) {
        args.push("--bind", sock, sock);
      }
    }
    const wayland = env.WAYLAND_DISPLAY?.trim() || "";
    if (/^[A-Za-z0-9._-]{1,64}$/.test(wayland)) {
      const waylandSock = path.posix.join(xdgRuntime, wayland);
      if (exists(waylandSock)) args.push("--bind", waylandSock, waylandSock);
    }
  }
  const display = env.DISPLAY?.trim() || "";
  if (/^:[0-9]{1,3}(?:\.[0-9]{1,2})?$/.test(display)) {
    const displayNum = display.slice(1).split(".")[0]!;
    const x11Sock = `/tmp/.X11-unix/X${displayNum}`;
    if (exists(x11Sock)) args.push("--bind", x11Sock, x11Sock);
  }
  const xauth = env.XAUTHORITY?.trim() || "";
  if (xauth.startsWith("/")) {
    const xauthReal = realTarget(xauth);
    const denied = alwaysDenied().map((p) => realTarget(p));
    if (!denied.some((d) => inside(d, xauthReal, false)) && exists(xauthReal)) {
      args.push("--ro-bind", xauthReal, xauthReal);
    }
  }

  args.push("--remount-ro", "/", "--", binReal, ...cmdArgs);
  return args;
}

export function wrapComputerUseCommand(
  binary: string,
  args: string[],
  env: Record<string, string>,
  opts: ComputerUseSandboxOptions = {},
): WrappedSpawn {
  const engine = detectProcessSandboxEngine();
  if (engine === "macos-seatbelt") {
    const profile = buildComputerUseMacProfile({ ...opts, binaryPath: binary });
    return {
      command: SANDBOX_EXEC,
      args: ["-p", profile, binary, ...args],
      env,
      engine,
      profile,
    };
  }
  if (engine === "linux-bwrap") {
    const bwrap = findBwrap() ?? "/usr/bin/bwrap";
    return {
      command: bwrap,
      args: buildComputerUseBwrapArgs(binary, args, env, opts),
      env: stripLinuxSecretEnv(env),
      engine,
    };
  }
  return withoutEngine("computer-use", "Computer Use");
}

export interface DesktopInputSandboxOptions {
  /** Resolved `unswitch-input` helper executable. */
  binaryPath?: string;
  dataDir?: string;
  appRoot?: string;
  homeDir?: string;
  /** Additive paths appended to `alwaysDenied()` (never replaces the base deny list). */
  extraDenied?: string[];
}

/**
 * Builds a strict macOS Seatbelt profile for the broker-only `unswitch-input` helper:
 * - Zero network (`OFFLINE_NETWORK`, no Unix sockets)
 * - Zero file writes (`writeAllowlistLines([])`, `/dev/null` only)
 * - Keychain, vault, personal documents, pasteboard, screen recording, and LaunchServices denied
 * - Only Accessibility / WindowServer Mach services and executing its own verified binary allowed.
 */
export function buildDesktopInputMacProfile(opts: DesktopInputSandboxOptions = {}): string {
  const home = realTarget(opts.homeDir ?? os.homedir());
  const dataDir = realTarget(opts.dataDir ?? DATA_DIR);
  const appRoot = realTarget(opts.appRoot ?? APP_ROOT);
  const denied = [
    ...new Set([
      ...alwaysDenied(),
      ...(opts.extraDenied ?? []),
      ...macosPersonalDocPaths(home),
      dataDir,
      appRoot,
    ].map((p) => realTarget(p))),
  ];

  const lines: string[] = [
    ...macosAllowDefaultBase({
      allowProcessInfo: true,
      allowDesktopMach: true,
      allowIokit: true,
      allowedPreferenceDomains: COMPUTER_USE_PREFERENCE_DOMAINS,
    }),
    ...executableReadRules(opts.binaryPath),
    ...macosKeychainDenyLines(home, true),
    ...writeAllowlistLines([]),
    ...OFFLINE_NETWORK,
    '(deny mach-lookup (global-name "com.apple.pasteboard.1") (global-name "com.apple.replayd") (global-name "com.apple.screencapture.interactive"))',
    `(deny file-read* file-read-data file-map-executable file-write* ${denied.map((p) => `(regex ${ciSubpathRegex(p)})`).join(" ")})`,
    ...macosAncestorMetadataLines([opts.binaryPath], { canonicalize: canonicalParent }),
    "(deny process-exec*)",
  ];
  if (opts.binaryPath) {
    const bin = realTarget(opts.binaryPath);
    lines.push(
      `(allow file-read* file-read-data file-map-executable process-exec* (literal ${quoteSeatbelt(bin)}))`,
      `(allow file-read* file-read-data (literal ${quoteSeatbelt(path.dirname(bin))}) (literal "/private/var/db/eligibilityd/eligibility.plist"))`,
      `(deny file-write* (literal ${quoteSeatbelt(bin)}))`,
    );
  }
  lines.push(
    ...secretFileSeatbeltRules(),
    ...macosVaultDenyLines(dataDir, "file-read* file-read-data file-map-executable file-write*"),
  );
  return lines.join("\n");
}

/** Broker-only wrapper confining `unswitch-input` under its dedicated macOS Seatbelt profile. */
export function wrapDesktopInputCommand(
  binary: string,
  args: string[],
  env: Record<string, string>,
  opts: DesktopInputSandboxOptions = {},
): WrappedSpawn {
  if (detectProcessSandboxEngine() !== "macos-seatbelt") {
    return withoutEngine("desktop-input", "The macOS fast desktop input helper");
  }
  const profile = buildDesktopInputMacProfile({ ...opts, binaryPath: binary });
  return { command: SANDBOX_EXEC, args: ["-p", profile, binary, ...args], env, engine: "macos-seatbelt", profile };
}

/** The verified EventKit helper uses the local calendar service, TCC and a
 * native confirmation alert. No network, file writes, keychain or other executables. */
export function buildCalendarMacProfile(binary: string, dataDir = DATA_DIR): string {
  const executable = realTarget(binary);
  return [
    ...macosAllowDefaultBase({ allowedPreferenceDomains: [".GlobalPreferences", "com.apple.AppKit", "com.apple.HIToolbox"] }),
    '(allow mach-lookup (global-name "com.apple.tccd") (global-name "com.apple.tccd.system") (global-name "com.apple.windowserver") (global-name "com.apple.windowserver.active") (global-name "com.apple.coreservices.launchservicesd"))',
    ...executableReadRules(executable),
    ...macosAncestorMetadataLines([executable], { canonicalize: canonicalParent }),
    "(deny process-exec*)",
    `(allow process-exec* file-read* file-map-executable (literal ${quoteSeatbelt(executable)}))`,
    // AppKit resolves the executable's directory as the main bundle when preparing NSAlert.
    `(allow file-read* file-read-data (literal ${quoteSeatbelt(path.dirname(executable))}) (literal "/private/var/db/eligibilityd/eligibility.plist"))`,
    ...OFFLINE_NETWORK,
    ...writeAllowlistLines([]),
    ...macosKeychainDenyLines(),
    ...secretFileSeatbeltRules(),
    ...macosVaultDenyLines(dataDir, "file-read* file-read-data file-map-executable file-write*"),
  ].join("\n");
}

export function wrapCalendarCommand(binary: string): WrappedSpawn {
  if (detectProcessSandboxEngine() !== "macos-seatbelt") return withoutEngine("calendar", "The Mac calendar helper");
  const profile = buildCalendarMacProfile(binary);
  return {
    command: SANDBOX_EXEC, args: ["-p", profile, binary], env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
    engine: "macos-seatbelt", profile,
  };
}

export interface ObserverFeatureAccess {
  screen: boolean;
  typing: boolean;
  clipboard: boolean;
  desktop: boolean;
}

/** The observer may use Accessibility and WindowServer, narrowed by the approved features (`F245`). Local completions use a private descriptor supplied by the broker. */
export function wrapObserverCommand(
  binary: string,
  args: string[],
  env: Record<string, string>,
  options: ComputerUseSandboxOptions & { observerFeatures?: ObserverFeatureAccess },
): WrappedSpawn {
  if (detectProcessSandboxEngine() !== "macos-seatbelt") return withoutEngine("native-observer", "The macOS screen observer");
  const featureDenies: string[] = [];
  if (options.observerFeatures) {
    const f = options.observerFeatures;
    if (!f.clipboard && !f.desktop) {
      featureDenies.push('(deny mach-lookup (global-name "com.apple.pasteboard.1"))');
    }
    if (!f.screen && !f.desktop) {
      featureDenies.push('(deny mach-lookup (global-name "com.apple.replayd") (global-name "com.apple.screencapture.interactive"))');
    }
    if (!f.typing && !f.desktop) {
      featureDenies.push('(deny mach-lookup (global-name "com.apple.iohideventsystem"))');
    }
  }
  const rules = [
    buildComputerUseMacProfile({ ...options, binaryPath: binary }),
    ...featureDenies,
    // CoreFoundation opens the executable directory itself to establish its bundle identity.
    `(allow file-read* file-read-data (literal ${quoteSeatbelt(path.dirname(realTarget(binary)))}) (literal "/private/var/db/eligibilityd/eligibility.plist"))`,
  ];
  const profile = rules.join("\n");
  return { command: SANDBOX_EXEC, args: ["-p", profile, binary, ...args], env, engine: "macos-seatbelt", profile };
}

// ============================================================================
// 5. Sandboxed Agent Runtime (`runtime` — spawned by the outside Vault Broker)
// ============================================================================

export interface RuntimeSandboxOptions {
  dataDir?: string;
  appRoot?: string;
  /** The installed app bundle, when the app root sits inside one (`UNSWITCH_APP_PATH` by default). */
  bundlePath?: string;
  /** Folders outside the data folder the runtime may write (its own temp folder). */
  writablePaths?: string[];
  homeDir?: string;
  /** Additive paths appended to `alwaysDenied()` (never replaces the base deny list, `F318`). */
  extraDenied?: string[];
  existingPaths?: Set<string>;
}

/**
 * Builds a macOS Seatbelt profile for the main agent runtime (`server/index.ts` under `UNSWITCH_ROLE=runtime`).
 * Denies vault.enc, vault.key, macOS Keychain, /usr/bin/security, and host key dirs
 * so even an in-process agent compromise cannot read stored credentials directly.
 */
const runtimeFiles = (appRoot: string) => ["server", "shared", "plugins", "skills", "dist", "node_modules", "package.json", "tsconfig.json", "tsconfig.server.json"].map((name) => path.join(appRoot, name));
const brokerFolders = ["broker-private", "mcp-home", "child-work", "browser-guest"];

/** Resolves read-only bundled `esbuild` helper binaries strictly inside `ownCode` so `tsx` can transpile `.ts` under `(deny process-exec*)`. */
function runtimeEsbuildExecPaths(appRoot: string, ownCode: string): string[] {
  const candidates = [
    path.join(appRoot, "node_modules/@esbuild/darwin-arm64/bin/esbuild"),
    path.join(appRoot, "node_modules/@esbuild/darwin-x64/bin/esbuild"),
    path.join(appRoot, "node_modules/esbuild/bin/esbuild"),
    path.join(appRoot, "node_modules/tsx/node_modules/@esbuild/darwin-arm64/bin/esbuild"),
    path.join(appRoot, "node_modules/tsx/node_modules/@esbuild/darwin-x64/bin/esbuild"),
    path.join(appRoot, "node_modules/tsx/node_modules/esbuild/bin/esbuild"),
  ];
  const allowed: string[] = [];
  for (const cand of candidates) {
    try {
      const real = fs.realpathSync(cand);
      if (insideFolded(ownCode, real) && fs.statSync(real).isFile()) {
        allowed.push(real);
        if (cand !== real) allowed.push(cand);
      }
    } catch {
      // Optional arch/layout path absent on this host.
    }
  }
  return allowed;
}

export function buildRuntimeMacProfile(opts: RuntimeSandboxOptions = {}): string {
  const home = realTarget(opts.homeDir ?? os.homedir());
  const dataDir = realTarget(opts.dataDir ?? DATA_DIR);
  const appRoot = realTarget(opts.appRoot ?? APP_ROOT);
  const bundleRaw = opts.bundlePath ?? process.env[envName("APP_PATH")];
  const bundle = bundleRaw ? realTarget(bundleRaw) : null;
  // The runtime's own code. In an installed app that is the whole bundle: the bundled Node,
  // models and helpers sit beside the app folder, not inside it.
  const ownCode = bundle && inside(bundle, appRoot) ? bundle : appRoot;

  const hostDenied = [...new Set([...alwaysDenied(), ...(opts.extraDenied ?? [])].map((p) => realTarget(p)))];
  const vaultDenied = VAULT_PRIVATE_FILES.map((f) => realTarget(path.join(dataDir, f)));
  const privateRoots = brokerFolders.map((name) => path.join(dataDir, name));
  const writable = (opts.writablePaths ?? []).map((p) => realTarget(p));
  const node = realTarget(process.execPath);
  const pin = protectedAncestors([dataDir, ...writable], [ownCode, appRoot, node, dataDir, ...hostDenied, ...privateRoots, ...vaultDenied]);
  const notes = [path.join(dataDir, "notes")];
  const regexes = (paths: string[]) => [...new Set(paths)].map((p) => `(regex ${ciSubpathRegex(p)})`).join(" ");
  const subpaths = (paths: string[]) => [...new Set(paths)].map((p) => `(subpath ${quoteSeatbelt(p)})`).join(" ");

  const personalDenied = macosPersonalDocPaths(home).filter(
    (p) => !insideFolded(p, appRoot) && !insideFolded(p, dataDir) && !insideFolded(p, ownCode),
  );
  // Later rules win. The deny list stays whole, and the runtime's own code and data are given back
  // after it. Filtering the list instead would miss a denied folder that merely contains them (the
  // installed bundle), and would leave the rest of that bundle writable.
  const allowedRuntimeExecs = [
    ...new Set([node, process.execPath, ...runtimeEsbuildExecPaths(appRoot, ownCode)]),
  ]
    .map((p) => `(literal ${quoteSeatbelt(p)})`)
    .join(" ");
  const lines: string[] = [
    ...macosDenyDefaultNodeBase(node, { allowDynamicCodeGen: true }),
    ...macosServiceRestrictions(),
    "(allow process-fork)",
    // The runtime is Node.js + tsx (which spawns its bundled read-only esbuild helper to load .ts).
    // Deny all other process execution (workers, helpers, git, curl, claude, and guests run outside via Vault Broker).
    "(deny process-exec*)",
    `(allow process-exec ${allowedRuntimeExecs})`,
    '(deny mach-lookup (global-name "com.apple.calaccessd.xpc") (global-name "com.apple.CalendarAgent"))',
    ...executableReadRules(process.execPath),
    ...(personalDenied.length ? [`(deny file-read* file-write* ${regexes(personalDenied)})`] : []),
    ...(writable.length ? [`(allow file-read* file-read-data ${subpaths(writable)})`] : []),
    // Writing is closed everywhere and opened only where the runtime works. A list of places not
    // to write can never be complete: it would always miss the next folder a program is run
    // from, and the broker outside the sandbox runs programs (Node itself, helpers) from folders
    // this account can write.
    ...writeAllowlistLines(writable),
    // General network and resolver access stay closed; browser listeners arrive already bound.
    "(deny network*)", "(deny network-outbound)", "(deny network-bind)",
    `(allow network-inbound (local tcp "localhost:${Number(process.env[envName("PORT")] ?? BRAND.defaultPort)}"))`,
    '(deny mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.mDNSResponder"))',
    // Host key, sign-in and start-up locations, secret files anywhere on disk, and the app's own code/data.
    `(deny file-read* file-read-data file-map-executable file-write* ${regexes(hostDenied)})`,
    ...secretFileSeatbeltRules(),
    // Allow literal `lstat` traversal along ancestor folders (such as `~/.local/lib/unswitch` -> `releases/<ver>`)
    // and metadata stat on thin installed `.app` bundles without opening directory listings or sibling files.
    ...macosAncestorMetadataLines([ownCode, appRoot, dataDir, ...writable, ...nodeReads()]),
    ...(bundle && bundle !== ownCode ? [`(allow file-read-metadata (literal ${quoteSeatbelt(bundle)}))`] : []),
    `(allow file-read-metadata file-read-data (literal ${quoteSeatbelt(appRoot)}))`,
    // Its own code and the Node that runs it: readable, never writable.
    `(allow file-read* file-read-data file-map-executable ${subpaths([...(ownCode !== appRoot ? [ownCode] : runtimeFiles(appRoot)), ...nodeReads()])})`,
    `(deny file-write* ${regexes([ownCode])})`,
    // Its data folder (state.json, notes, artifacts, models). After the code rule, so a data
    // folder kept inside the app folder still works. Never allow executable mapping from writable dirs.
    `(allow file-read* file-read-data file-write* ${subpaths([dataDir])})`,
    `(deny file-map-executable ${regexes([dataDir, ...writable])})`,
    // Keychain access stays denied last-match-wins even if dataDir lives under Library or a custom home path.
    ...macosKeychainDenyLines(home, true),
    String.raw`(deny file-write* (regex #"/\.[gG][iI][tT](/|$)") (regex #"/\.[oO][bB][sS][iI][dD][iI][aA][nN](/|$)"))`,
    // Re-apply secret-file and Git read/write denies after re-opening ownCode/dataDir so later-rule-wins
    // cannot expose `.env`, private keys, or `.git` inside the checkout or data folder.
    ...secretFileSeatbeltRules(),
    MACOS_GIT_DENY_RULE,
    // The broker uses these as stable mount roots. Children may write contents but cannot replace the roots (case-insensitive for APFS).
    ...[dataDir, ...["models", "memory-index", "notes"].map((n) => path.join(dataDir, n))].map((p) => `(deny file-write-unlink (regex ${ciExactRegex(p)}))`),
    // Vault files inside the data folder, last so nothing above re-opens them.
    `(deny file-read* file-read-data file-map-executable file-write* ${regexes([...vaultDenied, ...privateRoots])})`,
    ...pin.map(p => `(deny file-write-unlink (regex ${ciExactRegex(p)}))`),
    // Built-in Notes writes run exclusively through the broker's confined builtinNotes file-worker (`F83`).
    `(deny file-write* process-exec* ${regexes(notes)})`,
    // The `.env` beside the app is never readable by the runtime; example templates stay readable.
    `(deny file-read* file-read-data file-map-executable file-write* (require-all (regex ${seatbeltRegex(`^${ciRegexLiteral(appRoot)}/\\.[eE][nN][vV]($|\\.)`)}) (require-not (regex ${ENV_TEMPLATE_REGEX}))))`,
  ];

  return lines.join("\n");
}

/** Builds Linux Bubblewrap argv confining the main agent runtime away from vault files and host key dirs. */
export function buildRuntimeBwrapArgs(
  command: string,
  cmdArgs: string[],
  env: Record<string, string>,
  opts: RuntimeSandboxOptions = {},
): string[] {
  const dataDir = realTarget(opts.dataDir ?? DATA_DIR);
  const appRoot = realTarget(opts.appRoot ?? APP_ROOT);
  const exists = (p: string) => (opts.existingPaths ? opts.existingPaths.has(p) : fs.existsSync(p));
  const sentinel = "/dev/null";
  const cleanEnv = stripLinuxSecretEnv(env);

  const args: string[] = bwrapBaseArgs({
    env: cleanEnv,
    tmpfsTmp: 67108864,
    chdir: appRoot,
  });

  for (const sysPath of LINUX_OFFLINE_SYSTEM_RO_MOUNTS) {
    if (exists(sysPath)) args.push("--ro-bind", sysPath, sysPath);
  }
  const nodeExec = realTarget(process.execPath);
  for (const file of safeNodeMounts(nodeExec, alwaysDenied().map(realTarget), exists)) {
    args.push("--ro-bind", file, file);
  }
  for (const file of runtimeFiles(appRoot)) if (exists(file)) args.push("--ro-bind", file, file);
  const dataExists = exists(dataDir);
  if (dataExists) args.push("--bind", dataDir, dataDir);
  for (const name of ["models", "memory-index"]) {
    const dir = path.join(dataDir, name);
    if (exists(dir)) args.push("--bind", dir, dir);
  }
  // Built-in Notes writes run exclusively through the broker's confined builtinNotes file-worker (`F83`).
  const notesDir = path.join(dataDir, "notes");
  if (exists(notesDir)) args.push("--ro-bind", notesDir, notesDir);

  const mountedWritable: string[] = [];
  const hostDenied = [...new Set([...alwaysDenied(), ...(opts.extraDenied ?? [])].map((p) => realTarget(p)))];
  for (const file of opts.writablePaths ?? []) {
    const real = realTarget(file);
    if (!exists(real)) continue;
    if (isAlwaysDenied(real, hostDenied) || insideFolded(real, dataDir) || insideFolded(real, appRoot)) continue;
    args.push("--bind", real, real);
    mountedWritable.push(real);
  }

  // Shadow any alwaysDenied() paths, `.git`/bare-Git dirs, secret dirs, and secret files inside both
  // `dataDir` (including `notes`) and mounted writable folders (`F288`), skipping broker-private dirs
  // which are replaced with empty read-only tmpfs mounts immediately below.
  const isDir = (p: string) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  const scanRoots = [...(dataExists ? [dataDir] : []), ...mountedWritable];
  applyBwrapShadows(args, {
    scanRoots,
    mountedRoots: scanRoots,
    denied: hostDenied.filter((p) => p !== dataDir),
    sentinel,
    exists,
    isDir,
    skipRoots: brokerFolders.map((name) => path.join(dataDir, name)),
  });

  // Shadow all vault files inside DATA_DIR with an empty read-only device so the runtime cannot read or overwrite them.
  for (const f of VAULT_PRIVATE_FILES) {
    const full = path.join(dataDir, f);
    if (exists(full)) args.push("--ro-bind", sentinel, full);
  }
  // The vault folder as a whole is replaced by an empty one. Unlike the per-file shadows above
  // (kept for a vault left at the old location), this also covers files created or replaced later.
  for (const name of brokerFolders) {
    const dir = path.join(dataDir, name);
    if (exists(dir)) args.push("--tmpfs", dir, "--remount-ro", dir);
  }

  args.push("--remount-ro", "/", "--", command, ...cmdArgs);
  return args;
}

function wrapRuntimeCommandFor(
  engine: ProcessSandboxEngine,
  command: string,
  cmdArgs: string[],
  env: Record<string, string>,
  opts: RuntimeSandboxOptions,
): WrappedSpawn {
  if (engine === "macos-seatbelt") {
    const profile = buildRuntimeMacProfile(opts);
    return { command: SANDBOX_EXEC, args: ["-p", profile, command, ...cmdArgs], env, engine, profile };
  }
  const bwrap = findBwrap() ?? "/usr/bin/bwrap";
  return { command: bwrap, args: buildRuntimeBwrapArgs(command, cmdArgs, env, opts), env: stripLinuxSecretEnv(env), engine };
}

export function wrapRuntimeCommand(
  command: string,
  cmdArgs: string[],
  env: Record<string, string>,
  opts: RuntimeSandboxOptions = {},
): WrappedSpawn {
  const engine = detectProcessSandboxEngine();
  if (engine !== "none") return wrapRuntimeCommandFor(engine, command, cmdArgs, env, opts);
  return withoutEngine("runtime", "The assistant runtime");
}

export interface SandboxVerification {
  engine: ProcessSandboxEngine;
  /** True only when the real runtime sandbox was started and was seen to block a read it must block. */
  verified: boolean;
  detail: string;
  remediation?: string;
}

/** Require a successful startup and explicit evidence of each OS confinement effect. */
export function verifyRuntimeSandbox(opts: RuntimeSandboxOptions = {}): SandboxVerification {
  const engine = detectProcessSandboxEngine();
  if (engine === "none") {
    return { engine, verified: false, detail: "No OS process sandbox was found on this system.", remediation: sandboxRemediation() };
  }
  const dataDir = realTarget(opts.dataDir ?? DATA_DIR);
  const nodeBin = fs.realpathSync(process.execPath);
  // Both macOS and Linux place the canary inside broker-private, proving the vault folder itself is hidden from the runtime.
  const canaryDir = brokerDirectory(path.join(privateDir(dataDir), "broker-private"));
  const canary = path.join(canaryDir, "sandbox-canary");
  try {
    fs.writeFileSync(canary, "canary\n", { mode: 0o600 });
    const run = (script: string, ...args: string[]) => {
      const wrapped = wrapRuntimeCommandFor(engine, nodeBin, ["-e", script, ...args], { PATH: "/usr/bin:/bin" }, opts);
      return probeOutput(spawnSync(wrapped.command, wrapped.args, {
        env: wrapped.env, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
      }));
    };
    if (run('process.stdout.write("ready")') !== "ready") throw new Error("The runtime failed its startup check.");
    const read = run(`try {
      require("node:fs").readFileSync(process.argv[1]);
      process.stdout.write("allowed");
    } catch (err) { process.stdout.write(err.code); }`, canary);
    if (accessVerdict(engine, false, read, "hidden") !== "denied" || fs.readFileSync(canary, "utf8") !== "canary\n") {
      throw new Error("The runtime could not verify vault folder isolation.");
    }
    if (engine === "macos-seatbelt") {
      // Positive control outside the sandbox. This public file is outside all allowed roots
      // and deliberately absent from our personal-data and credential deny lists.
      fs.accessSync("/private/etc/hosts", fs.constants.R_OK);
      const unrelated = run('try { require("node:fs").readFileSync("/private/etc/hosts"); process.stdout.write("allowed"); } catch (err) { process.stdout.write(err.code); }');
      if (accessVerdict(engine, false, unrelated) !== "denied") throw new Error("The runtime could read outside allowed roots.");
      // Run the check inside Node so an unrelated sandbox-exec failure cannot stand in for EPERM.
      fs.accessSync("/usr/bin/true", fs.constants.X_OK);
      const exec = run(`const result = require("node:child_process").spawnSync("/usr/bin/true", [], { timeout: 3000 });
        process.stdout.write(result.error?.code ?? "allowed");`);
      if (accessVerdict(engine, false, exec) !== "denied") throw new Error("The runtime could not verify process isolation.");
    }
    const network = engine === "linux-bwrap"
      ? networkNamespaceVerdict(fs.readlinkSync("/proc/self/ns/net"),
          run('process.stdout.write(require("node:fs").readlinkSync("/proc/self/ns/net"))'))
      : accessVerdict(engine, false, run(`const s = require("node:net").connect(9, "127.0.0.1");
          s.on("connect", () => { s.destroy(); process.stdout.write("allowed"); });
          s.on("error", err => process.stdout.write(err.code));`));
    if (network !== "denied") throw new Error("The runtime could not verify outbound network isolation.");
    return { engine, verified: true, detail: `The runtime sandbox (${engine}) passed its protected file and network isolation checks.` };
  } catch (err) {
    return { engine, verified: false, detail: `The ${engine} sandbox could not be checked: ${err instanceof Error ? err.message : String(err)}`, remediation: probeRemediation(err) };
  } finally {
    fs.rmSync(canary, { force: true });
  }
}

export interface GuestSandboxOptions {
  /** Optional separate verified guest image root (e.g. `<DATA_DIR>/browser-guest/<platform>-<arch>`). */
  imageDir?: string;
  /** Optional controller entrypoint script (defaults to `<bundle>/controller.mjs`). */
  controllerEntry?: string;
  /** Tells the browser controller that the processor is emulated, so starting takes longer. */
  emulated?: boolean;
}

/** The host side of the run channel may use only its own Unix sockets. */
export function buildGuestMacProfile(
  bundle: string,
  qemu: string,
  work: string,
  monitor = false,
  dataDir = DATA_DIR,
  opts: GuestSandboxOptions = {},
) {
  const daemon = path.join(bundle, "gondolind");
  const imageRoot = opts.imageDir ? path.join(opts.imageDir, "image") : path.join(bundle, "image");
  const binaries = monitor
    ? [imageRoot, daemon, path.dirname(qemu)]
    : [bundle, ...(opts.imageDir ? [opts.imageDir] : []), ...nodeReads()];
  const executables = monitor ? [daemon, qemu] : [fs.realpathSync(process.execPath), "/usr/bin/openssl"];
  // A developer's Homebrew QEMU links other formulae. The distributed executable
  // has its library closure beside it and needs only its own directory.
  const cellar = qemu.match(/^(.*\/Cellar)\/qemu\//)?.[1];
  if (monitor && cellar) binaries.push(cellar);
  const home = realTarget(os.homedir());
  const dataRoot = realTarget(dataDir);
  const readable = ["/System", "/usr/lib", "/usr/bin", "/bin", "/Library/Apple", "/private/var/db/dyld", "/usr/share", "/private/etc/ssl"];
  const privatePaths = [...new Set([...alwaysDenied(), ...macosPersonalDocPaths(home)])];
  const local = ciSubpathRegex(work);
  return [
    // Deny general IOKit user clients even for the QEMU monitor, allowing only the Hypervisor class (`F247`).
    ...macosAllowDefaultBase({ allowedIokitClasses: monitor ? ["AppleHVClient", "RootDomainUserClient"] : undefined }),
    "(deny file-read-data file-map-executable)", '(allow file-read-data (literal "/"))',
    `(allow file-read-data file-map-executable ${readable.map(p => `(subpath ${quoteSeatbelt(p)})`).join(" ")})`,
    '(allow file-read-data (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/dtracehelper"))',
    `(deny file-read* file-read-data file-map-executable ${privatePaths.map(p => `(regex ${ciSubpathRegex(p)})`).join(" ")})`,
    // Source checkouts and signed app binaries may live under a protected parent; allow literal
    // lstat traversal on exact ancestor directories without allowing reads or directory listings.
    ...macosAncestorMetadataLines([...binaries, ...(opts.controllerEntry ? [opts.controllerEntry] : []), work]),
    `(allow file-read-data file-read-metadata file-map-executable ${binaries.map(p => `(subpath ${quoteSeatbelt(p)})`).join(" ")})`,
    ...(!monitor && opts.controllerEntry ? [`(allow file-read-data file-read-metadata (literal ${quoteSeatbelt(opts.controllerEntry)}))`] : []),
    ...writeAllowlistLines([]), ...macosKeychainDenyLines(home, true), ...secretFileSeatbeltRules(),
    `(allow file-read-data file-read-metadata file-write* (subpath ${quoteSeatbelt(work)}))`,
    ...macosVaultDenyLines(dataRoot, "file-read* file-read-data file-write*"),
    ...pinRoots(work),
    "(deny process-exec*)",
    `(allow process-exec* ${executables.map(p => `(literal ${quoteSeatbelt(p)})`).join(" ")})`,
    ...OFFLINE_NETWORK,
    `(allow network-bind (subpath ${quoteSeatbelt(work)}))`,
    `(allow network-inbound (local unix-socket (path-regex ${local})))`,
    `(allow network-outbound (remote unix-socket (path-regex ${local})))`,
  ].join("\n");
}

/** Pure Linux bubblewrap argv builder for the Gondolin guest host monitor/controller (F248). */
export function buildGuestBwrapArgs(
  bundle: string,
  qemu: string,
  work: string,
  monitor = false,
  opts: GuestSandboxOptions & { nodePath?: string; existingPaths?: ReadonlySet<string> } = {},
): string[] {
  const node = opts.nodePath ?? realTarget(process.execPath);
  const entry = opts.controllerEntry ?? path.join(bundle, "controller.mjs");
  const imageRoot = opts.imageDir ? path.join(opts.imageDir, "image") : path.join(bundle, "image");
  const daemon = path.join(bundle, "gondolind");
  const command = monitor ? [daemon] : [node, "--disable-sigusr1", entry, ...(opts.emulated ? ["emulated"] : [])];
  const exists = (p: string) => (opts.existingPaths ? opts.existingPaths.has(p) : fs.existsSync(p));
  const args = bwrapBaseArgs({ tmpfsTmp: 67108864 });
  const binds = [
    "/usr/lib", "/usr/lib64", "/lib", "/lib64", "/etc/ld.so.cache", "/etc/localtime",
    // Fedora's /usr/share/ipxe/qemu/efi-virtio.rom is a link into /usr/share/ipxe.efi. QEMU will not start a guest with
    // a PCI network card (ARM64, or x64 without KVM) unless it can read that file.
    ...(monitor
      ? ["/usr/share/qemu", "/usr/share/seabios", "/usr/share/ipxe", "/usr/share/ipxe.efi", qemu, daemon, imageRoot]
      : ["/usr/bin/openssl", node, bundle, ...(opts.imageDir ? [opts.imageDir] : []), ...(opts.controllerEntry ? [opts.controllerEntry] : [])]),
  ];
  for (const p of binds) {
    if (exists(p)) args.push("--ro-bind", p, p);
  }
  if (monitor && exists("/dev/kvm")) args.push("--dev-bind", "/dev/kvm", "/dev/kvm");
  const guestEnv: Record<string, string> = {
    LANG: "C",
    PATH: "/usr/bin:/bin",
    TMPDIR: "/work",
    HOME: "/work",
    UNSWITCH_QEMU: qemu,
    GONDOLIN_GUEST_DIR: imageRoot,
    GONDOLIN_VIRTIOFS: "0",
    ...(opts.imageDir ? { UNSWITCH_GUEST_BUNDLE: bundle, UNSWITCH_BROWSER_IMAGE: opts.imageDir } : {}),
  };
  args.push("--bind", work, "/work", "--chdir", "/work", ...bwrapEnvArgs(guestEnv), "--remount-ro", "/", "--", ...command);
  return args;
}

export function wrapGuestCommand(
  bundle: string,
  qemu: string,
  work: string,
  monitor = false,
  dataDir = DATA_DIR,
  opts: GuestSandboxOptions = {},
): WrappedSpawn {
  const engine = detectProcessSandboxEngine();
  const node = realTarget(process.execPath);
  const entry = opts.controllerEntry ?? path.join(bundle, "controller.mjs");
  const imageRoot = opts.imageDir ? path.join(opts.imageDir, "image") : path.join(bundle, "image");
  const daemon = path.join(bundle, "gondolind");
  const command = monitor ? [daemon] : [node, "--disable-sigusr1", entry, ...(opts.emulated ? ["emulated"] : [])];
  const env: Record<string, string> = {
    LANG: "C",
    PATH: "/usr/bin:/bin",
    TMPDIR: work,
    HOME: work,
    UNSWITCH_QEMU: qemu,
    GONDOLIN_GUEST_DIR: imageRoot,
    GONDOLIN_VIRTIOFS: "0",
    ...(opts.imageDir ? { UNSWITCH_GUEST_BUNDLE: bundle, UNSWITCH_BROWSER_IMAGE: opts.imageDir } : {}),
  };
  if (engine === "macos-seatbelt") {
    const profile = buildGuestMacProfile(bundle, qemu, work, monitor, dataDir, opts);
    return { command: SANDBOX_EXEC, args: ["-p", profile, ...command], env, engine, profile };
  }
  if (engine !== "linux-bwrap") return withoutEngine("run-guest", "The Gondolin host");
  const args = buildGuestBwrapArgs(bundle, qemu, work, monitor, { ...opts, nodePath: node });
  return { command: findBwrap() ?? "/usr/bin/bwrap", args, env: { PATH: "/usr/bin:/bin" }, engine };
}

/**
 * Confines the native `disclosure-reviewer` binary with zero network, zero writes
 * (except `/dev/null`), and read-only access solely to the binary and its GGUF weights.
 */
export function wrapDisclosureReviewerCommand(binary: string, weights: string): WrappedSpawn {
  const env = { LANG: "C" };
  const binReal = fs.realpathSync(binary);
  const weightsReal = fs.realpathSync(weights);
  const engine = detectProcessSandboxEngine();
  if (engine === "macos-seatbelt") {
    const profile = [
      "(version 1)", "(deny default)", "(deny network*)", "(deny process-fork)", ...SANDBOX_SIGNAL_RULES,
      '(allow file-read-data (literal "/"))',
      "(allow sysctl-read)", "(allow file-read-metadata)", "(allow process-info-pidinfo (target self))",
      '(allow file-read-data file-map-executable (subpath "/usr/lib") (subpath "/System/Library") (subpath "/System/Cryptexes") (subpath "/private/var/db/dyld"))',
      '(allow file-read-data (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/null"))',
      '(allow file-write-data (literal "/dev/null"))',
      `(allow process-exec* file-read-data file-map-executable (literal ${quoteSeatbelt(binReal)}))`,
      `(allow file-read-data (literal ${quoteSeatbelt(weightsReal)}))`,
    ].join("\n");
    return { command: SANDBOX_EXEC, args: ["-p", profile, binReal, weightsReal], engine, env, profile };
  }
  if (engine === "linux-bwrap") {
    const bwrap = findBwrap() ?? "/usr/bin/bwrap";
    const args = bwrapBaseArgs({ env, chdir: "/" });
    for (const dir of ["/usr/lib", "/lib", "/lib64", "/usr/lib64", "/etc/ld.so.cache"]) {
      if (fs.existsSync(dir)) args.push("--ro-bind", dir, dir);
    }
    args.push("--ro-bind", binReal, "/review", "--ro-bind", weightsReal, "/weights", "--remount-ro", "/", "--", "/review", "/weights");
    return { command: bwrap, args, env, engine };
  }
  return withoutEngine("disclosure-reviewer", "The disclosure reviewer");
}

/** The devices an NVIDIA card is used through: one in WSL, otherwise the driver's for control, memory and each card. */
function nvidiaDevices(): string[] {
  if (fs.existsSync("/dev/dxg")) return ["/dev/dxg"];
  return fs.readdirSync("/dev").filter((name) => /^nvidia(?:ctl|-uvm|\d+)$/.test(name)).map((name) => `/dev/${name}`);
}

/**
 * Bubblewrap arguments for `llama-server`. Only the program for NVIDIA cards gets `cardDevices`, and with them its own
 * folder, which holds NVIDIA's libraries. The ordinary program reaches no graphics device.
 */
export function buildLocalLlmBwrapArgs(
  binReal: string,
  cmdArgs: string[],
  opts: { env: Record<string, string>; weightsReal?: string; socketDirReal: string; cardDevices?: string[] },
): string[] {
  const { weightsReal, socketDirReal, cardDevices } = opts;
  // Nothing survives in the sandbox, so code compiled for the card is not worth keeping.
  const env = cardDevices ? { ...opts.env, LD_LIBRARY_PATH: "/cuda:/usr/lib/wsl/lib", CUDA_CACHE_DISABLE: "1" } : opts.env;
  const program = cardDevices ? `/cuda/${path.basename(binReal)}` : "/llama-server";
  const args = bwrapBaseArgs({ env, chdir: socketDirReal });
  // Debian finds NVIDIA's driver library through /etc/alternatives, a folder of links.
  for (const dir of ["/usr/lib", "/lib", "/lib64", "/usr/lib64", "/etc/ld.so.cache", ...(cardDevices ? ["/etc/alternatives"] : [])]) {
    if (fs.existsSync(dir)) args.push("--ro-bind", dir, dir);
  }
  for (const device of cardDevices ?? []) args.push("--dev-bind", device, device);
  args.push(
    ...(cardDevices ? ["--ro-bind", path.dirname(binReal), "/cuda"] : ["--ro-bind", binReal, program]),
    ...(weightsReal ? ["--ro-bind", weightsReal, weightsReal] : []),
    "--bind", socketDirReal, socketDirReal,
    "--remount-ro", "/",
    "--", program, ...cmdArgs,
  );
  return args;
}

/**
 * Confines the bundled local `llama-server` inference daemon with zero external network egress,
 * read-only model weights + executable, and a private Unix domain socket under `socketDir` on POSIX.
 * `card` is for the Linux program that uses an NVIDIA card. It is the only one that reaches the card.
 */
export function wrapLocalLlmCommand(
  binary: string,
  cmdArgs: string[],
  env: Record<string, string>,
  opts: { weightsPath?: string; socketDir: string; dataDir?: string; card?: boolean },
): WrappedSpawn {
  const allowedEnvKeys = ["CUDA_VISIBLE_DEVICES", "HIP_VISIBLE_DEVICES", "VK_ICD_FILENAMES", "GGML_METAL_PATH_RESOURCES", "XDG_CACHE_HOME"];
  const safeEnv: Record<string, string> = { LANG: "C" };
  for (const k of allowedEnvKeys) {
    if (typeof env[k] === "string" && env[k]) safeEnv[k] = env[k];
  }
  const binReal = fs.realpathSync(binary);
  const weightsReal = opts.weightsPath ? fs.realpathSync(opts.weightsPath) : undefined;
  const socketDirReal = fs.realpathSync(opts.socketDir);
  const engine = detectProcessSandboxEngine();
  if (engine === "macos-seatbelt") {
    const profile = [
      "(version 1)",
      "(deny default)",
      "(deny network*)",
      "(deny process-fork)",
      ...SANDBOX_SIGNAL_RULES,
      '(allow file-read-data (literal "/"))',
      "(allow sysctl-read)",
      "(allow file-read-metadata)",
      "(allow process-info-pidinfo (target self))",
      '(allow file-read-data file-map-executable (subpath "/usr/lib") (subpath "/System/Library") (subpath "/System/Cryptexes") (subpath "/private/var/db/dyld"))',
      '(allow file-read-data (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/null") (literal "/dev/zero"))',
      '(allow file-write-data (literal "/dev/null"))',
      '(allow mach-lookup (global-name "com.apple.metal.compilerService") (global-name "com.apple.MTLCompilerService") (global-name "com.apple.CoreServices.coreservicesd"))',
      '(allow iokit-open (iokit-user-client-class "AGXDeviceUserClient") (iokit-user-client-class "AGXSharedUserClient") (iokit-user-client-class "IOAccelerator") (iokit-registry-entry-class "AGXAccelerator") (iokit-registry-entry-class "IOAcceleratorES"))',
      "(allow iokit-get-properties)",
      `(allow process-exec* file-read-data file-map-executable (literal ${quoteSeatbelt(binReal)}))`,
      ...(weightsReal ? [`(allow file-read-data file-map-executable (literal ${quoteSeatbelt(weightsReal)}))`] : []),
      `(allow file-read* file-write* (subpath ${quoteSeatbelt(socketDirReal)}))`,
      // Private Unix domain socket inside socketDir ONLY (zero IP/TCP/UDP network access).
      `(allow network-bind network-inbound network-outbound (local unix-socket (subpath ${quoteSeatbelt(socketDirReal)})))`,
      `(allow network-outbound (remote unix-socket (subpath ${quoteSeatbelt(socketDirReal)})))`,
    ].join("\n");
    return { command: SANDBOX_EXEC, args: ["-p", profile, binReal, ...cmdArgs], engine, env: safeEnv, profile };
  }
  if (engine === "linux-bwrap") {
    const args = buildLocalLlmBwrapArgs(binReal, cmdArgs, {
      env: safeEnv, weightsReal, socketDirReal, cardDevices: opts.card ? nvidiaDevices() : undefined,
    });
    return { command: findBwrap() ?? "/usr/bin/bwrap", args, env: safeEnv, engine };
  }
  return withoutEngine("local-llm", "Local LLM inference");
}

export interface BrowserBuildSandboxOptions {
  /** Ephemeral per-install work directory (`<DATA_DIR>/child-work/browser-install-*`). Only writable path. */
  workDir: string;
  /** Verified base Gondolin guest bundle directory (read-only source of helper binaries & init scripts). */
  baseBundleDir: string;
  /** Resolved host `mke2fs` or `mkfs.ext4` executable path. */
  mke2fsPath: string;
  /** Resolved host `debugfs` executable path. */
  debugfsPath: string;
  /** Resolved host `lz4` executable path. */
  lz4Path: string;
  appRoot?: string;
  dataDir?: string;
  homeDir?: string;
  nodePath?: string;
  existingPaths?: Set<string>;
}

/**
 * Builds a strictly OFFLINE macOS Seatbelt profile for assembling the Hosted Browser VM image.
 * All network downloads happen beforehand in the Broker with cryptographic verification; this
 * sandbox has zero network access, zero Keychain/vault access, and writes ONLY inside `workDir`.
 */
export function buildBrowserBuildMacProfile(opts: BrowserBuildSandboxOptions): string {
  const home = realTarget(opts.homeDir ?? os.homedir());
  const dataRoot = realTarget(opts.dataDir ?? DATA_DIR);
  const appRoot = realTarget(opts.appRoot ?? APP_ROOT);
  const workDir = canonicalParent(opts.workDir);
  const baseBundle = realTarget(opts.baseBundleDir);
  const nodeExec = realTarget(opts.nodePath ?? process.execPath);
  const toolInputs = [opts.mke2fsPath, opts.debugfsPath, opts.lz4Path].filter(Boolean);
  const toolReals = toolInputs.map((p) => realTarget(p));

  const toolReadDirs = new Set<string>();
  const toolReadFiles = new Set<string>();
  for (const p of [...toolInputs, ...toolReals]) {
    toolReadDirs.add(path.dirname(p));
    const cellar = p.match(/^(.*)\/Cellar\/[^/]+\//)?.[1];
    if (cellar) {
      toolReadDirs.add(path.join(cellar, "Cellar"));
      toolReadDirs.add(path.join(cellar, "opt"));
      toolReadFiles.add(path.join(cellar, "etc", "mke2fs.conf"));
    }
  }

  const appReadSubpaths = [
    path.join(appRoot, "node_modules"),
    path.join(appRoot, "packaging", "browser-guest"),
    path.join(appRoot, "packaging", "guest"),
    path.join(appRoot, "server", "guest"),
    path.join(appRoot, "shared"),
    baseBundle,
    ...toolReadDirs,
    ...nodeReads(),
  ];
  const denied = [
    ...new Set([
      ...alwaysDenied(),
      ...macosPersonalDocPaths(home),
    ].map((p) => realTarget(p))),
  ];
  const allowedExecs = [
    ...new Set([
      nodeExec,
      opts.nodePath ?? process.execPath,
      ...toolInputs,
      ...toolReals,
      "/bin/sh",
      "/bin/bash",
      "/usr/bin/find",
      "/usr/bin/cpio",
      "/usr/bin/which",
    ]),
  ];

  return [
    ...macosAllowDefaultBase(),
    ...executableReadRules(nodeExec),
    `(deny file-read* file-read-data file-map-executable ${denied.map((p) => `(regex ${ciSubpathRegex(p)})`).join(" ")})`,
    ...macosAncestorMetadataLines([workDir, appRoot, ...appReadSubpaths, ...toolReadFiles, ...toolInputs, ...toolReals], {
      canonicalize: canonicalParent,
    }),
    `(allow file-read-data file-read-metadata file-map-executable ${[...new Set(appReadSubpaths)].map((p) => `(subpath ${quoteSeatbelt(p)})`).join(" ")})`,
    `(allow file-read-data file-read-metadata ${[path.join(appRoot, "package.json"), appRoot, ...toolReadFiles].map((p) => `(literal ${quoteSeatbelt(p)})`).join(" ")})`,
    ...writeAllowlistLines([]),
    ...macosKeychainDenyLines(home, true),
    ...secretFileSeatbeltRules(),
    `(allow file-read* file-read-data file-read-metadata file-write* (subpath ${quoteSeatbelt(workDir)}))`,
    ...pinRoots(workDir),
    ...macosVaultDenyLines(dataRoot, "file-read* file-read-data file-write*"),
    "(deny process-exec*)",
    `(allow process-exec* ${allowedExecs.map((p) => `(literal ${quoteSeatbelt(p)})`).join(" ")})`,
    ...OFFLINE_NETWORK,
  ].join("\n");
}

/** Builds a strictly OFFLINE Linux Bubblewrap argv (`--unshare-all`) for assembling the Browser VM image. */
export function buildBrowserBuildBwrapArgs(
  assemblerPath: string,
  scriptArgs: string[],
  env: Record<string, string>,
  opts: BrowserBuildSandboxOptions,
): string[] {
  const nodeExec = realTarget(opts.nodePath ?? process.execPath);
  const appRoot = realTarget(opts.appRoot ?? APP_ROOT);
  const workDir = realTarget(opts.workDir);
  const baseBundle = realTarget(opts.baseBundleDir);
  const assemblerReal = realTarget(assemblerPath);
  const exists = (p: string) => (opts.existingPaths ? opts.existingPaths.has(p) : fs.existsSync(p));
  const cleanEnv = stripLinuxSecretEnv(env);

  const args: string[] = bwrapBaseArgs({
    env: cleanEnv,
    tmpfsTmp: 268435456,
    chdir: workDir,
  });
  for (const sysPath of [...LINUX_OFFLINE_SYSTEM_RO_MOUNTS, "/sbin", "/usr/sbin", "/etc/mke2fs.conf"]) {
    if (exists(sysPath)) args.push("--ro-bind", sysPath, sysPath);
  }
  for (const file of safeNodeMounts(nodeExec, alwaysDenied().map(realTarget), exists)) {
    args.push("--ro-bind", file, file);
  }
  const roPaths = [
    path.join(appRoot, "node_modules"),
    path.join(appRoot, "packaging", "browser-guest"),
    path.join(appRoot, "packaging", "guest"),
    path.join(appRoot, "server", "guest"),
    path.join(appRoot, "shared"),
    path.join(appRoot, "package.json"),
    baseBundle,
    assemblerReal,
    opts.mke2fsPath,
    opts.debugfsPath,
    opts.lz4Path,
  ];
  const seen = new Set<string>();
  for (const raw of roPaths) {
    if (!raw) continue;
    const p = realTarget(raw);
    if (seen.has(p)) continue;
    seen.add(p);
    if (exists(p)) args.push("--ro-bind", p, p);
  }
  args.push("--bind", workDir, workDir, "--remount-ro", "/", "--", nodeExec, "--disable-sigusr1", assemblerReal, ...scriptArgs);
  return args;
}

export function wrapBrowserBuildCommand(
  assemblerPath: string,
  scriptArgs: string[],
  env: Record<string, string>,
  opts: BrowserBuildSandboxOptions,
): WrappedSpawn {
  const engine = detectProcessSandboxEngine();
  const nodeExec = realTarget(opts.nodePath ?? process.execPath);
  if (engine === "macos-seatbelt") {
    const profile = buildBrowserBuildMacProfile(opts);
    return {
      command: SANDBOX_EXEC,
      args: ["-p", profile, nodeExec, "--disable-sigusr1", assemblerPath, ...scriptArgs],
      env,
      engine,
      profile,
    };
  }
  if (engine === "linux-bwrap") {
    const bwrap = findBwrap() ?? "/usr/bin/bwrap";
    return {
      command: bwrap,
      args: buildBrowserBuildBwrapArgs(assemblerPath, scriptArgs, env, opts),
      env: stripLinuxSecretEnv(env),
      engine,
    };
  }
  return withoutEngine("browser-build", "The Hosted Browser image installer");
}

export const ALL_MAC_PROFILES = ["guest", "runtime", "files", "egress", "claude", "desktop", "desktop-input", "calendar", "ml", "browser-build"] as const;
/** Every profile, so tests can require one of each. @internal */
export type MacProfileName = (typeof ALL_MAC_PROFILES)[number];
