import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { envName } from "../../shared/brand.ts";
import { sameSecret } from "./same-secret.ts";
import { PINNED_APPLE_TEAM_ID } from "./release-signing.ts";

const CODESIGN_BIN = "/usr/bin/codesign";
// Whole-bundle `codesign --verify --strict` hashes every file inside `Contents/Resources/app/node_modules`,
// which regularly exceeds 5 seconds on cold APFS caches and 3-vCPU CI runners.
const CODESIGN_VERIFY_TIMEOUT_MS = 30_000;
const execFileAsync = promisify(execFile);

/** True only for a regular, non-symlink file owned by the current user (or root) and not group/world-writable. */
export function trustedBinaryFile(file: string): boolean {
  const st = fs.lstatSync(file);
  const uid = process.getuid?.();
  return st.isFile() && (process.platform === "win32" || !(st.mode & 0o022)) && (uid === undefined || st.uid === uid || st.uid === 0);
}

/**
 * Resolves the first trustworthy executable from `candidates`.
 * Checks realpath resolution, optional basename allowlist, regular-file status, execute bit,
 * non-group/world-writable mode, and (when `requireTrustedOwner` is true, the default)
 * root-or-self file ownership and non-world-writable parent directory.
 */
export function resolveTrustedExecutable(
  candidates: readonly string[],
  opts: { requireTrustedOwner?: boolean; allowedBasenames?: ReadonlySet<string> } = {},
): string | null {
  const requireOwner = opts.requireTrustedOwner !== false;
  const uid = process.getuid?.();
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const real = fs.realpathSync(candidate);
      if (opts.allowedBasenames && !opts.allowedBasenames.has(path.basename(real).toLowerCase())) continue;
      const st = fs.lstatSync(real);
      if (!st.isFile()) continue;
      if (process.platform !== "win32") {
        fs.accessSync(real, fs.constants.X_OK);
        if ((st.mode & 0o022) !== 0) continue;
        if (requireOwner) {
          if (uid !== undefined && st.uid !== 0 && st.uid !== uid) continue;
          const parentSt = fs.lstatSync(path.dirname(real));
          if ((parentSt.mode & 0o002) !== 0 && (parentSt.mode & 0o1000) === 0) continue;
        }
      }
      return real;
    } catch {
      // Candidate absent or inaccessible; try the next one.
    }
  }
  return null;
}

/** Chrome's standard Mac installation is writable by the admin group (gid 80).
 * Keep that exception local to this exact signed application and fixed path. */
export function resolveMacChrome(): string | null {
  if (process.platform !== "darwin") return null;
  const app = "/Applications/Google Chrome.app";
  const binary = app + "/Contents/MacOS/Google Chrome";
  try {
    const uid = process.getuid?.();
    for (let file = binary; ; file = path.dirname(file)) {
      const st = fs.lstatSync(file);
      if ((st.uid !== 0 && st.uid !== uid) || (st.mode & 0o002) || ((st.mode & 0o020) && st.gid !== 80)) return null;
      if (file === binary ? !st.isFile() || st.nlink !== 1 || (st.mode & 0o6000) : !st.isDirectory()) return null;
      if (file === "/") break;
    }
    fs.accessSync(binary, fs.constants.X_OK);
    // Verify nested signatures and sealed symlinks without rejecting unrelated Finder metadata.
    execFileSync(CODESIGN_BIN, ["--verify", "--deep", "--strict=symlinks", "-R",
      '=identifier "com.google.Chrome" and anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"', app],
    { timeout: CODESIGN_VERIFY_TIMEOUT_MS, env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdio: "ignore" });
    return binary;
  } catch {
    return null;
  }
}

/** Computes the lowercase hex SHA-256 digest of a file on disk. */
export function fileSha256(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex").toLowerCase();
}

/** Verifies that `binary` and `digestFile` are both trusted regular files and that their SHA-256 digests match. */
export function verifyDigestFile(binary: string, digestFile: string): boolean {
  try {
    if (!trustedBinaryFile(binary) || !trustedBinaryFile(digestFile)) return false;
    const expected = fs.readFileSync(digestFile, "utf8").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    return /^[a-f0-9]{64}$/.test(expected) && sameSecret(fileSha256(binary), expected);
  } catch {
    return false;
  }
}

/** CLI installs have no enclosing .app. Only an unsigned distribution may
 * use an independently signed helper beside its installer-supplied digest. */
