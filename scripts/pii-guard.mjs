#!/usr/bin/env node
// Zero-dependency deterministic PII, secret-fallback, forbidden-file, and commit-history guard.
// Used by `scripts/open-source-invariants.ts` (`npm run check`), `.githooks/pre-commit`,
// `.githooks/pre-push`, and the CI `secrets` workflow job (no `npm ci` required).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".git",
  "licenses",
  ".data",
  ".data-dev",
  ".vite",
  ".cache",
  "coverage",
  "target",
]);

const TEXT_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".mjs", ".js", ".jsx", ".cjs", ".json", ".md", ".txt",
  ".sh", ".ps1", ".cmd", ".swift", ".cs", ".py", ".yml", ".yaml", ".toml",
  ".css", ".html", ".xml", ".plist", ".entitlements", ".patch", ".cpp", ".h", ".rs", ".qnt",
]);

const TEXT_BASENAMES = new Set([
  "Dockerfile",
  "CMakeLists.txt",
  "LICENSE",
  "CODEOWNERS",
  ".gitignore",
  ".gitattributes",
  ".env.example",
  ".gitleaks.toml",
  ".oxlintrc.json",
  "pre-commit",
  "pre-push",
  "wsl-controller",
  "unswitch-wsl-start",
]);

const SELF_SKIP_PII_FILES = new Set([
  "scripts/pii-guard.mjs",
  "scripts/pii-guard.d.mts",
  "scripts/open-source-invariants.ts",
  "package-lock.json",
]);

const SELF_SKIP_SECRET_FILES = new Set([
  "scripts/pii-guard.mjs",
  "scripts/pii-guard.d.mts",
  "scripts/open-source-invariants.ts",
  "server/security/secret-patterns.ts",
  ".gitleaks.toml",
  "package-lock.json",
]);

