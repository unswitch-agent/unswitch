// Canonical path, secret-file, Git-storage, and folder safety rules shared between the runtime
// (`server/files/paths.ts`) and the isolated file helper (`server/files/worker.mjs`).
// Plain zero-dependency ESM so the OS-sandboxed file worker needs nothing outside Node.

import fs from "node:fs";
import path from "node:path";
import { officeFileProblem, safeNoteContent } from "./binary-inspectors.mjs";
import { ANY_URI_SCHEME_RE, hasActiveHtmlTag, hasRemoteMarkdownImage, REMOTE_OR_DATA_URL_RE } from "./note-inspectors.mjs";
import { wasmDecideHostWrite, wasmIsAutoRunOrScript, wasmIsSecretFile } from "../security/policy-kernel.mjs";

/** macOS APFS/HFS+ and Windows NTFS are case-insensitive by default. */
export const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

/** Windows folders attached to the Linux runtime (`shared/windows-paths.ts`) ignore case as they do on Windows. */
const ignoresCase = (p) => CASE_INSENSITIVE_FS || /^\/windows\/[a-z](?:\/|$)/.test(String(p));

/** Zero-width, bidi override, and control characters that can spoof filenames on APFS/NTFS. */
export const INVISIBLE_OR_BIDI_RE = /[\p{Cc}\p{Default_Ignorable_Code_Point}]/gu;

/** True if a path contains NUL, control chars, or invisible bidi/zero-width spoofing characters. */
export function hasUnsafePathChars(p) {
  INVISIBLE_OR_BIDI_RE.lastIndex = 0;
  return INVISIBLE_OR_BIDI_RE.test(String(p));
}

/**
 * A backslash separates folders on Windows only. On macOS and Linux it is an ordinary file-name
 * character, so `/share/sub\x.txt` is a file in `/share`, not something inside `/share/sub`.
 */
export const slashes = (p) => (process.platform === "win32" ? String(p).replace(/\\/g, "/") : String(p));

export function norm(p, caseInsensitive = ignoresCase(p)) {
  const cleaned = slashes(String(p).normalize("NFC").replace(INVISIBLE_OR_BIDI_RE, ""));
  return caseInsensitive ? cleaned.toLowerCase() : cleaned;
}

/**
 * One file or folder name, folded as far as any file system might fold it: compatibility
 * normalisation plus full case folding. APFS treats `ſ` as `s`, `ﬁ` as `fi`, `ﬆ` as `st` and `ß`
 * as `ss` when it compares names, which `toLowerCase()` alone does not. This folds more than any
 * one file system does: the safe direction for rules that deny or force review, never for deciding
 * that a path is inside a shared folder (use `inside()` for that).
 */
export function foldName(name) {
  const raw = String(name);
  if (!/[^\x20-\x7e]/.test(raw)) return raw.toLowerCase();
  return raw.normalize("NFKC").replace(INVISIBLE_OR_BIDI_RE, "").toLowerCase().toUpperCase().toLowerCase().normalize("NFKC");
}

/** The names along a path, each folded with `foldName`. Split first, so folding cannot add a separator. */
export function foldedSegments(p) {
  return slashes(String(p)).split("/").filter(Boolean).map(foldName);
}

/**
 * True when `target` is `root` or somewhere inside it. Both must already be resolved. Strict:
 * folding more here could make a different folder on disk look as if it were inside a shared one.
 */
export function inside(root, target, caseInsensitive = ignoresCase(root)) {
  const r = norm(root, caseInsensitive);
  const t = norm(target, caseInsensitive);
  const prefix = r.endsWith("/") ? r : `${r}/`;
  return t === r || t.startsWith(prefix);
}

/**
 * Like `inside()`, but compared with the aggressive fold. Only for decisions that deny (is this
 * under a closed location, does this folder hold a protected one), where matching too much is safe.
 */
export function insideFolded(root, target) {
  const r = foldedSegments(root);
  const t = foldedSegments(target);
  return r.length <= t.length && r.every((segment, i) => segment === t[i]);
}

