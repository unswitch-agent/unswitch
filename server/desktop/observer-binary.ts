import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { envName } from "../../shared/brand.ts";
import { fileSha256, verifyDigestFile, verifySealedMacAppBinary } from "../security/sealed-binary.ts";
import { DATA_DIR } from "../store/data-dir.ts";
import { privateDir } from "../store/private.ts";
import { scrubbedAgentDesktopEnv } from "./agent-desktop-parse.ts";

const CODESIGN_BIN = "/usr/bin/codesign";
const SECURITY_BIN = "/usr/bin/security";
const SWIFTC_BIN = "/usr/bin/swiftc";
const HEX_SHA1 = /^[A-Fa-f0-9]{40}$/;

/**
 * Environment for every child this module starts (the observer helper, its one-shot permission
 * checks, ps, codesign, swiftc, open): the same allowlist agent-desktop gets, so the vault master
 * key and API keys loaded from .env are never inherited. The helper additionally needs the app
 * bundle path to name the app macOS attributes its permissions to.
 */
export function observerChildEnv(): NodeJS.ProcessEnv {
  const appPathVar = envName("APP_PATH");
  const appPath = process.env[appPathVar];
  return scrubbedAgentDesktopEnv(appPath ? { [appPathVar]: appPath } : {});
}

const NATIVE_DIR = fileURLToPath(new URL("../../plugins/fastforward/native", import.meta.url));

export function swiftSourceFiles(): string[] {
  try {
    return fs
      .readdirSync(NATIVE_DIR)
      .filter((name) => name.endsWith(".swift"))
      .sort();
  } catch {
    return [];
  }
}

function sourceHash(): string {
  const h = createHash("sha256");
  for (const name of swiftSourceFiles()) {
    const file = path.join(NATIVE_DIR, name);
    if (fs.existsSync(file)) {
      h.update(name);
      h.update("\0");
      h.update(fs.readFileSync(file));
    }
  }
  return h.digest("hex").slice(0, 16);
}

export function verifyObserverBinary(binary: string, digestFile: string): boolean {
  return verifyDigestFile(binary, digestFile);
}

async function bundledObserver() {
  const bundle = process.env[envName("APP_PATH")];
  if (!bundle || process.platform !== "darwin") return null;
  try {
    const bundleReal = fs.realpathSync(bundle);
    const binary = path.join(bundleReal, "Contents", "Resources", "runtime", "unswitch-observer");
    const binaryReal = fs.realpathSync(binary);
    const digestFile = path.join(bundleReal, "Contents", "Resources", "observer.sha256");
    const verified = await verifySealedMacAppBinary({
      bundleReal,
      binaryReal,
      digestFile,
      codesignId: "com.unswitch.observer",
      env: observerChildEnv(),
    });
    return verified ? binaryReal : null;
  } catch { return null; }
}

/** Returns an already-compiled, integrity-verified observer binary without triggering compilation. */
export async function findExistingObserverBinary(binDir: string): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  if (process.env[envName("APP_PATH")]) {
    // In packaged macOS app bundles, fail closed if the sealed observer binary fails verification.
    return await bundledObserver();
  }
  const binPath = path.join(binDir, "unswitch-observer");
  const hashFile = path.join(binDir, "unswitch-observer.sha256");
  const binHashFile = path.join(binDir, "unswitch-observer.bin.sha256");
  try {
    if (
      fs.existsSync(hashFile) &&
      fs.readFileSync(hashFile, "utf8").trim() === sourceHash() &&
      verifyObserverBinary(binPath, binHashFile)
    ) {
      return binPath;
    }
  } catch {
    // Ignore read issues.
  }
  return null;
}

/** Locates the bundled observer binary or compiles & integrity-pins it in the supplied host-owned directory. */
const runObserverCommand = promisify(execFile);

function escapeSecurityArg(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function runSecurityStdin(commands: string, env: NodeJS.ProcessEnv): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = execFile(SECURITY_BIN, ["-i"], { timeout: 10_000, env }, (err) => {
      if (err) reject(err);
      else resolve();
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.write(commands);
    child.stdin?.end();
  });
}

