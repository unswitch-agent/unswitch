import { type ChildProcess, spawn, type StdioOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inside, insideFolded, realTarget } from "../files/paths.ts";
import { ciExactRegex, ciSubpathRegex, nodeReads, quoteSeatbelt, SANDBOX_EXEC, SANDBOX_SIGNAL_RULES } from "../files/sandbox/macos.ts";
import { findSandboxShadows } from "../files/sandbox/shadow.ts";
import { VAULT_DIR_NAME, VAULT_PRIVATE_FILES } from "../store/vault-paths.ts";
import { ProbeFailure } from "./sandbox-evidence.ts";
import { resolveTrustedExecutable } from "./sealed-binary.ts";

export { VAULT_PRIVATE_FILES };
export { ENV_TEMPLATE_REGEX, MACOS_GIT_DENY_RULE, macosDenyDefaultNodeBase, macosKeychainDenyLines, SANDBOX_EXEC, SANDBOX_SIGNAL_RULES } from "../files/sandbox/macos.ts";

/** Locates a root- or self-owned, non-group/world-writable `bwrap` binary (`F56`/`F215`/`F336`). */
export function findBwrap(envPath = process.env.PATH ?? ""): string | null {
  const candidates = [
    "/usr/bin/bwrap",
    "/bin/bwrap",
    "/usr/local/bin/bwrap",
    ...envPath.split(":").filter(Boolean).map((d) => path.join(d, "bwrap")),
  ];
  return resolveTrustedExecutable(candidates, { requireTrustedOwner: true });
}

/**
 * Selects narrow read-only mounts for a custom Node install (nvm/fnm/mise/linuxbrew).
 * Never mounts `$HOME`, `~/.local`, `/`, or any ancestor of a denied path (`F336`).
 */
export function safeNodeMounts(nodePath: string, denied: string[], exists: (p: string) => boolean): string[] {
  const coveredBySystem = ["/usr/", "/bin/", "/sbin/"].some((p) => nodePath.startsWith(p));
  if (coveredBySystem) return [];
  const mounts = [nodePath];
  const nodeDir = path.dirname(nodePath);
  const nodeRoot = path.resolve(nodeDir, "..");
  const home = realTarget(os.homedir());
  const unsafeRoots = new Set(["/", home, path.join(home, ".local")]);
  if (!unsafeRoots.has(nodeRoot)) {
    for (const sub of ["lib", "lib64"]) {
      const candidate = path.join(nodeRoot, sub);
      if (exists(candidate) && !denied.some((d) => insideFolded(candidate, d))) {
        mounts.push(candidate);
      }
    }
  }
  return mounts;
}

/** Canonical Seatbelt deny rule covering every private vault file and `broker-private` under `dataDir` (`F322`). */
export function macosVaultDenyLines(dataDir: string, ops = "file-read* file-write*"): string[] {
  const rules = [...VAULT_PRIVATE_FILES, VAULT_DIR_NAME]
    .map((f) => `(regex ${ciSubpathRegex(path.join(dataDir, f))})`)
    .join(" ");
  return [`(deny ${ops} ${rules})`];
}

/**
 * Allows `file-read-metadata` (`lstat` traversal) solely on exact `(literal ...)` ancestor
 * directories of approved targets (never `file-read-data`, directory listings, or writes) so
 * Node and helpers inside a denied parent tree (such as `~/.local/lib/unswitch`) can resolve paths.
 */
export function macosAncestorMetadataLines(
  targets: readonly (string | null | undefined)[],
  opts: { canonicalize?: (p: string) => string } = {},
): string[] {
  const canonicalize = opts.canonicalize ?? realTarget;
  const ancestors = new Set<string>();
  for (const target of targets) {
    if (!target) continue;
    let cur = path.dirname(canonicalize(target));
    while (cur && cur !== path.dirname(cur)) {
      ancestors.add(cur);
      cur = path.dirname(cur);
    }
  }
  return ancestors.size
    ? [`(allow file-read-metadata ${[...ancestors].map((p) => `(literal ${quoteSeatbelt(p)})`).join(" ")})`]
    : [];
}