export function verifyStandaloneMacBinary(binary: string, digestFile: string, codesignId: string): boolean {
  if (process.platform !== "darwin" || PINNED_APPLE_TEAM_ID !== null || !/^[A-Za-z0-9.-]+$/.test(codesignId)) return false;
  try {
    if (fs.realpathSync(binary) !== binary || fs.realpathSync(digestFile) !== digestFile ||
        !verifyDigestFile(binary, digestFile)) return false;
    execFileSync(CODESIGN_BIN, ["--verify", "--strict", "-R", `=identifier "${codesignId}"`, binary],
      { timeout: 5000, env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export interface SealedMacAppBinaryOptions {
  bundleReal: string;
  binaryReal: string;
  digestFile: string;
  codesignId: string;
  expectedTeamId?: string | null;
  env?: NodeJS.ProcessEnv;
}

/**
 * Verifies a helper binary sealed inside a signed macOS `.app` bundle:
 * 1. Confirms the binary is a trusted file contained inside the bundle.
 * 2. Verifies the enclosing `.app` bundle signature BEFORE reading the digest file or TeamIdentifier.
 *    For Developer ID release builds (`PINNED_APPLE_TEAM_ID`), enforces the build-pinned Apple Team ID
 *    on both the `.app` bundle and the helper binary (rejecting ad-hoc or foreign-team re-signing, F189).
 * 3. Verifies the sealed post-signing SHA-256 digest file.
 * 4. Verifies the helper binary's code signature and identifier (plus Apple Developer Team ID when present).
 */
export async function verifySealedMacAppBinary(opts: SealedMacAppBinaryOptions): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const cleanEnv = opts.env ?? { PATH: "/usr/bin:/bin", LANG: "C" };
  const pinnedTeamId = opts.expectedTeamId !== undefined ? opts.expectedTeamId : PINNED_APPLE_TEAM_ID;
  if (pinnedTeamId !== null && !/^[A-Z0-9]{10}$/.test(pinnedTeamId)) return false;
  try {
    if (!opts.binaryReal.startsWith(opts.bundleReal + path.sep)) return false;
    if (!trustedBinaryFile(opts.binaryReal)) return false;
    const appVerifyArgs = pinnedTeamId
      ? ["--verify", "--strict", "-R", `=anchor apple generic and certificate leaf[subject.OU] = "${pinnedTeamId}"`, opts.bundleReal]
      : ["--verify", "--strict", opts.bundleReal];
    await execFileAsync(CODESIGN_BIN, appVerifyArgs, { timeout: CODESIGN_VERIFY_TIMEOUT_MS, env: cleanEnv });
    const digestReal = fs.realpathSync(opts.digestFile);
    if (!digestReal.startsWith(opts.bundleReal + path.sep)) return false;
    if (!verifyDigestFile(opts.binaryReal, digestReal)) return false;
    const { stderr: appInfo } = await execFileAsync(CODESIGN_BIN, ["-dv", "--verbose=2", opts.bundleReal], {
      timeout: CODESIGN_VERIFY_TIMEOUT_MS,
      env: cleanEnv,
    });
    const teamMatch = appInfo.match(/^TeamIdentifier=([A-Z0-9]{10})$/m);
    if (pinnedTeamId && teamMatch?.[1] !== pinnedTeamId) return false;
    const effectiveTeam = pinnedTeamId ?? teamMatch?.[1] ?? null;
    const req = effectiveTeam
      ? `=identifier "${opts.codesignId}" and anchor apple generic and certificate leaf[subject.OU] = "${effectiveTeam}"`
      : `=identifier "${opts.codesignId}"`;
    await execFileAsync(CODESIGN_BIN, ["--verify", "--strict", "-R", req, opts.binaryReal], {
      timeout: CODESIGN_VERIFY_TIMEOUT_MS,
      env: cleanEnv,
    });
    return true;
  } catch {
    return false;
  }
}

export interface SealedMacAppBinarySyncOptions {
  bundleReal: string;
  binaryReal: string;
  digestFile: string;
  codesignId?: string;
  expectedTeamId?: string | null;
  env?: NodeJS.ProcessEnv;
}

/**
 * Verifies the enclosing macOS `.app` bundle code signature (and pinned Apple Team ID when sealed)
 * synchronously via `/usr/bin/codesign`. Returns the verified Apple Team ID (if present) or null on success,
 * or `false` if signature verification fails.
 */
export function verifyMacAppSignatureSync(
  bundleReal: string,
  expectedTeamId: string | null | undefined = PINNED_APPLE_TEAM_ID,
  env?: NodeJS.ProcessEnv,
): { ok: true; effectiveTeam: string | null } | { ok: false } {
  if (process.platform !== "darwin") return { ok: false };
  const cleanEnv = env ?? { PATH: "/usr/bin:/bin", LANG: "C" };
  const pinnedTeamId = expectedTeamId !== undefined ? expectedTeamId : PINNED_APPLE_TEAM_ID;
  if (pinnedTeamId !== null && !/^[A-Z0-9]{10}$/.test(pinnedTeamId)) return { ok: false };
  try {
    const appVerifyArgs = pinnedTeamId
      ? ["--verify", "--strict", "-R", `=anchor apple generic and certificate leaf[subject.OU] = "${pinnedTeamId}"`, bundleReal]
      : ["--verify", "--strict", bundleReal];
    execFileSync(CODESIGN_BIN, appVerifyArgs, { timeout: CODESIGN_VERIFY_TIMEOUT_MS, env: cleanEnv, stdio: "ignore" });
    const info = spawnSync(CODESIGN_BIN, ["-dv", "--verbose=2", bundleReal], {
      timeout: CODESIGN_VERIFY_TIMEOUT_MS,
      env: cleanEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (info.error || info.status !== 0) return { ok: false };
    const teamId = (info.stderr ?? "").match(/^TeamIdentifier=([A-Z0-9]{10})$/m)?.[1] ?? null;
    if (pinnedTeamId && teamId !== pinnedTeamId) return { ok: false };
    return { ok: true, effectiveTeam: pinnedTeamId ?? teamId };
  } catch {
    return { ok: false };
  }
}

/**
 * Synchronous counterpart to `verifySealedMacAppBinary` for broker spawn paths (`resolveQemuBinary`, `launchGuest`)
 * that must verify the enclosing macOS `.app` bundle signature, Apple Team ID, digest seal, and helper binary signature.
 */
export function verifySealedMacAppBundleSync(opts: SealedMacAppBinarySyncOptions): boolean {
  if (process.platform !== "darwin") return false;
  const cleanEnv = opts.env ?? { PATH: "/usr/bin:/bin", LANG: "C" };
  try {
    if (!opts.binaryReal.startsWith(opts.bundleReal + path.sep)) return false;
    if (!trustedBinaryFile(opts.binaryReal)) return false;
    const appSig = verifyMacAppSignatureSync(opts.bundleReal, opts.expectedTeamId, cleanEnv);
    if (!appSig.ok) return false;
    const digestReal = fs.realpathSync(opts.digestFile);
    if (!digestReal.startsWith(opts.bundleReal + path.sep)) return false;
    if (!verifyDigestFile(opts.binaryReal, digestReal)) return false;
    const clauses: string[] = [];
    if (opts.codesignId) clauses.push(`=identifier "${opts.codesignId}"`);
    if (appSig.effectiveTeam) clauses.push(`anchor apple generic and certificate leaf[subject.OU] = "${appSig.effectiveTeam}"`);
    const binArgs = clauses.length
      ? ["--verify", "--strict", "-R", clauses.join(" and "), opts.binaryReal]
      : ["--verify", "--strict", opts.binaryReal];
    execFileSync(CODESIGN_BIN, binArgs, { timeout: CODESIGN_VERIFY_TIMEOUT_MS, env: cleanEnv, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function packagedBinaryPaths(binaryPath: string, digestName: string) {
  try {
    const binaryReal = fs.realpathSync(binaryPath);
    if (!trustedBinaryFile(binaryReal)) return null;
    const appPath = process.env[envName("APP_PATH")] || (process.platform === "darwin"
      && binaryPath.match(/^(.+\.app)\/Contents\/Resources\//)?.[1]);
    if (!appPath) return { binaryReal, bundleReal: null, digestFile: null };
    const bundleReal = fs.realpathSync(appPath);
    if (!binaryReal.startsWith(bundleReal + path.sep)) return null;
    const digestFile = path.join(bundleReal, "Contents", "Resources", digestName);
    return { binaryReal, bundleReal, digestFile };
  } catch {
    return null;
  }
}

export function verifyPackagedBinarySync(binaryPath: string, digestName: string):
  { ok: true; binaryReal: string; bundleReal: string | null } | { ok: false } {
  const paths = packagedBinaryPaths(binaryPath, digestName);
  if (!paths || (paths.digestFile && !verifyDigestFile(paths.binaryReal, paths.digestFile))) return { ok: false };
  return { ok: true, binaryReal: paths.binaryReal, bundleReal: paths.bundleReal };
}

export async function verifyPackagedBinary(binaryPath: string, digestName: string, codesignId: string): Promise<string | null> {
  const paths = packagedBinaryPaths(binaryPath, digestName);
  if (!paths) return null;
  const { binaryReal, bundleReal, digestFile } = paths;
  if (!bundleReal || !digestFile) return binaryReal;
  const verified = process.platform === "darwin"
    ? await verifySealedMacAppBinary({ bundleReal, binaryReal, digestFile, codesignId })
    : verifyDigestFile(binaryReal, digestFile);
  return verified ? binaryReal : null;
}