/** Named-argument wrapper around `insideFolded` so parent/child direction cannot be inverted. */
export function isPathWithin({ parent, child }) {
  return insideFolded(parent, child);
}

/**
 * Resolves links (and canonical on-disk casing on macOS/Windows via `realpathSync.native`) for
 * the part of a path that exists, so a symlink or casing trick cannot escape a shared folder or
 * bypass deny-lists.
 */
export function realTarget(target) {
  let existing = path.resolve(target);
  const rest = [];
  const realpath = fs.realpathSync.native ?? fs.realpathSync;
  for (;;) {
    try {
      return path.join(realpath(existing), ...rest.reverse());
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return path.resolve(target);
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

/** True when `dir` holds what Git needs to treat it as a repository's own storage. */
export function looksLikeGitStorage(dir) {
  try {
    return fs.statSync(path.join(dir, "HEAD")).isFile() && fs.statSync(path.join(dir, "objects")).isDirectory() && fs.statSync(path.join(dir, "refs")).isDirectory();
  } catch {
    return false;
  }
}

/** True when `target` is itself (or inside at any depth above it) a folder Git would use as repository storage. */
export function insideGitStorage(target) {
  let dir = path.resolve(target);
  while (true) {
    if (looksLikeGitStorage(dir)) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * A `.git` folder (or bare Git repository storage) holds hooks and config (`core.fsmonitor`,
 * `core.sshCommand`) that Git runs by itself, so writing inside one is never allowed.
 */
export function inGitFolder(target, caseInsensitive = true) {
  const parts = caseInsensitive ? foldedSegments(target) : norm(target, false).split("/");
  if (parts.some((segment) => segment === ".git")) return true;
  if (parts.slice(0, -1).some((segment) => segment.endsWith(".git"))) return true;
  return insideGitStorage(target);
}

export const SAFE_ENV_TEMPLATE_SUFFIXES = ["example", "sample", "template", "dist", "defaults"];
export const SAFE_ENV_TEMPLATES = new Set(SAFE_ENV_TEMPLATE_SUFFIXES.map((s) => `.env.${s}`));

/** Directories whose contents are treated as secrets even when nested inside a shared project folder. */
export const SECRET_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".azure", ".1password", ".docker", ".password-store"]);

/** Declarative secret-file spec shared between `isSecretFile()` and macOS Seatbelt ERE generation (`F69`). */
export const SECRET_BACKUP_EXTENSIONS = ["bak", "old", "orig", "backup", "save", "tmp", "copy", "swp", "swo"];
export const SECRET_KEY_SUFFIX_EXTENSIONS = ["key", "pem", "p12", "pfx", "ppk", "p8", "jks", "jceks", "der"];
export const SECRET_EXTENSIONS = [
  "pem", "key", "p12", "pfx", "jks", "jceks", "der", "keystore", "kdbx", "kdb", "pkcs12", "pkcs8", "bks",
  "tfvars", "tfstate", "ppk", "p8", "age", "gpg", "asc", "ovpn", "keytab",
];
export const SECRET_PREFIX_BASENAMES = ["terraform.tfstate", "kubeconfig"];
export const SECRET_GIT_BASENAMES = ["config", "credentials"];
export const PRIVATE_KEY_ALGORITHMS = ["rsa", "ed25519", "ecdsa", "dsa"];
export const SECRET_NESTED_DIRS = [[".config", "gcloud"]];
export const SECRET_NESTED_FILES = [
  { parents: [".obsidian", "plugins", "*"], file: "data.json" },
  { parents: ["gh"], file: "hosts.yml" },
  { parents: [".m2"], file: "settings.xml" },
  { parents: [".gem"], file: "credentials" },
];
export const SECRET_JSON_EXACT_SUFFIXES = [".tfvars.json"];
export const SECRET_JSON_RULES = [
  { kind: "prefix-sep", first: "service", second: "account" },
  { kind: "contains", word: "credentials" },
  { kind: "prefix", word: "client_secret" },
  { kind: "contains-sep", first: "firebase", second: "adminsdk" },
];

export const SECRET_BASENAMES = new Set([
  ".envrc",
  ".vault-token",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  ".htpasswd",
  ".htdigest",
  ".pgpass",
  ".pg_service.conf",
  ".my.cnf",
  ".s3cfg",
  ".boto",
  ".dockercfg",
  ".terraformrc",
  "terraform.rc",
  ".rclone.conf",
  "rclone.conf",
  ".smbcredentials",
  "gradle.properties",
  "keystore.properties",
  "pip.conf",
  "nuget.config",
  "wg0.conf",
  "_netrc",
  "fish_history",
  "env.production",
  "sftp-config.json",
  ".secrets",
  ".credentials",
  ".token",
  ".tokens",
  ".bash_history",
  ".zsh_history",
  ".sh_history",
  ".python_history",
  ".psql_history",
  ".mysql_history",
  ".node_repl_history",
  ".rediscli_history",
  "credentials",
  "credentials.json",
  "credentials.csv",
  "credentials.yml",
  "credentials.yaml",
  "credentials.yml.enc",
  "credentials.yaml.enc",
  "credentials.ini",
  "credentials.properties",
  "credentials.xml",
  // Cargo registry tokens (`.cargo/credentials.toml`) and Yarn's `npmAuthToken`.
  "credentials.toml",
  ".yarnrc.yml",
  // Per-worktree Git settings, which carry the same remote sign-ins as `.git/config`.
  "config.worktree",
  ".dev.vars",
  "service-account.json",
  "service_account.json",
  "key.json",
  "sa.json",
  "secrets.json",
  "secret.json",
  "secrets.yml",
  "secret.yml",
  "secrets.yaml",
  "secret.yaml",
  "secrets.toml",
  "secrets.ini",
  "secrets.env",
  "auth.json",
  "token.json",
  "tokens.json",
  "kubeconfig",
  "terraform.tfstate",
  "terraform.tfstate.backup",
  "vault.enc",
  "vault.key",
  "vault.key.dpapi",
  "composio-connect.json",
  "session-secret",
  ".dockerconfigjson",
]);

/**
 * True for files or directories that typically hold private keys, passwords, or environment
 * secrets even when sitting inside a user-shared project folder (including nested `.aws`,
 * `.aws/credentials`, `.git/config`, bare `*.git/config`, `terraform.tfstate`, etc.).
 * Template files like `.env.example` stay readable unless inside a secret directory.
 */
export function isSecretFile(target) {
  const raw = String(target);
  const base = foldName(path.basename(raw));
  const maybeGitConfig = SECRET_GIT_BASENAMES.some((name) => base.startsWith(name));
  return wasmIsSecretFile(raw, process.platform === "win32", maybeGitConfig && insideGitStorage(raw));
}

/**
 * Why a folder may not be moved or deleted as a whole, or null when it may.
 * Non-empty folders are already refused by `decideHostWrite` ("Only empty folders..."),
 * so top-level grant, denied-place, secret-dir and Git-storage checks decide all refusals (`F213`).
 */
export function folderRefusal(dir, grantPaths, denied) {
  if (grantPaths.some((g) => insideFolded(dir, g))) return "it is a shared folder or has one inside it";
  if (denied.some((p) => insideFolded(dir, p))) return "it has a location inside it that is never available to the assistant";
  if (foldName(path.basename(dir)).endsWith(".git") || looksLikeGitStorage(dir)) return "it is a Git repository folder";
  if (isSecretFile(dir)) return "it is a folder for keys and sign-ins";
  return null;
}

/**
 * Why a folder may not be moved to `dst`, or null when it may: the new path must not take the
 * place of a shared folder or an always-denied place, must not turn what is inside into a
 * credential folder (such as `.aws`), and must not rename a folder into `.git` or `*.git`.
 */
export function folderDestinationRefusal(dst, grantPaths, denied) {
  if (grantPaths.some((g) => insideFolded(dst, g))) return "the new location is a shared folder or would hold one";
  if (denied.some((p) => insideFolded(dst, p))) return "the new location would hold a place that is never available to the assistant";
  if (isSecretFile(path.join(dst, "x"))) return "the new location is a folder for keys and sign-ins";
  if (inGitFolder(path.join(dst, "x"))) return "the new location is a Git repository folder";
  return null;
}

/**
 * The part of `target` below `root`, or null when it is not inside. Both must already be resolved.
 * `inside()` ignores letter case and accents, but some disks do not. A different spelling of `root`
 * counts only when it is the same folder on disk. Otherwise the result starts with `..` and is refused.
 */
export function relativeInside(root, target) {
  if (!inside(root, target)) return null;
  const relative = path.relative(root, target);
  if (!relative.startsWith("..")) return relative;
  const depth = path.resolve(root).split(path.sep).length;
  const names = path.resolve(target).split(path.sep);
  return realTarget(names.slice(0, depth).join(path.sep)) === realTarget(root) ? names.slice(depth).join(path.sep) : relative;
}

/** The most specific shared folder containing the target. */
export function bestGrant(grants, target, caseInsensitive = ignoresCase(target)) {
  let best;
  for (const g of grants) if (inside(g.path, target, caseInsensitive) && (!best || g.path.length > best.path.length)) best = g;
  return best;
}

export const AUTO_RUN_DIRS = new Set([
  ".husky",
  ".vscode",
  ".claude",
  ".cursor",
  ".idea",
  ".obsidian",
  ".devcontainer",
  ".githooks",
  ".circleci",
  ".zed",
  ".windsurf",
  ".codex",
  ".gemini",
  ".direnv",
  // Cline reads `.clinerules` as a file or as a folder of rule files.
  ".clinerules",
  ".continue",
  ".roo",
  ".kiro",
  ".amazonq",
  ".aider",
  ".opencode",
  ".goose",
  ".gitlab",
]);

// These tables also generate the Rust worker's policy via scripts/generate-policy-rules.mjs.
export const AUTO_RUN_NESTED_PATHS = [
  [".github", "workflows"], [".github", "actions"], [".github", "copilot-instructions.md"],
  [".cargo", "config.toml"], [".cargo", "config"],
];
export const AUTO_RUN_BASENAMES = [
  ".envrc", ".gitattributes", ".gitmodules", ".mcp.json", "claude.md", "agents.md", "gemini.md",
  ".cursorrules", ".windsurfrules", ".clinerules", "jenkinsfile", "flake.nix", "project.pbxproj",
  "package.json", "makefile", "gnumakefile", "bsdmakefile", "justfile", ".justfile", "procfile",
  "rakefile", "gemfile", "pyproject.toml", "setup.py", "cargo.toml", "build.rs", "cmakelists.txt",
  "dockerfile", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml", "mise.toml",
  ".mise.toml", "mise.local.toml", ".mise.local.toml", "taskfile.yml", "taskfile.yaml", "deno.json",
  "deno.jsonc", "bunfig.toml", ".pre-commit-config.yaml", ".yarnrc", ".yarnrc.yml", ".gitconfig",
  ".bashrc", ".bash_profile", ".zshrc", ".zshenv", ".zprofile", ".zlogin", ".profile", ".gitlab-ci.yml",
  ".gdbinit", ".lldbinit", ".vimrc", ".exrc", ".rprofile", "agents.override.md", "opencode.json",
  "opencode.jsonc", ".aider.conf.yml", ".aider.conf.yaml", ".goosehints", ".rules", "tox.ini",
  "setup.cfg", "lefthook.yml", ".lefthook.yml", "lefthook-local.yml", ".overcommit.yml", "turbo.json",
  "nx.json", "pnpm-workspace.yaml", "brewfile", "vagrantfile", "tiltfile", "earthfile", "containerfile",
  "skaffold.yaml", "devbox.json", ".devcontainer.json", "shell.nix", "default.nix", ".bazelrc",
  "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "pom.xml", "gradlew",
  "mvnw", "composer.json", "azure-pipelines.yml", "bitbucket-pipelines.yml", ".travis.yml",
  "netlify.toml", "vercel.json", "fly.toml", "head", "config", "packed-refs", "fetch_head", "orig_head",
];
export const GIT_HOOKS = [
  "applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit",
  "prepare-commit-msg", "commit-msg", "post-commit", "pre-rebase", "post-checkout", "post-merge",
  "pre-push", "pre-receive", "update", "proc-receive", "post-receive", "post-update",
  "reference-transaction", "push-to-checkout", "pre-auto-gc", "post-rewrite", "sendemail-validate",
  "fsmonitor-watchman", "post-index-change",
];
export const SCRIPT_EXTENSIONS = [
  "sh", "bash", "zsh", "fish", "command", "tool", "plist", "bat", "cmd", "ps1", "psm1", "psd1", "vbs",
  "vbe", "jse", "wsh", "scr", "url", "applescript", "scpt", "py", "pth", "rb", "pl", "js", "mjs", "cjs",
  "ts", "mts", "cts", "php", "lua", "jar", "desktop", "service", "reg", "hta", "wsf", "lnk",
  "code-workspace", "mk", "exe", "msi", "dll", "msc", "chm", "xll", "xlsm", "docm", "terminal",
  "mobileconfig", "action",
];
export const AGENT_NOTE_PREFIXES = [
  "claude", "agents", "agent", "gemini", "qwen", "crush", "warp", "opencode", "iflow", "codebuddy",
  "replit", "copilot-instructions", "skill", "instructions",
];
export const TOOL_CONFIG_NAMES = [
  "vite", "webpack", "next", "nuxt", "rollup", "esbuild", "vitest", "jest", "eslint", "prettier", "babel",
  "postcss", "tailwind",
];
export const WINDOWS_RESERVED_STEMS = [
  "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

// Everything inside an Automator workflow, action, or application bundle is part of something that runs.
export const BUNDLE_EXTENSIONS = ["workflow", "app", "action"];
export const BUNDLE_DIR = new RegExp(`\\.(${BUNDLE_EXTENSIONS.join("|")})$`);

/**
 * True when writing this file could cause code to execute automatically (shell/interpreted scripts,
 * editor/Obsidian/AI-agent configs, Git hooks/attributes, devcontainer, CI workflows, build manifests).
 * These names are writable only inside the guest.
 */
export function isAutoRunOrScript(target) {
  return wasmIsAutoRunOrScript(String(target), process.platform === "win32");
}

// Shared by every host adapter and by the dependency-free, OS-confined file worker.
export const HOST_WRITE_TYPES = new Set("md txt csv tsv pdf docx xlsx pptx png jpg jpeg gif webp heic avif bmp tiff mp3 m4a wav mp4 mov".split(" "));
export const NOTE_FILE_TYPES = new Set("md txt canvas png jpg jpeg gif webp heic avif pdf docx xlsx pptx csv".split(" "));
export const TEXT_MARKUP_TYPES = ["md", "txt", "csv"];
export const OFFICE_BINARY_TYPES = new Set(["docx", "xlsx", "pptx", "pdf"]);
/** The kinds code in the sandbox may save to a shared folder once `officeFileProblem` finds nothing wrong. */
const WORKSPACE_OFFICE_TYPES = new Set(["docx", "xlsx", "pptx"]);
const UNVERIFIED_OFFICE = "This Office file could not be checked, so it was not saved.";
export const MAX_HOST_WRITE_BYTES = 2 * 1024 * 1024;
// Only formats with a matching offline copy validator can be published from chat.
export function artifactWriteLimit(ext) {
  if (["txt", "csv", "tsv"].includes(ext)) return MAX_HOST_WRITE_BYTES;
  if (OFFICE_BINARY_TYPES.has(ext) || ["jpg", "jpeg", "png"].includes(ext)) return 8 * 1024 * 1024;
  return 0;
}

export function assertNoteMovePermissions(mode, sameVault) {
  if (mode & 0o7111) throw new Error("Notes cannot move executable files or files with special permission bits.");
  if (process.platform !== "win32" && !sameVault && (mode & 0o777) !== 0o644) {
    throw new Error("Files imported into Notes must have standard note permissions.");
  }
}


/** Shared strict allowlist for local relative note/canvas file references (no schemes, drives, traversal, or scripts). */
function isSafeLocalNoteRef(rawValue) {
  const trimmed = rawValue.trim();
  const normalized = rawValue.replace(/\\/g, "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.startsWith("//") ||
    /^[a-zA-Z]:/.test(normalized) ||
    ANY_URI_SCHEME_RE.test(trimmed) ||
    REMOTE_OR_DATA_URL_RE.test(trimmed) ||
    hasUnsafePathChars(normalized)
  ) {
    return false;
  }
  const segs = foldedSegments(normalized);
  if (
    !segs.length ||
    segs.some((s) => s === "." || s === ".." || s.startsWith(".") || s.includes(":") || WINDOWS_RESERVED_STEMS.includes(s.split(".", 1)[0]) || BUNDLE_DIR.test(s))
  ) {
    return false;
  }
  if (isAutoRunOrScript(normalized) || isSecretFile(normalized)) return false;
  const ext = path.extname(segs.at(-1)).slice(1);
  return NOTE_FILE_TYPES.has(ext);
}


export function decideHostWrite({
  path: target,
  grant,
  operation = "write",
  directory = false,
  empty = false,
  existingMode = 0,
  notesRoot,
  allowOfficeBinary = false,
  inspectOffice = false,
  content,
  sourcePath,
  externalUntrustedRead = false,
  existingTarget = false,
}) {
  if (grant?.mode !== "write") return { outcome: "refuse", reason: "This folder is shared for reading only." };
  const notes = Boolean(notesRoot && inside(notesRoot, target));
  const name = (grant?.path ? relativeInside(grant.path, target) : null) ?? (notes ? relativeInside(notesRoot, target) : null) ?? target;
  // The kernel handles the path. Only content inspectors need the extension here.
  const ext = !directory && content !== undefined ? path.extname(foldName(path.basename(name))).slice(1) : "";
  const allowedNoteType = !directory && notes && NOTE_FILE_TYPES.has(ext);
  // `ext` is empty without content, so an Office file nobody could look at stays refused.
  const inspected = inspectOffice && operation === "write" && WORKSPACE_OFFICE_TYPES.has(ext);
  const officeProblem = inspected ? officeFileProblem(Buffer.isBuffer(content) ? content : Buffer.from(content), ext) : null;
  const noteContentSafe =
    allowedNoteType && content !== undefined && !officeProblem ? safeNoteContent(ext, content, isSafeLocalNoteRef) : true;
  let hasActiveOrRemoteMarkup = false;
  if (!notes && !directory && content !== undefined && TEXT_MARKUP_TYPES.includes(ext)) {
    const text = Buffer.isBuffer(content) ? content.toString("utf8") : String(content);
    hasActiveOrRemoteMarkup = hasRemoteMarkdownImage(text) || hasActiveHtmlTag(text);
  }
  const decision = wasmDecideHostWrite({
    target,
    relative_name: name,
    is_win32: process.platform === "win32",
    grant_mode: grant.mode,
    write_policy: grant.writePolicy ?? null,
    allow_untrusted_updates: Boolean(grant.allowUntrustedUpdates),
    operation,
    directory,
    empty,
    existing_mode: existingMode,
    notes,
    allow_office_binary: allowOfficeBinary || inspected,
    source_path: sourcePath ?? null,
    external_untrusted_read: externalUntrustedRead,
    existing_target: existingTarget,
    inside_git_storage: insideGitStorage(target),
    has_content: content !== undefined,
    note_content_safe: noteContentSafe && !officeProblem,
    has_active_or_remote_markup: hasActiveOrRemoteMarkup,
  });
  if (officeProblem && decision.outcome === "refuse" && decision.reason === UNVERIFIED_OFFICE) {
    return { ...decision, reason: officeProblem, retryable: true };
  }
  return decision;
}

/** Walks up from `startDir` to locate an enclosing Obsidian vault (containing a `.obsidian` directory). */
export function findObsidianRoot(startDir) {
  let dir = startDir;
  while (true) {
    try {
      if (fs.statSync(path.join(dir, ".obsidian")).isDirectory()) return dir;
    } catch {
      // No .obsidian folder at this level.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
