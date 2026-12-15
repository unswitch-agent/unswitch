// Build, sign, seal, and verify the standalone broker-only macOS fast input helper (`unswitch-input`).
// Separate signing identifier (`com.unswitch.input-helper`), separate sealed digest (`input-helper.sha256`),
// and separate source tree (`plugins/fastforward/native/input-helper/`) from `unswitch-observer`.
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
import { observerChildEnv } from "./observer-binary.ts";

const CODESIGN_BIN = "/usr/bin/codesign";
const SECURITY_BIN = "/usr/bin/security";
const SWIFTC_BIN = "/usr/bin/swiftc";
const HEX_SHA1 = /^[A-Fa-f0-9]{40}$/;

export const INPUT_HELPER_CODESIGN_ID = "com.unswitch.input-helper";
export const INPUT_HELPER_DIGEST_NAME = "input-helper.sha256";
export const INPUT_HELPER_BINARY_NAME = "unswitch-input";

const INPUT_NATIVE_DIR = fileURLToPath(new URL("../../plugins/fastforward/native/input-helper", import.meta.url));
const runExecFile = promisify(execFile);

export function inputHelperSwiftSources(): string[] {
  try {
    return fs
      .readdirSync(INPUT_NATIVE_DIR)
      .filter((name) => name.endsWith(".swift"))
      .sort();
  } catch {
    return [];
  }
}

function sourceHash(): string {
  const h = createHash("sha256");
  for (const name of inputHelperSwiftSources()) {
    const file = path.join(INPUT_NATIVE_DIR, name);
    if (fs.existsSync(file)) {
      h.update(name);
      h.update("\0");
      h.update(fs.readFileSync(file));
    }
  }
  return h.digest("hex").slice(0, 16);
}

export function verifyInputHelperBinary(binary: string, digestFile: string): boolean {
  return verifyDigestFile(binary, digestFile);
}

async function bundledInputHelper(): Promise<string | null> {
  const bundle = process.env[envName("APP_PATH")];
  if (!bundle || process.platform !== "darwin") return null;
  try {
    const bundleReal = fs.realpathSync(bundle);
    const binary = path.join(bundleReal, "Contents", "Resources", "runtime", INPUT_HELPER_BINARY_NAME);
    const binaryReal = fs.realpathSync(binary);
    const digestFile = path.join(bundleReal, "Contents", "Resources", INPUT_HELPER_DIGEST_NAME);
    const verified = await verifySealedMacAppBinary({
      bundleReal,
      binaryReal,
      digestFile,
      codesignId: INPUT_HELPER_CODESIGN_ID,
      env: observerChildEnv(),
    });
    return verified ? binaryReal : null;
  } catch {
    return null;
  }
}

export async function findExistingInputHelperBinary(binDir: string): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  if (process.env[envName("APP_PATH")]) {
    // Packaged macOS bundles fail closed if the sealed input helper fails signature or digest checks.
    return await bundledInputHelper();
  }
  const binPath = path.join(binDir, INPUT_HELPER_BINARY_NAME);
  const hashFile = path.join(binDir, `${INPUT_HELPER_BINARY_NAME}.sha256`);
  const binHashFile = path.join(binDir, `${INPUT_HELPER_BINARY_NAME}.bin.sha256`);
  try {
    if (
      fs.existsSync(hashFile) &&
      fs.readFileSync(hashFile, "utf8").trim() === sourceHash() &&
      verifyInputHelperBinary(binPath, binHashFile)
    ) {
      return binPath;
    }
  } catch {
    // Ignore read issues and fall through to rebuild.
  }
  return null;
}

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

async function signInputHelperBinary(binaryPath: string): Promise<void> {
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
          await runExecFile(
            CODESIGN_BIN,
            ["--force", "--keychain", canonicalKeychain, "--sign", sha1, "--identifier", INPUT_HELPER_CODESIGN_ID, binaryPath],
            { timeout: 10_000, env },
          );
          signedWithLocalCert = true;
        }
      }
    } catch {
      // Fall back to ad-hoc signing below if the local signing keychain is unavailable.
    } finally {
      if (unlocked) {
        await runExecFile(SECURITY_BIN, ["lock-keychain", canonicalKeychain], { timeout: 5_000, env }).catch(
          () => undefined,
        );
      }
    }
  }
  if (!signedWithLocalCert) {
    try {
      await runExecFile(CODESIGN_BIN, ["--force", "--sign", "-", "--identifier", INPUT_HELPER_CODESIGN_ID, binaryPath], {
        timeout: 10_000,
        env,
      });
    } catch {
      // Non-fatal; swiftc emits a valid ad-hoc signature on Apple Silicon.
    }
  }
}

type InputHelperBuildResult = { path: string | null; error?: string };
const builds = new Map<string, Promise<InputHelperBuildResult>>();

export function resolveInputHelperBinary(binDir: string): Promise<InputHelperBuildResult> {
  const directory = path.resolve(binDir);
  const current = builds.get(directory);
  if (current) return current;
  const build = buildInputHelperBinary(directory).finally(() => builds.delete(directory));
  builds.set(directory, build);
  return build;
}

async function buildInputHelperBinary(binDir: string): Promise<InputHelperBuildResult> {
  if (process.platform !== "darwin") {
    return { path: null, error: "The native macOS fast input helper is available on macOS only." };
  }
  const existing = await findExistingInputHelperBinary(binDir);
  if (existing) return { path: existing };
  if (process.env[envName("APP_PATH")]) {
    return { path: null, error: "The bundled macOS input helper failed integrity verification." };
  }
  const binPath = path.join(binDir, INPUT_HELPER_BINARY_NAME);
  const hashFile = path.join(binDir, `${INPUT_HELPER_BINARY_NAME}.sha256`);
  const binHashFile = path.join(binDir, `${INPUT_HELPER_BINARY_NAME}.bin.sha256`);
  const wantHash = sourceHash();

  const swiftFiles = inputHelperSwiftSources();
  const swiftPaths = swiftFiles.map((f) => path.join(INPUT_NATIVE_DIR, f));
  if (!swiftPaths.length || !swiftPaths.every((p) => fs.existsSync(p))) {
    return { path: null, error: "Native macOS input helper source files were not found." };
  }

  try {
    privateDir(binDir);
    const cacheDir = path.join(binDir, "swift-cache");
    privateDir(cacheDir);
    const tmpBin = `${binPath}.tmp.${process.pid}`;
    await runExecFile(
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
        "Carbon",
      ],
      { timeout: 120_000, env: observerChildEnv() },
    );
    fs.chmodSync(tmpBin, 0o700);
    await signInputHelperBinary(tmpBin);
    const compiledDigest = fileSha256(tmpBin);
    fs.renameSync(tmpBin, binPath);
    fs.chmodSync(binPath, 0o700);
    fs.writeFileSync(hashFile, `${wantHash}\n`, { mode: 0o600 });
    fs.writeFileSync(binHashFile, `${compiledDigest}\n`, { mode: 0o600 });
    return { path: binPath };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { path: null, error: `Could not compile macOS input helper: ${(detail.split("\n")[0] ?? detail).slice(0, 200)}` };
  }
}