export type ProcessSandboxEngine = "macos-seatbelt" | "linux-bwrap" | "none";

export interface WrappedSpawn {
  command: string;
  args: string[];
  env: Record<string, string>;
  engine: ProcessSandboxEngine;
  profile?: string;
  /** Linux: sandbox options to write to this inherited descriptor instead of the command line (see `hideBwrapOptions`). */
  optionsFd?: { fd: number; data: Buffer };
}

export function macosPersonalDocPaths(home = realTarget(os.homedir())): string[] {
  return [
    path.join(home, "Documents"),
    path.join(home, "Desktop"),
    path.join(home, "Downloads"),
    path.join(home, "Pictures"),
    path.join(home, "Movies"),
    path.join(home, "Music"),
    path.join(home, "Library", "Mobile Documents"),
    path.join(home, "Library", "CloudStorage"),
  ].map((p) => realTarget(p));
}

/**
 * Node's own program files, when its install sits under a denied folder (a version manager kept
 * inside another assistant's settings folder, or the Node shipped inside the installed app).
 * Only this process's own Node counts. A path taken from the command being launched is never
 * used here: that would let a chosen command path open the folder it sits in.
 */
function ownNodeReadsUnder(denied: string[]): string[] {
  return nodeReads().filter((p) => denied.some((d) => inside(d, p)));
}

export function ownNodeReadLines(denied: string[]): string[] {
  const reads = ownNodeReadsUnder(denied);
  return reads.length ? [`(allow file-read* ${reads.map((p) => `(subpath ${quoteSeatbelt(p)})`).join(" ")})`, `(deny file-write* ${reads.map((p) => `(regex ${ciSubpathRegex(p)})`).join(" ")})`] : [];
}

/** Canonicalize parent directories (e.g. /tmp -> /private/tmp) while keeping the leaf lexical so symlinked child roots cannot expand grants. */
export function canonicalParent(p: string): string {
  const abs = path.resolve(p);
  const parent = path.dirname(abs);
  if (parent === abs) return abs;
  return path.join(realTarget(parent), path.basename(abs));
}

/** Keep child-owned mount points bound to their broker-selected names (APFS case-insensitive safe). */
export function pinRoots(...roots: (string | null | undefined)[]): string[] {
  const rules = roots.filter((p): p is string => !!p).map(p => `(regex ${ciExactRegex(canonicalParent(p))})`);
  return rules.length ? [`(deny file-write-unlink ${rules.join(" ")})`] : [];
}

/**
 * Writing closed everywhere, then opened for the named folders. Used by every profile that starts
 * from `(allow default)`: a list of places not to write is never complete, and the broker outside
 * the sandbox runs programs from folders this account can write (Node, the Claude CLI, helpers on
 * PATH), so anything left writable is a way to have the broker run something else next time.
 * Later rules in the profile can still open more (a profile's own folders) or close more.
 */
export function writeAllowlistLines(writable: string[], opts: { allowTty?: boolean } = {}): string[] {
  const paths = [...new Set(writable.filter(Boolean).map((p) => realTarget(p)))];
  const tty = opts.allowTty ? ` (literal "/dev/tty") (regex #"^/dev/ttys[0-9]+$")` : "";
  return [
    "(deny file-write*)",
    `(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper")${tty} (regex #"^/dev/fd/"))`,
    ...(paths.length ? [`(allow file-write* ${paths.map((p) => `(subpath ${quoteSeatbelt(p)})`).join(" ")})`] : []),
  ];
}

