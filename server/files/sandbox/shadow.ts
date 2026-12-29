// Shared bounded directory walker used by sandbox drivers (Linux bwrap and macOS Seatbelt
// bare-repo scan) to locate Git storage, secret directories, and secret files
// inside granted folders for OS-layer shadowing.

import fs from "node:fs";
import path from "node:path";
import { foldName, isSecretFile, looksLikeGitStorage, SECRET_DIRS } from "../rules.mjs";

export interface SandboxShadows {
  /** Standard `.git` folders and bare Git repository roots. */
  gitDirs: string[];
  /** Non-`.git`-named bare Git repository roots (needed by macOS Seatbelt where `.git` / `*.git` are already matched by regex). */
  bareGitDirs: string[];
  /** Nested secret directories (`.aws`, `.ssh`, `.kube`, etc.) to hide completely. */
  secretDirs: string[];
  /** Individual secret files (including `.git/config`, `.git/credentials` and each `config.worktree`). */
  secretFiles: string[];
  /** Portions of the tree whose contents could not be verified. */
  unscannedDirs: string[];
}

export const DEFAULT_SHADOW_MAX_DEPTH = 10;
export const DEFAULT_SHADOW_MAX_ENTRIES = 16000;
/** The entry limit applies to each folder at the top of a scan. All of them together may use it this many times. */
const MAX_FULL_FOLDERS = 8;
const MAX_LINKED_WORKTREES = 256;

/**
 * Bounded scan of `root` for `.git` / bare Git repositories, credential directories, and secret
 * files. Never follows symlinks and caps both depth and visited entries so huge repositories
 * cannot stall startup. A folder over a limit goes to `unscannedDirs`, but never `root` for having
 * many entries: hiding it would hide everything the sandbox was given.
 *
 * When `bareGitOnly` is true (macOS Seatbelt, where regex rules already block `.git`, `*.git`,
 * `SECRET_DIRS`, and `isSecretFile` at any depth), ordinary deep subtrees and `node_modules` are
 * not added to `unscannedDirs` simply because of scan depth/size limits.
 */
export function findSandboxShadows(
  root: string,
  opts: { maxDepth?: number; maxEntries?: number; bareGitOnly?: boolean; skipRoots?: readonly string[] } = {},
): SandboxShadows {
  const maxDepth = opts.maxDepth ?? DEFAULT_SHADOW_MAX_DEPTH;
  const maxEntries = opts.maxEntries ?? DEFAULT_SHADOW_MAX_ENTRIES;
  const bareGitOnly = opts.bareGitOnly === true;
  const gitDirs: string[] = [];
  const bareGitDirs: string[] = [];
  const secretDirs: string[] = [];
  const secretFiles: string[] = [];
  const unscannedDirs = new Set<string>();
  const skipped = new Set(opts.skipRoots);
  const maxTotal = bareGitOnly ? maxEntries : maxEntries * MAX_FULL_FOLDERS;
  let seen = 0;
  /** What was seen before the current folder at the top. */
  let before = 0;
  const overLimit = () => seen - before >= maxEntries || seen >= maxTotal;

  // The walk below stops at Git storage, so the secret files inside it are recorded here by name.
  const recordGitSecrets = (gitRoot: string) => {
    const candidates = ["config", "credentials", "config.worktree"].map(name => path.join(gitRoot, name));
    try {
      const linked = fs.readdirSync(path.join(gitRoot, "worktrees"), { withFileTypes: true });
      for (const entry of linked.slice(0, MAX_LINKED_WORKTREES)) {
        if (entry.isDirectory()) candidates.push(path.join(gitRoot, "worktrees", entry.name, "config.worktree"));
      }
    } catch {
      // No linked worktrees.
    }
    for (const candidate of candidates) {
      try {
        if (fs.lstatSync(candidate).isFile()) secretFiles.push(candidate);
      } catch {
        // Not present.
      }
    }
  };

  // Check if the granted root itself is a bare Git repo.
  if (looksLikeGitStorage(root)) {
    gitDirs.push(root);
    if (!foldName(path.basename(root)).endsWith(".git")) bareGitDirs.push(root);
    recordGitSecrets(root);
  }

  const walk = (dir: string, depth: number) => {
    if (overLimit()) { if (!bareGitOnly) unscannedDirs.add(dir); return; }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      unscannedDirs.add(dir);
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (skipped.has(full)) continue;
      if (depth === 0 && !bareGitOnly) before = seen;
      else if (overLimit()) { if (!bareGitOnly) unscannedDirs.add(dir); return; }
      seen++;
      if (e.isSymbolicLink()) continue;
      const folded = foldName(e.name);
      if (e.isDirectory()) {
        if (SECRET_DIRS.has(folded)) {
          secretDirs.push(full);
          continue;
        }
        if (folded === ".git" || folded.endsWith(".git")) {
          gitDirs.push(full);
          recordGitSecrets(full);
          continue;
        }
        if (looksLikeGitStorage(full)) {
          gitDirs.push(full);
          bareGitDirs.push(full);
          recordGitSecrets(full);
          continue;
        }
        if (depth < maxDepth && folded !== "node_modules") {
          walk(full, depth + 1);
        } else if (!bareGitOnly) {
          unscannedDirs.add(full);
        }
      } else if (!bareGitOnly && e.isFile() && isSecretFile(full)) {
        secretFiles.push(full);
      }
    }
  };

  walk(root, 0);
  return {
    gitDirs: [...new Set(gitDirs)],
    bareGitDirs: [...new Set(bareGitDirs)],
    secretDirs: [...new Set(secretDirs)],
    secretFiles: [...new Set(secretFiles)],
    unscannedDirs: [...unscannedDirs],
  };
}

/** Companion plain-JS modules imported by `worker.mjs` that sandbox drivers must allow reading. */
export function workerCompanionFiles(workerReal: string): string[] {
  const dir = path.dirname(workerReal);
  return [
    path.join(dir, "rules.mjs"),
    path.join(dir, "note-inspectors.mjs"),
    path.join(dir, "binary-inspectors.mjs"),
    path.join(dir, "office-markup.mjs"),
    path.join(dir, "target.mjs"),
    path.resolve(dir, "../workers/framing.mjs"),
    path.resolve(dir, "../security/policy-kernel.mjs"),
    path.resolve(dir, "../security/policy-kernel.generated.mjs"),
    path.resolve(dir, "../security/policy-kernel.sha256"),
    path.resolve(dir, "../security/policy-kernel.wasm"),
  ];
}
