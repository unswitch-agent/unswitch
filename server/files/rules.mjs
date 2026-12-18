// Canonical path, secret-file, Git-storage, and folder safety rules shared between the runtime
// (`server/files/paths.ts`) and the isolated file helper (`server/files/worker.mjs`).
// Plain zero-dependency ESM so the OS-sandboxed file worker needs nothing outside Node.

import fs from "node:fs";
import path from "node:path";
import { safeNoteContent } from "./binary-inspectors.mjs";
import { ANY_URI_SCHEME_RE, hasActiveHtmlTag, hasRemoteMarkdownImage, REMOTE_OR_DATA_URL_RE } from "./note-inspectors.mjs";

/** macOS APFS/HFS+ and Windows NTFS are case-insensitive by default. */
export const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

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

export function norm(p, caseInsensitive = CASE_INSENSITIVE_FS) {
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
  return String(name).normalize("NFKC").replace(INVISIBLE_OR_BIDI_RE, "").toLowerCase().toUpperCase().toLowerCase().normalize("NFKC");
}

/** The names along a path, each folded with `foldName`. Split first, so folding cannot add a separator. */
export function foldedSegments(p) {
  return slashes(String(p)).split("/").filter(Boolean).map(foldName);
}

/**
 * True when `target` is `root` or somewhere inside it. Both must already be resolved. Strict:
 * folding more here could make a different folder on disk look as if it were inside a shared one.
 */
