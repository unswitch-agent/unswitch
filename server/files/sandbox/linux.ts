// Linux Bubblewrap (bwrap) namespace sandbox driver for the file worker.
//
// Confines worker.mjs inside unprivileged mount + network + PID + IPC namespaces:
// - `--unshare-all` creates an empty network namespace (zero network access at the kernel level).
// - `--tmpfs /` hides the entire host filesystem; ONLY OS runtime libs, Node, worker.mjs (and its
//   companion rules/framing modules), and the user's granted folders are bind-mounted into the namespace.
// - Read-only grants use `--ro-bind`; writable grants use `--bind` (ordered outermost-first).
// - Existing `.git`/bare-Git dirs and secret dirs inside mounted grants are replaced with empty
//   read-only tmpfs (`--tmpfs` + `--remount-ro`), and secret files or `alwaysDenied()` entries inside
//   mounted trees are shadowed with an unreadable sentinel or empty read-only tmpfs.

import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../../store/data-dir.ts";
import { brokerDirectory } from "../../store/private.ts";
import { applyBwrapShadows, bwrapBaseArgs, findBwrap, LINUX_MINIMAL_SYSTEM_RO_MOUNTS, safeNodeMounts, sandboxRemediation } from "../../security/sandbox-platform.ts";
import { inside, realTarget } from "../paths.ts";
import { workerCompanionFiles } from "./shadow.ts";
import type { GrantSpec, SandboxDriver, SpawnSpec } from "./types.ts";

export { findBwrap, safeNodeMounts };

export interface BuildBwrapOptions {
  strict: boolean;
  denied: string[];
  nodePath?: string;
  /** Path to an unreadable (0000) empty file used to shadow secret files inside shared folders. */
  unreadableSentinel?: string;
  /** Optional override for tests so we can verify arg structure without inspecting the host filesystem. */
  existingPaths?: Set<string>;
}

/** Creates an empty 0000-mode sentinel file so bind-mounting over `.env` causes EACCES on read. */
function ensureUnreadableSentinel(dataDir = DATA_DIR): string {
  const file = path.join(brokerDirectory(path.join(dataDir, "broker-private")), "sandbox-deny");
  try {
    fs.closeSync(fs.openSync(file, "wx", 0o000));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0 || (stat.mode & 0o777) !== 0) throw new Error("Invalid file sandbox sentinel.");
  return file;
}

/** Pure builder for `bwrap` argv, exported for cross-platform unit testing. */
export function buildBwrapArgs(grants: GrantSpec[], workerPath: string, configJson: string, opts: BuildBwrapOptions): string[] {
  const nodePath = opts.nodePath ?? realTarget(process.execPath);
  const workerReal = realTarget(workerPath);
  const exists = (p: string) => (opts.existingPaths ? opts.existingPaths.has(p) : fs.existsSync(p));
  const isDir = (p: string) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };

  const args: string[] = bwrapBaseArgs({
    env: { PATH: "/usr/bin:/bin" },
    chdir: "/",
  });

  // Minimal read-only runtime mounts so Node can load shared libraries.
  for (const sysPath of LINUX_MINIMAL_SYSTEM_RO_MOUNTS) {
    if (exists(sysPath)) args.push("--ro-bind", sysPath, sysPath);
  }
  if (!opts.strict && exists("/etc")) {
    args.push("--ro-bind", "/etc", "/etc");
  }

  // Narrowly mount custom Node binary + verified lib dirs (never `$HOME` or `~/.local`).
  const extraMountedTrees: string[] = [];
  for (const m of safeNodeMounts(nodePath, opts.denied, exists)) {
    args.push("--ro-bind", m, m);
    extraMountedTrees.push(m);
  }

  // Worker script and its companion plain-JS modules (read-only).
  args.push("--ro-bind", workerReal, workerReal);
  // A fixed path inside the private root avoids LD_PRELOAD splitting install paths on spaces.
  const filter = path.join(path.dirname(workerReal), "build/file-filter.node");
  args.push("--ro-bind", filter, "/file-filter.node", "--setenv", "LD_PRELOAD", "/file-filter.node");
  for (const companion of [...workerCompanionFiles(workerReal), filter]) {
    if (exists(companion)) args.push("--ro-bind", companion, companion);
  }

  // User grants ordered outermost-first so nested read-only grants override outer writable grants.
  // Skip redundant nested mounts with the same effective mode so Linux does not create artificial
  // cross-mount EXDEV boundaries for file moves inside a single shared tree.
  const ordered = grants.map((g) => ({ path: g.path, mode: g.mode })).sort((a, b) => a.path.length - b.path.length);
  const mounted: GrantSpec[] = [];
  for (const g of ordered) {
    const enclosing = mounted.findLast((m) => inside(m.path, g.path));
    if (enclosing && enclosing.mode === g.mode) continue;
    mounted.push(g);
    args.push(g.mode === "write" ? "--bind" : "--ro-bind", g.path, g.path);
  }

  // Shadow alwaysDenied() entries, `.git`/bare-Git dirs (read + write), secret dirs, secret files,
  // and uninspected subtrees inside any mounted grant or Node lib mount via the shared bwrap helper.
  applyBwrapShadows(args, {
    scanRoots: mounted.map((g) => g.path),
    mountedRoots: [...mounted.map((g) => g.path), ...extraMountedTrees],
    denied: opts.denied,
    sentinel: opts.unreadableSentinel ?? "/dev/null",
    exists,
    isDir,
  });

  // Creating mount points needs a writable tmpfs during setup. Seal it before starting Node.
  // Bubblewrap remounts only this mount, so explicit writable grants stay writable.
  args.push("--remount-ro", "/", "--", nodePath, "--disable-sigusr1", workerReal, configJson);
  return args;
}

export const linuxSandboxDriver: SandboxDriver = {
  engine: "linux-bwrap",
  label: "Linux Bubblewrap",
  strictDeniedSample: "/etc/hosts",

  available() {
    if (process.platform !== "linux") {
      return { ok: false, reason: "Not running on Linux.", remediation: "" };
    }
    if (!findBwrap()) {
      return {
        ok: false,
        reason: "Bubblewrap (bwrap) is not installed on this computer.",
        remediation: sandboxRemediation("linux"),
      };
    }
    return { ok: true };
  },

  spawnSpec(grants, workerPath, configJson, { strict, denied, dataDir }): SpawnSpec {
    const bwrap = findBwrap() ?? "/usr/bin/bwrap";
    return {
      command: bwrap,
      args: buildBwrapArgs(grants, workerPath, configJson, { strict, denied, unreadableSentinel: ensureUnreadableSentinel(dataDir) }),
      cwd: "/",
      env: { PATH: "/usr/bin:/bin" },
    };
  },
};