const EMAIL_RE = /(?<![:/\w-])([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g;
const NON_EMAIL_TLDS = new Set([
  "ts", "tsx", "mts", "mjs", "js", "jsx", "json", "md", "txt", "sh", "ps1",
  "swift", "cs", "py", "yml", "yaml", "css", "html", "svg", "png", "jpg",
  "jpeg", "webp", "ico", "icns", "pdf", "zip", "gz", "tgz", "xz", "dmg",
  "exe", "app", "dll", "so", "dylib", "lock", "map", "woff", "woff2", "ttf",
  "gguf", "onnx", "wav", "mp3", "mp4", "pub", "pem", "crt", "key",
]);

const RFC2606_DOMAIN_RE =
  /^(?:(?:[a-z0-9-]+\.)*(?:example|test|invalid|localhost)|(?:[a-z0-9-]+\.)*example\.(?:com|org|net)|users\.noreply\.github\.com)$/i;

const SYNTHETIC_LOCAL_RE =
  /^(?:you|voce|alice|bob|carol|dave|sarah|jane|alex|john\.doe|billing-secret|family|work|home|user|me|a|b|u|board|noreply|pr42|test|example|admin|info|support|security)$/i;
const SYNTHETIC_COMMON_DOMAIN_RE =
  /^(?:icloud\.com|proton\.me|yahoo\.com|gmail\.com|outlook\.com|company\.com|corp\.com|acme\.com|nonprofit\.org|b\.com|github\.com|users\.noreply\.github\.com)$/i;

const COMPOSIO_ID_RE = /\bca_([A-Za-z0-9_-]{8,})\b/g;
const COMPOSIO_ALIAS_RE =
  /\b(?:gmail|outlook|slack|notion|google[a-z]*|onedrive|mercury_mcp)_([a-z]{4,7})-([a-z]{4,7})\b/g;
const SYNTHETIC_ALIAS_WORDS = new Set([
  "work", "home", "test", "fake", "demo", "mock", "sample", "legacy", "primary",
  "secondary", "attacker", "handle", "rebound", "alias", "acct", "user", "alt",
  "def", "fixture", "local", "dev",
]);
const LIVE_GMAIL_MSG_ID_RE = /["']1[89a-f][0-9a-f]{14}["']/g;

// Local developer home directory paths (`/Users/<name>/`, `/home/<name>/`, `C:\Users\<name>\`).
const HOME_PATH_RE =
  /(?<![A-Za-z0-9_])(?:\/(?:Users|home)\/|C:(?:\\|\\\\)Users(?:\\|\\\\))([A-Za-z][A-Za-z0-9._-]{0,63})(?=[/\\"'`\s]|$)/g;
// Compiled path strings may abut arbitrary bytes, including a printable length prefix.
const WASM_HOME_PATH_RE = /(?:\/(?:Users|home)\/|[a-z]:[\\/]+Users[\\/]+)([^/\\\0\r\n]+)(?=[/\\\0]|$)/gi;
const SYNTHETIC_HOME_USERS = new Set([
  "alice", "bob", "carol", "dave", "alex", "jane", "john", "user", "me", "u",
  "dev", "test", "example", "private", "runner", "unswitch", "you", "yourname",
  "username", "nobody", "guest", "shared", "public", "default", "admin", "root",
  "ubuntu", "ci", "builder", "home",
]);

// Tailscale MagicDNS hostnames (`<node>.<tailnet>.ts.net`).
const TAILSCALE_HOST_RE = /\b([a-z0-9][a-z0-9-]{0,62})\.([a-z0-9][a-z0-9-]{0,62})\.ts\.net\b/gi;
const SYNTHETIC_TAILNET_RE =
  /^(?:tail(?:1234|0000|9999|test|example)|example|test|demo|mock|fake|sample|tailnet|local|your-tailnet|t+)$/i;

// Fallback structural secret patterns (mirrors server/security/secret-patterns.ts for offline hooks).
const FALLBACK_SECRET_RE =
  /\b(?:sk-(?:proj-|ant-)[A-Za-z0-9_-]{16,256}|sk_(?:live|test)_[A-Za-z0-9]{16,256}|rk_(?:live|test)_[A-Za-z0-9]{12,256}|gh[pousr]_[A-Za-z0-9]{20,256}|github_pat_[A-Za-z0-9_]{20,256}|glpat-[A-Za-z0-9_-]{20,256}|xox[baprs]-[A-Za-z0-9-]{16,256}|AIza[0-9A-Za-z_-]{30,256}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g;

// Obvious synthetic placeholder fragments allowed ONLY inside `tests/` and qualification fixtures.
const SYNTHETIC_SECRET_PLACEHOLDER_RE = /(?:1234567890|9876543210|SECRETVALUE|EXAMPLE|example|fixture|synthetic|dummy|abcdef1234|abcdefghij)/;

function isTestOrQualificationFixture(relPath) {
  return relPath.startsWith("tests/") || relPath === "scripts/disclosure-qualification.ts";
}

const ALWAYS_FORBIDDEN_EXTS = new Set([
  ".pem", ".key", ".p12", ".pfx", ".cer", ".crt", ".keychain", ".keychain-db",
  ".mobileprovision", ".har", ".pcap", ".pcapng", ".log", ".db", ".db-shm",
  ".db-wal", ".sqlite", ".sqlite3", ".jpg", ".jpeg", ".gif", ".bmp", ".tiff",
  ".heic", ".pdf", ".mov", ".mp4", ".wav", ".mp3", ".m4a",
]);

const BRAND_ASSET_EXTS = new Set([".png", ".webp", ".ico", ".icns", ".svg"]);
const ALLOWED_BRAND_ASSET_PREFIXES = ["public/", "packaging/"];

const FORBIDDEN_BASENAMES = new Set([
  "vault.enc",
  "vault.key",
  "session-secret",
  "device-id",
  "credentials.json",
  "composio-connect.json",
  "state.json",
  "state.enc",
  "inventory.enc",
  "tree.enc",
  "tailscale-tls.json",
]);

const FORBIDDEN_SEGMENTS = new Set(["broker-private", ".data", ".data-dev", "memory-index"]);

function normalizeRelPath(relPath) {
  return String(relPath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function isUrlPrefixOnLine(text, matchStart) {
  const lineStart = text.lastIndexOf("\n", Math.max(0, matchStart - 1)) + 1;
  const before = text.slice(Math.max(lineStart, matchStart - 120), matchStart);
  return /(?:https?:\/\/|:\/\/)[^\s"'`<>]*$/i.test(before);
}

function isScannableTextFile(relPath) {
  const rel = normalizeRelPath(relPath);
  if (!rel || SELF_SKIP_PII_FILES.has(rel)) return false;
  const segments = rel.split("/");
  for (const seg of segments.slice(0, -1)) {
    if (SKIP_DIRS.has(seg)) return false;
  }
  const base = path.posix.basename(rel);
  if (TEXT_BASENAMES.has(base) || base.endsWith(".Dockerfile")) return true;
  const ext = path.posix.extname(base).toLowerCase();
  return TEXT_EXTS.has(ext);
}

/**
 * Checks whether a tracked/staged file path is a forbidden secret, dump, database, or unallowlisted
 * screenshot/media file (e.g., personal `.png`/`.jpg`/`.pdf`/`.env`/`.keychain-db`).
 */
export function checkForbiddenFilePath(relPath) {
  const rel = normalizeRelPath(relPath);
  if (!rel) return null;
  const segments = rel.split("/");
  const base = segments.at(-1) ?? "";
  const lowerBase = base.toLowerCase();

  for (const seg of segments.slice(0, -1)) {
    if (FORBIDDEN_SEGMENTS.has(seg.toLowerCase())) {
      return {
        rule: "no-forbidden-files",
        file: rel,
        message: `Forbidden sensitive directory "${seg}/" must never be committed.`,
      };
    }
  }

  if (lowerBase === ".env" || (lowerBase.startsWith(".env.") && lowerBase !== ".env.example")) {
    return {
      rule: "no-forbidden-files",
      file: rel,
      message: `Environment file "${base}" must never be committed (only .env.example is allowed).`,
    };
  }

  if (FORBIDDEN_BASENAMES.has(lowerBase)) {
    return {
      rule: "no-forbidden-files",
      file: rel,
      message: `Runtime secret/state file "${base}" must never be committed.`,
    };
  }

  const ext = path.posix.extname(lowerBase);
  if (ALWAYS_FORBIDDEN_EXTS.has(ext)) {
    return {
      rule: "no-forbidden-files",
      file: rel,
      message: `Forbidden binary/media/credential/dump extension "${ext}" must never be committed.`,
    };
  }

  if (BRAND_ASSET_EXTS.has(ext)) {
    const allowed = ALLOWED_BRAND_ASSET_PREFIXES.some((prefix) => rel.startsWith(prefix));
    if (!allowed) {
      return {
        rule: "no-forbidden-files",
        file: rel,
        message: `Image asset "${rel}" is outside public/ or packaging/; do not commit screenshots or ad-hoc images.`,
      };
    }
  }

  return null;
}

/**
 * Scans text content for non-RFC-2606 emails, live Composio IDs/aliases, live Gmail message IDs,
 * real developer home paths, and non-synthetic Tailscale MagicDNS hostnames.
 */
export function scanTextForPii(text, relPath, opts = {}) {
  const rel = normalizeRelPath(relPath);
  const violations = [];
  if (SELF_SKIP_PII_FILES.has(rel)) return violations;
  const baseLine = opts.lineOffset ?? 0;

  // 1. Non-RFC-2606 email addresses.
  for (const m of text.matchAll(EMAIL_RE)) {
    const idx = m.index ?? 0;
    const local = m[1];
    const domain = m[2];
    const tld = domain.slice(domain.lastIndexOf(".") + 1).toLowerCase();
    if (NON_EMAIL_TLDS.has(tld)) continue;
    if (isUrlPrefixOnLine(text, idx)) continue;
    if (RFC2606_DOMAIN_RE.test(domain)) continue;
    if (SYNTHETIC_LOCAL_RE.test(local) && SYNTHETIC_COMMON_DOMAIN_RE.test(domain)) continue;
    if (/^\d/.test(domain)) continue;
    violations.push({
      rule: "no-pii-in-repo",
      file: rel,
      line: baseLine + lineOf(text, idx),
      message: `Non-RFC-2606 email is forbidden; use @example.test / @example.com synthetic fixtures.`,
    });
  }

  // 2. Live Composio connected-account IDs (`ca__...` or mixed-case+digit random tokens).
  for (const m of text.matchAll(COMPOSIO_ID_RE)) {
    const idx = m.index ?? 0;
    const suffix = m[1];
    const isDoubleUnderscore = suffix.startsWith("_");
    const isMixedCaseRandom = /[A-Z]/.test(suffix) && /[a-z]/.test(suffix) && /[0-9]/.test(suffix);
    if (isDoubleUnderscore || isMixedCaseRandom) {
      violations.push({
        rule: "no-pii-in-repo",
        file: rel,
        line: baseLine + lineOf(text, idx),
        message: `Suspicious live Composio connected-account ID; use lowercase synthetic IDs like ca_gmail_primary.`,
      });
    }
  }

  // 3. Live Composio account aliases (`<app>_xxxx-yyyy`).
  for (const m of text.matchAll(COMPOSIO_ALIAS_RE)) {
    const idx = m.index ?? 0;
    const partA = m[1];
    const partB = m[2];
    if (!SYNTHETIC_ALIAS_WORDS.has(partA) && !SYNTHETIC_ALIAS_WORDS.has(partB)) {
      violations.push({
        rule: "no-pii-in-repo",
        file: rel,
        line: baseLine + lineOf(text, idx),
        message: `Suspicious live Composio account alias; use clearly synthetic handles.`,
      });
    }
  }

  // 4. Live 16-hex Gmail message IDs in tests/, docs/, or commit messages/diffs.
  const scanGmailIds =
    opts.alwaysScanGmailIds === true ||
    ((rel.startsWith("tests/") || rel.startsWith("docs/")) && !rel.startsWith("skills/json-canvas/"));
  if (scanGmailIds) {
    for (const m of text.matchAll(LIVE_GMAIL_MSG_ID_RE)) {
      const idx = m.index ?? 0;
      violations.push({
        rule: "no-pii-in-repo",
        file: rel,
        line: baseLine + lineOf(text, idx),
        message: `Suspicious 16-hex Gmail message ID; use synthetic IDs like "msg_fixture_0001".`,
      });
    }
  }

  // 5. Local developer home paths (`/Users/<real-user>/`, `/home/<real-user>/`, `C:\Users\<real-user>\`).
  const wasm = rel.toLowerCase().endsWith(".wasm");
  for (const m of text.matchAll(wasm ? WASM_HOME_PATH_RE : HOME_PATH_RE)) {
    const idx = m.index ?? 0;
    const username = m[1];
    if (!wasm && isUrlPrefixOnLine(text, idx)) continue;
    if (SYNTHETIC_HOME_USERS.has(username.toLowerCase())) continue;
    violations.push({
      rule: "no-pii-in-repo",
      file: rel,
      line: baseLine + lineOf(text, idx),
      message: `Local machine home path exposes a non-synthetic username; use synthetic placeholders like /Users/alice or /home/user.`,
    });
  }

  // 6. Non-synthetic Tailscale MagicDNS hostnames (`<node>.<tailnet>.ts.net`).
  for (const m of text.matchAll(TAILSCALE_HOST_RE)) {
    const idx = m.index ?? 0;
    const tailnet = m[2];
    if (SYNTHETIC_TAILNET_RE.test(tailnet)) continue;
    violations.push({
      rule: "no-pii-in-repo",
      file: rel,
      line: baseLine + lineOf(text, idx),
      message: `Non-synthetic Tailscale hostname; use synthetic tailnets like *.tail1234.ts.net or *.example.ts.net.`,
    });
  }

  return violations;
}

/**
 * Structural fallback secret detector for local git hooks (when `gitleaks` is absent) and commit
 * messages. Matches recognizable provider API keys and multi-line PEM private key material.
 */
export function scanTextForSecrets(text, relPath, opts = {}) {
  const rel = normalizeRelPath(relPath);
  const violations = [];
  if (SELF_SKIP_SECRET_FILES.has(rel)) return violations;
  const baseLine = opts.lineOffset ?? 0;
  const allowSyntheticTestToken = isTestOrQualificationFixture(rel);

  for (const m of text.matchAll(FALLBACK_SECRET_RE)) {
    const token = m[0];
    if (allowSyntheticTestToken && SYNTHETIC_SECRET_PLACEHOLDER_RE.test(token)) continue;
    const idx = m.index ?? 0;
    violations.push({
      rule: "no-secrets-in-repo",
      file: rel,
      line: baseLine + lineOf(text, idx),
      message: `Potential provider secret token detected; never commit real credentials.`,
    });
  }

  // Detect actual PEM private key blocks with base64 body (not synthetic single-line test header stubs).
  const pemBlockRe = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=]{24,}/g;
  for (const m of text.matchAll(pemBlockRe)) {
    const idx = m.index ?? 0;
    violations.push({
      rule: "no-secrets-in-repo",
      file: rel,
      line: baseLine + lineOf(text, idx),
      message: "PEM private key block detected; never commit private keys.",
    });
  }

  return violations;
}

/**
 * Parses unified `git diff -U0` / `git log -p -U0` output and scans every added (`+`) line
 * across all commits in the patch for PII and (optionally) secrets.
 */
export function scanGitPatch(patchText, opts = {}) {
  const violations = [];
  const checkSecrets = opts.checkSecrets === true;
  let currentFile = "";
  let currentLine = 0;

  for (const rawLine of String(patchText ?? "").split("\n")) {
    if (rawLine.startsWith("+++ b/")) {
      currentFile = normalizeRelPath(rawLine.slice(6));
      continue;
    }
    if (rawLine.startsWith("+++ /dev/null")) {
      currentFile = "";
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const m = /\+(\d+)/.exec(rawLine);
      currentLine = m ? Number(m[1]) : 1;
      continue;
    }
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      const added = rawLine.slice(1);
      if (currentFile && isScannableTextFile(currentFile)) {
        violations.push(...scanTextForPii(added, currentFile, { lineOffset: currentLine - 1 }));
        if (checkSecrets) {
          violations.push(...scanTextForSecrets(added, currentFile, { lineOffset: currentLine - 1 }));
        }
      }
      currentLine++;
    } else if (!rawLine.startsWith("-") && !rawLine.startsWith("\\")) {
      if (currentLine > 0) currentLine++;
    }
  }

  return violations;
}

/** Scans commit subjects & bodies formatted with `\x1f` / `\x1e` delimiters for PII & secrets. */
export function scanCommitMessages(formattedLog) {
  const violations = [];
  for (const record of String(formattedLog ?? "").split("\x1e")) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf("\x1f");
    const sha = sep === -1 ? "commit" : trimmed.slice(0, sep).trim().slice(0, 12);
    const body = sep === -1 ? trimmed : trimmed.slice(sep + 1);
    const label = `commit:${sha}`;
    violations.push(...scanTextForPii(body, label, { alwaysScanGmailIds: true }));
    violations.push(...scanTextForSecrets(body, label));
  }
  return violations;
}

function collectRepoFiles(rootDir) {
  // Prefer `git ls-files` when scanning a real git checkout so ALL tracked directories (including
  // `.github/`, root installers, configs, etc.) are covered while ignored local artifacts are skipped.
  if (fs.existsSync(path.join(rootDir, ".git"))) {
    try {
      const out = execFileSync("git", ["ls-files", "-z"], {
        cwd: rootDir,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const files = out.split("\0").filter(Boolean).map(normalizeRelPath);
      if (files.length > 0) return files.sort();
    } catch {
      // Fall back to filesystem walk when git is unavailable or rootDir is a mock fixture.
    }
  }

  const out = [];
  const walk = (absDir, relPrefix) => {
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const abs = path.join(absDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(abs, rel);
      } else if (ent.isFile()) {
        out.push(normalizeRelPath(rel));
      }
    }
  };
  walk(rootDir, "");
  return out.sort();
}

/**
 * Deterministic zero-PII & forbidden-file guard (`no-pii-in-repo`, `no-forbidden-files`) across all
 * tracked files in `rootDir`.
 */
export function checkNoPiiInRepo(rootDir) {
  const violations = [];
  const files = collectRepoFiles(rootDir);

  for (const rel of files) {
    const pathErr = checkForbiddenFilePath(rel);
    if (pathErr) {
      violations.push(pathErr);
      continue;
    }
    if (!isScannableTextFile(rel) && !rel.toLowerCase().endsWith(".wasm")) continue;
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, "utf8");
    violations.push(...scanTextForPii(text, rel));
  }

  return violations;
}

function gitOut(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// Binary diffs omit the embedded strings. Read each new blob from the index
// or commit history, even if a later version has already removed the leak.
function scanWasmChanges(cwd, rangeSpec) {
  const command = rangeSpec ? ["log", "--format=", "--full-history", "--diff-merges=first-parent", rangeSpec] : ["diff", "--cached"];
  const fields = gitOut([
    ...command, "--raw", "-z", "--no-abbrev", "--no-renames", "--diff-filter=AMT",
    "--", ":(icase,glob)**/*.wasm",
  ], cwd).split("\0");
  const violations = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    // --raw -z emits pairs of ":oldMode newMode oldOid newOid status" and path.
    const oid = fields[i].split(" ")[3];
    const rel = fields[i + 1];
    const content = gitOut(["cat-file", "blob", oid], cwd);
    violations.push(...scanTextForPii(content, rel));
  }
  return violations;
}

function shouldCheckNoreplyEmail(cwd, cliFlag) {
  if (cliFlag || process.env.UNSWITCH_REQUIRE_NOREPLY_EMAIL === "1") return true;
  try {
    return gitOut(["config", "--bool", "--get", "unswitch.requireNoreplyEmail"], cwd).trim() === "true";
  } catch {
    return false;
  }
}

function isGitHubCommitNoreplyEmail(email) {
  const lower = String(email ?? "").trim().toLowerCase();
  return lower.endsWith("@users.noreply.github.com") || lower === "noreply@github.com";
}

function checkLocalAuthorEmail(cwd) {
  try {
    const email = gitOut(["config", "user.email"], cwd).trim();
    if (!email) return [];
    if (!email.toLowerCase().endsWith("@users.noreply.github.com")) {
      return [{
        rule: "require-noreply-email",
        file: ".git/config",
        message: `Git user.email is not a GitHub noreply address (*@users.noreply.github.com). Run: git config user.email "<user>@users.noreply.github.com"`,
      }];
    }
  } catch {
    // No git email configured yet; git itself will refuse to commit.
  }
  return [];
}

function printViolations(violations) {
  for (const v of violations) {
    const loc = v.line ? `${v.file}:${v.line}` : v.file;
    console.error(`[${v.rule}] ${loc}: ${v.message}`);
  }
}

function runCli(argv) {
  const cwd = process.cwd();
  const modeRepo = argv.includes("--repo");
  const modeStaged = argv.includes("--staged");
  const checkAuthorFlag = argv.includes("--check-author");
  const rangeIdx = argv.indexOf("--range");
  const rangeSpec = rangeIdx !== -1 ? (argv[rangeIdx + 1] ?? "") : "";

  const violations = [];

  if (modeStaged) {
    if (shouldCheckNoreplyEmail(cwd, checkAuthorFlag)) {
      violations.push(...checkLocalAuthorEmail(cwd));
    }
    const stagedFiles = gitOut(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"], cwd)
      .split("\0")
      .filter(Boolean);
    for (const rel of stagedFiles) {
      const err = checkForbiddenFilePath(rel);
      if (err) violations.push(err);
    }
    const diff = gitOut(["diff", "--cached", "--unified=0", "--no-color", "--diff-filter=ACMR"], cwd);
    violations.push(...scanGitPatch(diff, { checkSecrets: true }));
    violations.push(...scanWasmChanges(cwd));
  } else if (rangeSpec) {
    if (shouldCheckNoreplyEmail(cwd, checkAuthorFlag)) {
      const authorEmails = gitOut(["log", "--format=%H %ae%n%H %ce", rangeSpec], cwd)
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const entry of authorEmails) {
        const [sha, email] = entry.split(/\s+/, 2);
        if (email && !isGitHubCommitNoreplyEmail(email)) {
          violations.push({
            rule: "require-noreply-email",
            file: `commit:${sha.slice(0, 12)}`,
            message: `Commit author/committer email is not a GitHub noreply address.`,
          });
        }
      }
    }
    const touchedFiles = new Set(
      gitOut(["log", "--name-only", "--diff-filter=ACMR", "--format=", rangeSpec], cwd)
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    for (const rel of touchedFiles) {
      const err = checkForbiddenFilePath(rel);
      if (err) violations.push(err);
    }
    const msgLog = gitOut(["log", "--format=%H%x1f%s%n%b%x1e", rangeSpec], cwd);
    violations.push(...scanCommitMessages(msgLog));
    const patch = gitOut(["log", "-p", "--unified=0", "--no-color", "--diff-filter=ACMR", rangeSpec], cwd);
    violations.push(...scanGitPatch(patch, { checkSecrets: true }));
    violations.push(...scanWasmChanges(cwd, rangeSpec));
  } else if (modeRepo || argv.length === 0) {
    violations.push(...checkNoPiiInRepo(cwd));
  } else {
    console.error("Usage: node scripts/pii-guard.mjs [--repo | --staged | --range <revspec>] [--check-author]");
    process.exit(2);
  }

  if (violations.length > 0) {
    printViolations(violations);
    console.error(`\npii-guard failed with ${violations.length} violation(s).`);
    process.exit(1);
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  runCli(process.argv.slice(2));
}