/** Ways out of a sandbox that are not files: starting apps through the system, launchd jobs, preferences, other programs' local sockets. */
export const NON_FILE_ESCAPE_DENIES = [
  ...SANDBOX_SIGNAL_RULES,
  "(deny lsopen)",
  "(deny job-creation)",
  "(deny user-preference-write)",
  // Apple Events drive other apps (tell Terminal or Finder to do something), outside any sandbox.
  "(deny appleevent-send)",
  '(deny mach-lookup (global-name "com.apple.lsd.modifydb"))',
  "(deny network-outbound (remote unix-socket))",
];

/** macOS desktop Mach services denied to every confined child except Computer Use (`agent-desktop`) and the native observer. */
export const MACOS_DESKTOP_MACH_DENIES = [
  '(deny mach-lookup (global-name "com.apple.windowserver") (global-name "com.apple.windowserver.active") (global-name "com.apple.iohideventsystem") (global-name "com.apple.pasteboard.1") (global-name "com.apple.replayd") (global-name "com.apple.tccd") (global-name "com.apple.tccd.system") (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.audio.audiohald") (global-name "com.apple.cmio.registerassistantservice") (global-name "com.apple.universalaccessd") (global-name "com.apple.dock.server") (global-name "com.apple.usernotifications.listener") (global-name "com.apple.screencapture.interactive"))',
];

/** macOS Spotlight metadata Mach services denied to every confined child (including Computer Use). */
export const MACOS_SPOTLIGHT_MACH_DENIES = [
  '(deny mach-lookup (global-name "com.apple.metadata.mds") (global-name "com.apple.metadata.mds.legacy") (global-name "com.apple.corespotlightservice"))',
];

export interface MacAllowDefaultBaseOptions {
  /** Allow inspecting other local PIDs (only Computer Use / native observer). */
  allowProcessInfo?: boolean;
  /** Allow WindowServer / Accessibility / Pasteboard Mach services (only Computer Use / native observer). */
  allowDesktopMach?: boolean;
  /** Allow all IOKit user clients (only Computer Use / native observer). */
  allowIokit?: boolean;
  /** Narrow allowlist of IOKit user-client classes admitted after `(deny iokit-open)` (e.g. HVF guest monitor, `F247`). */
  allowedIokitClasses?: readonly string[];
  /** Preference domains allowed for read (empty = deny all user-preference-read). */
  allowedPreferenceDomains?: readonly string[];
}

/**
 * Shared fail-closed preamble for every macOS Seatbelt `(allow default)` profile so IPC, Mach
 * registration, extended attributes, cross-PID inspection, Spotlight, and user preferences cannot
 * silently drift open across builders. Callers opt in only to narrowly scoped exceptions.
 */
export function macosAllowDefaultBase(opts: MacAllowDefaultBaseOptions = {}): string[] {
  return ["(version 1)", "(allow default)", ...macosServiceRestrictions(opts)];
}

export function macosServiceRestrictions(opts: MacAllowDefaultBaseOptions = {}): string[] {
  const lines = [
    ...NON_FILE_ESCAPE_DENIES,
    "(deny ipc-posix*)",
    "(deny ipc-sysv*)",
    "(deny mach-register)",
    "(deny file-read-xattr)",
    "(deny user-preference-read)",
  ];
  if (opts.allowedPreferenceDomains?.length) {
    lines.push(
      `(allow user-preference-read ${opts.allowedPreferenceDomains.map((d) => `(preference-domain ${quoteSeatbelt(d)})`).join(" ")})`,
    );
  }
  if (!opts.allowProcessInfo) {
    lines.push(
      "(deny process-info*)",
      "(allow process-info-pidinfo (target self))",
      "(allow process-info-rusage (target self))",
    );
  }
  if (!opts.allowIokit) {
    lines.push("(deny iokit-open)");
    if (opts.allowedIokitClasses?.length) {
      lines.push(
        `(allow iokit-open ${opts.allowedIokitClasses.map((cls) => `(iokit-user-client-class ${quoteSeatbelt(cls)})`).join(" ")})`,
      );
    }
  }
  if (!opts.allowDesktopMach) lines.push(...MACOS_DESKTOP_MACH_DENIES);
  lines.push(...MACOS_SPOTLIGHT_MACH_DENIES);
  return lines;
}