export function inside(root, target, caseInsensitive = CASE_INSENSITIVE_FS) {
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

// `id_rsa`, `id_rsa~`, `id_ed25519.old`, and hardware-key files such as `id_ed25519_sk`.
const PRIVATE_KEY_NAMES = new RegExp(`^id_(${PRIVATE_KEY_ALGORITHMS.join("|")}|.*_sk)([.~_-].*)?$`);
const SECRET_EXT = new RegExp(`\\.(${SECRET_EXTENSIONS.join("|")})$`);
const SECRET_KEY_WITH_SUFFIX = new RegExp(`\\.(?:${SECRET_KEY_SUFFIX_EXTENSIONS.join("|")})(?:[.~_-].*)$`, "i");
// Any name that ends in `.env` or has `.env.` in it: `.env`, `prod.env`, `.env.local`, `app.env.production`.
const ENV_FILE = /\.env($|[._~-])|^\.envrc($|\.)/;
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// `service-account*.json`, `*credentials*.json`, `client_secret*.json`, `*firebase-adminsdk*.json`, `*.tfvars.json`.
const SECRET_JSON = new RegExp(
  `^(${SECRET_JSON_RULES.map((r) =>
    r.kind === "prefix-sep"
      ? `${r.first}[-_]${r.second}.*`
      : r.kind === "contains"
        ? `.*${r.word}.*`
        : r.kind === "prefix"
          ? `${r.word}.*`
          : `.*${r.first}[-_]${r.second}.*`,
  ).join("|")})\\.json$|${SECRET_JSON_EXACT_SUFFIXES.map((s) => `${escapeRegExp(s)}$`).join("|")}`,
);
const WIREGUARD_CONF = /^wg\d*\.conf$/;
const BACKUP_SUFFIX_RE = new RegExp(
  `(?:\\.(?:${SECRET_BACKUP_EXTENSIONS.join("|")})|~| copy(?: \\d+)?| \\(\\d+\\)| \\d+)$`,
  "i",
);

/** Strips common copy/backup suffixes (` copy`, ` copy 2`, ` (1)`, `.bak`, `.old`, `.orig`, `~`, etc.) before secret matching. */
function stripBackupSuffixes(name) {
  let cur = name;
  for (let i = 0; i < 4; i++) {
    const next = cur.replace(BACKUP_SUFFIX_RE, "");
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function matchesNestedFile(segments, stripped) {
  for (const spec of SECRET_NESTED_FILES) {
    if (stripped !== spec.file) continue;
    if (segments.length <= spec.parents.length) continue;
    const offset = segments.length - 1 - spec.parents.length;
    if (spec.parents.every((part, idx) => part === "*" || segments[offset + idx] === part)) return true;
  }
  return false;
}

/**
 * True for files or directories that typically hold private keys, passwords, or environment
 * secrets even when sitting inside a user-shared project folder (including nested `.aws`,
 * `.aws/credentials`, `.git/config`, bare `*.git/config`, `terraform.tfstate`, etc.).
 * Template files like `.env.example` stay readable unless inside a secret directory.
 */
export function isSecretFile(target) {
  if (hasUnsafePathChars(target)) return true;
  const segments = foldedSegments(target);
  if (!segments.length) return false;
  const base = segments[segments.length - 1];
  const stripped = stripBackupSuffixes(base);

  // Block secret directories themselves as well as any file nested inside one.
  if (SECRET_DIRS.has(base)) return true;
  for (let i = 0; i < segments.length - 1; i++) {
    if (SECRET_DIRS.has(segments[i])) return true;
    if ((segments[i] === ".git" || segments[i].endsWith(".git")) && (stripped === "config" || stripped === "credentials")) return true;
    for (const nestedDir of SECRET_NESTED_DIRS) {
      if (i + nestedDir.length <= segments.length && nestedDir.every((part, idx) => segments[i + idx] === part)) return true;
    }
  }
  if ((stripped === "config" || stripped === "credentials") && insideGitStorage(target)) return true;
  // Common tool credential locations when nested inside a shared folder.
  if (matchesNestedFile(segments, stripped)) return true;

  if ((ENV_FILE.test(base) || ENV_FILE.test(stripped)) && !SAFE_ENV_TEMPLATES.has(base)) return true;
  if (SECRET_PREFIX_BASENAMES.some((prefix) => stripped.startsWith(prefix))) return true;
  if (SECRET_BASENAMES.has(base) || SECRET_BASENAMES.has(stripped)) return true;
  if (WIREGUARD_CONF.test(stripped)) return true;
  if ((PRIVATE_KEY_NAMES.test(base) || PRIVATE_KEY_NAMES.test(stripped)) && !base.endsWith(".pub") && !stripped.endsWith(".pub")) return true;
  if ((/^[^/]+_sk([.~_-].*)?$/.test(base) || /^[^/]+_sk([.~_-].*)?$/.test(stripped)) && !base.endsWith(".pub") && !stripped.endsWith(".pub")) return true;
  if (SECRET_KEY_WITH_SUFFIX.test(stripped)) return true;
  if (SECRET_EXT.test(base) || SECRET_EXT.test(stripped)) return true;
  if (SECRET_JSON.test(base) || SECRET_JSON.test(stripped)) return true;
  return false;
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

/** The most specific shared folder containing the target. */
export function bestGrant(grants, target, caseInsensitive = CASE_INSENSITIVE_FS) {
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

const AUTO_RUN_BASENAMES = new Set([
  ".envrc",
  ".gitattributes",
  ".gitmodules",
  ".mcp.json",
  "claude.md",
  "agents.md",
  "gemini.md",
  ".cursorrules",
  ".windsurfrules",
  ".clinerules",
  "jenkinsfile",
  "flake.nix",
  "project.pbxproj",
  "package.json",
  "makefile",
  "gnumakefile",
  "bsdmakefile",
  "justfile",
  ".justfile",
  "procfile",
  "rakefile",
  "gemfile",
  "pyproject.toml",
  "setup.py",
  "cargo.toml",
  "build.rs",
  "cmakelists.txt",
  "dockerfile",
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
  "mise.toml",
  ".mise.toml",
  "mise.local.toml",
  ".mise.local.toml",
  "taskfile.yml",
  "taskfile.yaml",
  "deno.json",
  "deno.jsonc",
  "bunfig.toml",
  ".pre-commit-config.yaml",
  ".yarnrc",
  ".yarnrc.yml",
  ".gitconfig",
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".zlogin",
  ".profile",
  ".gitlab-ci.yml",
  ".gdbinit",
  ".lldbinit",
  ".vimrc",
  ".exrc",
  ".rprofile",
  // More names tools read and act on by themselves.
  "agents.override.md",
  "opencode.json",
  "opencode.jsonc",
  ".aider.conf.yml",
  ".aider.conf.yaml",
  ".goosehints",
  ".rules",
  "tox.ini",
  "setup.cfg",
  "lefthook.yml",
  ".lefthook.yml",
  "lefthook-local.yml",
  ".overcommit.yml",
  "turbo.json",
  "nx.json",
  "pnpm-workspace.yaml",
  "brewfile",
  "vagrantfile",
  "tiltfile",
  "earthfile",
  "containerfile",
  "skaffold.yaml",
  "devbox.json",
  ".devcontainer.json",
  "shell.nix",
  "default.nix",
  ".bazelrc",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "pom.xml",
  "gradlew",
  "mvnw",
  "composer.json",
  "azure-pipelines.yml",
  "bitbucket-pipelines.yml",
  ".travis.yml",
  "netlify.toml",
  "vercel.json",
  "fly.toml",
  // The loose files of a Git repository's storage.
  "head",
  "config",
  "packed-refs",
  "fetch_head",
  "orig_head",
]);

/**
 * `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `GEMINI.md`, `QWEN.md` and any other dotted variant of
 * them. Markdown is a writable type, so instruction files are known only by the names tools load:
 * add a tool's file name here when it reads one from a project folder by itself.
 */
const AGENT_NOTES_RE = /^(claude|agents?|gemini|qwen|crush|warp|opencode|iflow|codebuddy|replit|copilot-instructions|skill|instructions)(\.[a-z0-9_-]+)*\.md$/;
/** `docker-compose.yml`, `compose.yaml`, and every override or environment variant of them. */
const COMPOSE_RE = /^(docker-)?compose(\.[a-z0-9_-]+)*\.ya?ml$/;
/** `Dockerfile.*` and `Containerfile.*` variants. */
const CONTAINERFILE_RE = /^(dockerfile|containerfile)\.[a-z0-9._-]+$/;
/** Names Git runs from a `hooks` folder. */
const GIT_HOOKS = new Set([
  "applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit", "prepare-commit-msg", "commit-msg", "post-commit",
  "pre-rebase", "post-checkout", "post-merge", "pre-push", "pre-receive", "update", "proc-receive", "post-receive", "post-update",
  "reference-transaction", "push-to-checkout", "pre-auto-gc", "post-rewrite", "sendemail-validate", "fsmonitor-watchman", "post-index-change",
]);
const TOOL_CONFIG_RE = /^(vite|webpack|next|nuxt|rollup|esbuild|vitest|jest|eslint|prettier|babel|postcss|tailwind)\.config\.[a-z0-9]+$/;
const SCRIPT_EXT =
  /\.(sh|bash|zsh|fish|command|tool|plist|bat|cmd|ps1|psm1|psd1|vbs|vbe|jse|wsh|scr|url|applescript|scpt|py|pth|rb|pl|js|mjs|cjs|ts|mts|cts|php|lua|jar|desktop|service|reg|hta|wsf|lnk|code-workspace|mk|exe|msi|dll|msc|chm|xll|xlsm|docm|terminal|mobileconfig|action)$/;
// Everything inside an Automator workflow, action, or application bundle is part of something that runs.
export const BUNDLE_DIR = /\.(workflow|app|action)$/;

/**
 * True when writing this file could cause code to execute automatically (shell/interpreted scripts,
 * editor/Obsidian/AI-agent configs, Git hooks/attributes, devcontainer, CI workflows, build manifests).
 * These names are writable only inside the guest.
 */
export function isAutoRunOrScript(target) {
  if (hasUnsafePathChars(target)) return true;
  const segments = foldedSegments(target);
  const base = segments[segments.length - 1] ?? "";
  if (base === "activate" && segments.at(-2) === "bin") return true;
  if (/(?:^|[-_.])(?:requirements|constraints)(?:[-_.].*)?\.txt$/.test(base) || AUTO_RUN_BASENAMES.has(base)) return true;
  if (AGENT_NOTES_RE.test(base) || COMPOSE_RE.test(base) || CONTAINERFILE_RE.test(base)) return true;
  if (segments.length > 1 && segments[segments.length - 2] === "hooks" && GIT_HOOKS.has(base.replace(/\.sample$/, ""))) return true;
  if (TOOL_CONFIG_RE.test(base)) return true;
  if (SCRIPT_EXT.test(base)) return true;
  if (segments.some((s) => AUTO_RUN_DIRS.has(s))) return true;
  for (let i = 0; i < segments.length - 1; i++) {
    const next = segments[i + 1];
    if (segments[i] === ".github" && (next === "workflows" || next === "actions" || next === "copilot-instructions.md")) return true;
    if (segments[i] === ".cargo" && (next === "config.toml" || next === "config")) return true;
    if (BUNDLE_DIR.test(segments[i])) return true;
  }
  return false;
}

// Shared by every host adapter and by the dependency-free, OS-confined file worker.
export const HOST_WRITE_TYPES = new Set("md txt csv tsv pdf docx xlsx pptx png jpg jpeg gif webp heic avif bmp tiff mp3 m4a wav mp4 mov".split(" "));
export const NOTE_FILE_TYPES = new Set("md txt canvas png jpg jpeg gif webp heic avif pdf docx xlsx pptx csv".split(" "));
export const OFFICE_BINARY_TYPES = new Set(["docx", "xlsx", "pptx", "pdf"]);
export const MAX_HOST_WRITE_BYTES = 2 * 1024 * 1024;
// Only formats with a matching offline copy validator can be published from chat.
export function artifactWriteLimit(ext) {
  if (["txt", "csv", "tsv"].includes(ext)) return MAX_HOST_WRITE_BYTES;
  if (OFFICE_BINARY_TYPES.has(ext) || ["jpg", "jpeg", "png"].includes(ext)) return 8 * 1024 * 1024;
  return 0;
}
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/;
const sandboxOnly = { outcome: "refuse", reason: "This kind of file can only be changed inside the code sandbox." };
const officeToolOnly = { outcome: "refuse", reason: "Use files_save_artifact with a PDF or Office file from this chat." };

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
    segs.some((s) => s === "." || s === ".." || s.startsWith(".") || s.includes(":") || WINDOWS_RESERVED_RE.test(s) || BUNDLE_DIR.test(s))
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
  content,
  sourcePath,
  externalUntrustedRead = false,
  existingTarget = false,
}) {
  if (grant?.mode !== "write") return { outcome: "refuse", reason: "This folder is shared for reading only." };
  const notes = Boolean(notesRoot && inside(notesRoot, target));
  const baseRoot = grant?.path && inside(grant.path, target) ? grant.path : notes ? notesRoot : null;
  const name = baseRoot ? path.relative(baseRoot, target) : target;
  const segments = foldedSegments(name);
  if (!segments.length || hasUnsafePathChars(target) || segments.some((s, i) => s.startsWith(".") || /[. ]$/.test(s) || WINDOWS_RESERVED_RE.test(s) || (s.includes(":") && !(i === 0 && /^[a-z]:$/.test(s))) || BUNDLE_DIR.test(s)) ||
      isAutoRunOrScript(name) || isAutoRunOrScript(target) || isSecretFile(target) || inGitFolder(target)) return sandboxOnly;
  let forceAsk = false;
  if (directory) {
    if (segments.at(-1).endsWith(".git")) return sandboxOnly;
    if (operation !== "mkdir" && !empty) return { outcome: "refuse", reason: "Only empty folders can be moved or deleted." };
  } else {
    const ext = path.extname(segments.at(-1)).slice(1);
    if ((existingMode & 0o111) || !(notes ? NOTE_FILE_TYPES : HOST_WRITE_TYPES).has(ext)) return sandboxOnly;
    if (operation === "write" && !allowOfficeBinary && OFFICE_BINARY_TYPES.has(ext)) return officeToolOnly;
    // Cross-extension rename into an Office binary type must go through the document tools (`F70`).
    if (operation === "rename" && sourcePath) {
      const srcExt = path.extname(foldedSegments(sourcePath).at(-1) ?? "").slice(1);
      if (OFFICE_BINARY_TYPES.has(ext) && ext !== srcExt) return officeToolOnly;
    }
    if (notes && content !== undefined && !safeNoteContent(ext, content, isSafeLocalNoteRef)) {
      return { outcome: "refuse", reason: "Notes can contain supported documents, images and plain text. Executable content is refused." };
    }
    // Non-Notes host Markdown/text writes containing remote embeds or active HTML escalate to review (`F340`).
    if (!notes && content !== undefined && (ext === "md" || ext === "txt" || ext === "csv")) {
      const text = Buffer.isBuffer(content) ? content.toString("utf8") : String(content);
      if (hasRemoteMarkdownImage(text) || hasActiveHtmlTag(text)) forceAsk = true;
    }
  }
  // After reading untrusted external content, escalate destructive host mutations (overwrite/truncate/rename/delete) to review (`F75`),
  // unless the resolved grant explicitly permits unattended updates (`allowUntrustedUpdates`, never covering delete/rename).
  if (
    externalUntrustedRead &&
    (operation === "delete" ||
      operation === "rename" ||
      (operation === "write" && existingTarget && !grant.allowUntrustedUpdates))
  ) {
    forceAsk = true;
  }
  return { outcome: grant.writePolicy === "never" && !forceAsk ? "allow" : "ask" };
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