async function signMacObserverBinary(binaryPath: string): Promise<void> {
  const env = observerChildEnv();
  const signingDir =
    process.env.UNSWITCH_LOCAL_SIGNING_DIR?.trim() || path.join(DATA_DIR, "broker-private", "signing");
  const keychainPath = path.join(signingDir, "unswitch-local-signing.keychain-db");
  const passPath = path.join(signingDir, "keychain.pass");
  const shaPath = path.join(signingDir, "cert.sha1");
  let signedWithLocalCert = false;
  if (
    process.env.UNSWITCH_DISABLE_LOCAL_SIGNING !== "1" &&
    fs.existsSync(keychainPath) &&
    fs.existsSync(passPath) &&
    fs.existsSync(shaPath)
  ) {
    let unlocked = false;
    let canonicalKeychain = keychainPath;
    try {
      const kcSt = fs.lstatSync(keychainPath);
      const passSt = fs.lstatSync(passPath);
      const shaSt = fs.lstatSync(shaPath);
      if (kcSt.isFile() && passSt.isFile() && shaSt.isFile()) {
        canonicalKeychain = fs.realpathSync(keychainPath);
        const pass = fs.readFileSync(passPath, "utf8").trim();
        const sha1 = fs.readFileSync(shaPath, "utf8").trim().toUpperCase();
        if (pass && HEX_SHA1.test(sha1)) {
          await runSecurityStdin(
            `unlock-keychain -p "${escapeSecurityArg(pass)}" "${escapeSecurityArg(canonicalKeychain)}"\n`,
            env,
          );
          unlocked = true;
          await runObserverCommand(
            CODESIGN_BIN,
            ["--force", "--keychain", canonicalKeychain, "--sign", sha1, "--identifier", "com.unswitch.observer", binaryPath],
            { timeout: 10_000, env },
          );
          signedWithLocalCert = true;
        }
      }
    } catch {
      // Fall back to ad-hoc signing below if the local signing keychain is unavailable.
    } finally {
      if (unlocked) {
        await runObserverCommand(SECURITY_BIN, ["lock-keychain", canonicalKeychain], { timeout: 5_000, env }).catch(
          () => undefined,
        );
      }
    }
  }
  if (!signedWithLocalCert) {
    try {
      await runObserverCommand(CODESIGN_BIN, ["--force", "--sign", "-", "--identifier", "com.unswitch.observer", binaryPath], {
        timeout: 10_000,
        env,
      });
    } catch {
      // Non-fatal; swiftc already emits a valid linker ad-hoc signature on Apple Silicon.
    }
  }
}

type ObserverBinary = { path: string | null; error?: string };
const builds = new Map<string, Promise<ObserverBinary>>();
export function resolveObserverBinary(binDir: string) {
  const directory = path.resolve(binDir);
  const current = builds.get(directory);
  if (current) return current;
  const build = buildObserverBinary(directory).finally(() => builds.delete(directory));
  builds.set(directory, build);
  return build;
}
async function buildObserverBinary(binDir: string): Promise<{ path: string | null; error?: string }> {
  if (process.platform !== "darwin") {
    return { path: null, error: "Native screen observer and inline ghost-text writer are available on macOS." };
  }
  const existing = await findExistingObserverBinary(binDir);
  if (existing) return { path: existing };
  if (process.env[envName("APP_PATH")]) {
    return { path: null, error: "The bundled macOS observer failed integrity verification." };
  }
  const binPath = path.join(binDir, "unswitch-observer");
  const hashFile = path.join(binDir, "unswitch-observer.sha256");
  const binHashFile = path.join(binDir, "unswitch-observer.bin.sha256");
  const wantHash = sourceHash();

  const swiftFiles = swiftSourceFiles();
  const swiftPaths = swiftFiles.map((f) => path.join(NATIVE_DIR, f));
  if (!swiftPaths.length || !swiftPaths.every((p) => fs.existsSync(p))) {
    return { path: null, error: "Native macOS observer source files were not found." };
  }

  try {
    privateDir(binDir);
    const cacheDir = path.join(binDir, "swift-cache");
    privateDir(cacheDir);
    const tmpBin = `${binPath}.tmp.${process.pid}`;
    await runObserverCommand(
      SWIFTC_BIN,
      [
        "-O",
        "-module-cache-path",
        cacheDir,
        ...swiftPaths,
        "-o",
        tmpBin,
        "-framework",
        "AppKit",
        "-framework",
        "ApplicationServices",
        "-framework",
        "ScreenCaptureKit",
        "-framework",
        "Vision",
        "-framework",
        "Carbon",
        "-framework",
        "CoreImage",
        "-framework",
        "ImageIO",
      ],
      { timeout: 120_000, env: observerChildEnv() },
    );
    fs.chmodSync(tmpBin, 0o700);
    // Prefer the persistent per-user local signing identity when present so macOS TCC tracks
    // `unswitch-observer` across rebuilds; fall back to an ad-hoc signature with a stable identifier.
    await signMacObserverBinary(tmpBin);
    const compiledDigest = fileSha256(tmpBin);
    fs.renameSync(tmpBin, binPath);
    fs.chmodSync(binPath, 0o700);
    fs.writeFileSync(hashFile, `${wantHash}\n`, { mode: 0o600 });
    fs.writeFileSync(binHashFile, `${compiledDigest}\n`, { mode: 0o600 });
    return { path: binPath };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { path: null, error: `Could not compile macOS observer helper: ${(detail.split("\n")[0] ?? detail).slice(0, 200)}` };
  }
}