/**
 * Shared Linux Bubblewrap shadow-mount pass for `alwaysDenied()` entries, `.git` / bare-Git storage
 * (hidden read-only empty tmpfs so Git history cannot be read or modified), secret dirs, secret files,
 * and uninspected subtrees. Used by both `files/sandbox/linux.ts` and `security/process-sandbox.ts`.
 */
export function applyBwrapShadows(
  args: string[],
  opts: {
    scanRoots: string[];
    mountedRoots: string[];
    denied: string[];
    sentinel: string;
    exists: (p: string) => boolean;
    isDir: (p: string) => boolean;
    /** Subtrees inside `scanRoots` that the caller replaces separately (e.g. `broker-private` tmpfs) and must not be scanned/shadowed twice. Their entries do not count toward the scan limit. */
    skipRoots?: readonly string[];
  },
): void {
  const shadowed = new Set<string>();
  const shadowedDirs: string[] = [];
  const skipRoots = (opts.skipRoots ?? []).map((p) => realTarget(p));
  const isSkipped = (target: string) => skipRoots.some((skip) => inside(skip, target, false));
  const underShadowedDir = (target: string) => shadowedDirs.some((d) => inside(d, target, false));
  const shadowDir = (dir: string) => {
    if (shadowed.has(dir) || underShadowedDir(dir) || isSkipped(dir)) return;
    shadowed.add(dir);
    shadowedDirs.push(dir);
    args.push("--tmpfs", dir, "--remount-ro", dir);
  };
  const shadowPath = (target: string) => {
    if (shadowed.has(target) || underShadowedDir(target) || isSkipped(target) || !opts.exists(target)) return;
    if (opts.isDir(target)) {
      shadowDir(target);
      return;
    }
    shadowed.add(target);
    args.push("--ro-bind", opts.sentinel, target);
  };

  const scans = opts.scanRoots.filter((r) => opts.exists(r) && opts.isDir(r)).map((r) => findSandboxShadows(r, { skipRoots }));
  // Hide `.git` and bare-Git directories completely (read + write) on both RO and RW mounts so
  // deleted credentials in `.git/objects`, `.git/logs/HEAD`, or `.git/modules/*/config` stay inaccessible.
  for (const dir of [...new Set(scans.flatMap((scan) => scan.gitDirs))].sort((a, b) => a.length - b.length)) {
    shadowDir(dir);
  }
  for (const d of opts.denied) {
    const real = realTarget(d);
    if (!opts.mountedRoots.some((root) => inside(root, d, false) || inside(root, real, false))) continue;
    shadowPath(real);
    if (d !== real) shadowPath(d);
  }
  const incomplete: string[] = [];
  for (const { secretDirs, secretFiles, unscannedDirs } of scans) {
    incomplete.push(...unscannedDirs);
    for (const secretDir of [...secretDirs].sort((a, b) => a.length - b.length)) shadowDir(secretDir);
    for (const secret of secretFiles) {
      if (!shadowed.has(secret) && !underShadowedDir(secret) && !isSkipped(secret)) {
        shadowed.add(secret);
        args.push("--ro-bind", opts.sentinel, secret);
      }
    }
  }
  // Hide uninspected subtrees last so a later bind never re-exposes an entry inside a hidden directory.
  for (const dir of [...new Set(incomplete)].sort((a, b) => a.length - b.length)) {
    shadowDir(dir);
  }
}

/** Thrown when a process that must run inside an OS sandbox would have to run without one. */
export class SandboxUnavailableError extends Error {
  readonly role: string;
  constructor(role: string, message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
    this.role = role;
  }
}

/** What to do about a missing sandbox, worded for the person reading the terminal or log. */
export function sandboxRemediation(platform: NodeJS.Platform = process.platform): string {
  if (platform === "linux") {
    return "Install bubblewrap (for example `sudo apt install bubblewrap`, `sudo dnf install bubblewrap` or `sudo pacman -S bubblewrap`). If it is installed but cannot start, your system restricts unprivileged user namespaces: on Ubuntu 24.04 and later allow them for bwrap in AppArmor, and inside a container run with user namespaces enabled.";
  }
  if (platform === "win32") return "A process sandbox for Windows is not available in this version.";
  if (platform === "darwin") return "macOS Seatbelt (/usr/bin/sandbox-exec) could not be used. It cannot be applied from inside another sandbox: start the app from a normal terminal or its own launcher.";
  return "This operating system has no supported process sandbox.";
}

/** What to do about a failed check. A Node that cannot start is not a sandbox that cannot be used. */
export function probeRemediation(err: unknown): string {
  const printed = err instanceof ProbeFailure ? err.printed : "";
  // Both sandbox programs put their own name in front of what they print.
  if (!printed || /^(sandbox-exec|bwrap): /.test(printed)) return sandboxRemediation();
  return `Node.js ${process.version} (${process.execPath}) could not start inside the sandbox. Install Node.js from nodejs.org and put it first on your PATH. If you used the installer, run it again.`;
}

export function withoutEngine(role: string, what: string): never {
  throw new SandboxUnavailableError(role, `${what} requires OS confinement. ${sandboxRemediation()}`);
}

/** Detects which OS process-sandbox engine is available on this host. */
export function detectProcessSandboxEngine(platform = process.platform): ProcessSandboxEngine {
  if (platform === "darwin" && fs.existsSync(SANDBOX_EXEC)) return "macos-seatbelt";
  if (platform === "linux" && findBwrap()) return "linux-bwrap";
  return "none";
}

export function stripLinuxSecretEnv(env: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k === "DBUS_SESSION_BUS_ADDRESS" || k === "GNOME_KEYRING_CONTROL" || k === "SSH_AUTH_SOCK") continue;
    clean[k] = v;
  }
  return clean;
}

export function bwrapEnvArgs(env: Record<string, string>): string[] {
  const out: string[] = ["--clearenv"];
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out.push("--setenv", k, v);
  }
  return out;
}

export interface BwrapBaseOptions {
  /** Mount `/tmp` as a bounded tmpfs (size in bytes, or `"ro"` for a 16 MiB read-only `/tmp`). */
  tmpfsTmp?: number | "ro";
  /** Environment variables applied via `--clearenv --setenv ...` (omit to configure env later). */
  env?: Record<string, string>;
  /** Initial working directory inside the sandbox (`--chdir`). */
  chdir?: string;
}

/** Shared Bubblewrap namespace, capability, and minimal `/`/`/dev`/`/proc` preamble used across all Linux sandboxes. */
export function bwrapBaseArgs(opts: BwrapBaseOptions = {}): string[] {
  const args = [
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--cap-drop", "ALL",
    "--die-with-parent",
    "--new-session",
    ...(opts.env ? bwrapEnvArgs(opts.env) : []),
    "--tmpfs", "/",
    "--dev", "/dev",
    "--proc", "/proc",
  ];
  if (opts.tmpfsTmp === "ro") {
    args.push("--size", "16777216", "--tmpfs", "/tmp", "--remount-ro", "/tmp");
  } else if (typeof opts.tmpfsTmp === "number" && opts.tmpfsTmp > 0) {
    args.push("--size", String(opts.tmpfsTmp), "--tmpfs", "/tmp");
  }
  if (opts.chdir) args.push("--chdir", opts.chdir);
  return args;
}

/**
 * Linux: takes bubblewrap's options off its command line and off its own environment.
 *
 * Built the plain way, those options include `--setenv NAME VALUE` for every variable the child
 * gets, and a command line is readable by every user on the machine (`/proc/<pid>/cmdline`). The
 * same variables were also bubblewrap's own environment, where `LD_PRELOAD` would load a library
 * into bubblewrap itself, before any sandbox exists. Here the options go down a private pipe
 * (`--args <fd>`, which bubblewrap reads as NUL-separated options) and bubblewrap runs with a
 * fixed minimal environment. Only the command and its own arguments stay on the command line.
 */
export function hideBwrapOptions(wrapped: WrappedSpawn, fd: number): WrappedSpawn {
  if (wrapped.engine !== "linux-bwrap" || wrapped.optionsFd) return wrapped;
  const split = wrapped.args.indexOf("--");
  if (split < 0) return wrapped;
  const options = wrapped.args.slice(0, split);
  const data = Buffer.from(options.map((option) => `${option}\0`).join(""), "utf8");
  return {
    ...wrapped,
    args: ["--args", String(fd), ...wrapped.args.slice(split)],
    env: { PATH: "/usr/bin:/bin" },
    optionsFd: { fd, data },
  };
}

/**
 * Starts a wrapped command. On Linux the sandbox options travel on an extra inherited pipe, added
 * after the descriptors in `stdio`; everywhere else this is a plain spawn.
 *
 * Bubblewrap first starts a copy of itself, which waits for it. `--die-with-parent` protects that copy only later.
 * A signal to bubblewrap alone can leave the copy waiting forever, with the child's pipes open, so `close` never
 * comes. Both are in one process group until then, so `kill` signals the group.
 */
export function spawnWrapped(wrapped: WrappedSpawn, options: { cwd?: string; stdio: ("pipe" | "ignore" | "inherit" | number)[]; detached?: boolean; windowsHide?: boolean }): ChildProcess {
  const hidden = hideBwrapOptions(wrapped, options.stdio.length);
  const stdio: StdioOptions = hidden.optionsFd ? [...options.stdio, "pipe"] : options.stdio;
  const grouped = hidden.engine === "linux-bwrap";
  const child = spawn(hidden.command, hidden.args, { cwd: options.cwd, env: hidden.env, stdio, windowsHide: options.windowsHide, detached: grouped || options.detached });
  if (grouped) {
    const killOne = child.kill.bind(child);
    child.kill = (signal) => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, signal ?? "SIGTERM");
        } catch {
          // The group is gone. killOne reports that.
        }
      }
      return killOne(signal);
    };
  }
  if (hidden.optionsFd) {
    const pipe = child.stdio[hidden.optionsFd.fd] as NodeJS.WritableStream | null | undefined;
    pipe?.on("error", () => undefined);
    pipe?.end(hidden.optionsFd.data);
  }
  return child;
}

export const LINUX_MINIMAL_SYSTEM_RO_MOUNTS = [
  "/usr",
  "/lib",
  "/lib64",
  "/bin",
  "/sbin",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/alternatives",
] as const;

/** Offline runtime and local ML workers: runtime libs and timezone only (no CA store or resolver config, `F284`). */
export const LINUX_OFFLINE_SYSTEM_RO_MOUNTS = [
  ...LINUX_MINIMAL_SYSTEM_RO_MOUNTS,
  "/etc/localtime",
] as const;

/** Offline TLS-capable egress workers: adds system CA bundles without resolver/hosts/nsswitch (`F284`). */
export const LINUX_TLS_SYSTEM_RO_MOUNTS = [
  ...LINUX_OFFLINE_SYSTEM_RO_MOUNTS,
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/pki",
] as const;

/** Full Linux system read-only mounts for children that talk to the local gateway/resolver (e.g. Claude CLI). */
export const LINUX_SYSTEM_RO_MOUNTS = [
  ...LINUX_TLS_SYSTEM_RO_MOUNTS,
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/passwd",
  "/etc/group",
] as const;
