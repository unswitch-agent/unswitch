// Builds, signs, seals and verifies the two Swift helpers for macOS. A packaged app only ever runs the helper that was
// sealed into it. A source checkout compiles its own and pins the digest of what it compiled.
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
const run = promisify(execFile);

/**
 * Environment for every child of the desktop helpers (the helpers themselves, one-shot permission
 * checks, ps, codesign, swiftc, open): the same allowlist agent-desktop gets, so the vault master
 * key and API keys loaded from .env are never inherited. The helpers additionally need the app
 * bundle path to name the app macOS attributes its permissions to.
 */
export function observerChildEnv(): NodeJS.ProcessEnv {
  const appPathVar = envName("APP_PATH");
  const appPath = process.env[appPathVar];
  return scrubbedAgentDesktopEnv(appPath ? { [appPathVar]: appPath } : {});
}

interface MacHelper {
  /** Name of the executable, in the app bundle and in the folder of a source checkout. */
  binary: string;
  /** Digest file sealed into Contents/Resources. */
  digest: string;
  /** Each helper has its own, so macOS grants permissions to one and not to the other. */
  codesignId: string;
  /** Folder with the Swift sources, below plugins/fastforward. */
  sources: string;
  frameworks: readonly string[];
  timeoutMs: number;
  /** What it is called in an error. */
  name: string;
  unsupported: string;
}

type Built = { path: string | null; error?: string };

function macHelperBinary(helper: MacHelper) {
  const { binary, codesignId } = helper;
  const sourceDir = fileURLToPath(new URL(`../../plugins/fastforward/${helper.sources}`, import.meta.url));

  const sources = (): string[] => {
    try {
      return fs.readdirSync(sourceDir).filter((name) => name.endsWith(".swift")).sort();
    } catch {
      return [];
    }
  };

  const sourceHash = (): string => {
    const hash = createHash("sha256");
    for (const name of sources()) hash.update(name).update("\0").update(fs.readFileSync(path.join(sourceDir, name)));
    return hash.digest("hex").slice(0, 16);
  };

  const bundled = async (bundle: string): Promise<string | null> => {
    try {
      const bundleReal = fs.realpathSync(bundle);
      const resources = path.join(bundleReal, "Contents", "Resources");
      const binaryReal = fs.realpathSync(path.join(resources, "runtime", binary));
      const digestFile = path.join(resources, helper.digest);
      return await verifySealedMacAppBinary({ bundleReal, binaryReal, digestFile, codesignId, env: observerChildEnv() }) ? binaryReal : null;
    } catch {
      return null;
    }
  };

  const filesIn = (binDir: string) => ({
    built: path.join(binDir, binary),
    sourceDigest: path.join(binDir, `${binary}.sha256`),
    binaryDigest: path.join(binDir, `${binary}.bin.sha256`),
  });

  /** Returns a verified binary without compiling one. */
  const findExisting = async (binDir: string): Promise<string | null> => {
    if (process.platform !== "darwin") return null;
    // A packaged app fails closed when its sealed helper doesn't pass the signature or digest checks.
    const bundle = process.env[envName("APP_PATH")];
    if (bundle) return bundled(bundle);
    const { built, sourceDigest, binaryDigest } = filesIn(binDir);
    try {
      if (fs.readFileSync(sourceDigest, "utf8").trim() === sourceHash() && verifyDigestFile(built, binaryDigest)) return built;
    } catch {
      // Nothing was built here yet, or it can't be read. Both mean that it has to be built.
    }
    return null;
  };

  const build = async (binDir: string): Promise<Built> => {
    if (process.platform !== "darwin") return { path: null, error: helper.unsupported };
    const existing = await findExisting(binDir);
    if (existing) return { path: existing };
    if (process.env[envName("APP_PATH")]) return { path: null, error: `The bundled macOS ${helper.name} failed integrity verification.` };
    const swift = sources().map((name) => path.join(sourceDir, name));
    if (!swift.length) return { path: null, error: `Native macOS ${helper.name} source files were not found.` };

    const { built, sourceDigest, binaryDigest } = filesIn(binDir);
    const wantHash = sourceHash();
    try {
      privateDir(binDir);
      const cacheDir = path.join(binDir, "swift-cache");
      privateDir(cacheDir);
      const unfinished = `${built}.tmp.${process.pid}`;
      await run(
        SWIFTC_BIN,
        ["-O", "-module-cache-path", cacheDir, ...swift, "-o", unfinished, ...helper.frameworks.flatMap((name) => ["-framework", name])],
        { timeout: helper.timeoutMs, env: observerChildEnv() },
      );
      fs.chmodSync(unfinished, 0o700);
      await sign(unfinished, codesignId);
      const compiledDigest = fileSha256(unfinished);
      fs.renameSync(unfinished, built);
      fs.chmodSync(built, 0o700);
      fs.writeFileSync(sourceDigest, `${wantHash}\n`, { mode: 0o600 });
      fs.writeFileSync(binaryDigest, `${compiledDigest}\n`, { mode: 0o600 });
      return { path: built };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { path: null, error: `Could not compile macOS ${helper.name}: ${(detail.split("\n")[0] ?? detail).slice(0, 200)}` };
    }
  };

  const builds = new Map<string, Promise<Built>>();
  /** Finds the helper or compiles it. Two callers that need the same folder share one build. */
  const resolve = (binDir: string): Promise<Built> => {
    const directory = path.resolve(binDir);
    const current = builds.get(directory);
    if (current) return current;
    const next = build(directory).finally(() => builds.delete(directory));
    builds.set(directory, next);
    return next;
  };

  return { sources, findExisting, resolve };
}

const escapeSecurityArg = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

/** Keeps the keychain password out of the process list. */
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

/** With the signing identity of this computer, macOS still knows the helper after a rebuild. */
async function signLocally(binaryPath: string, codesignId: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (process.env.UNSWITCH_DISABLE_LOCAL_SIGNING === "1") return false;
  const signingDir = process.env.UNSWITCH_LOCAL_SIGNING_DIR?.trim() || path.join(DATA_DIR, "broker-private", "signing");
  const files = ["unswitch-local-signing.keychain-db", "keychain.pass", "cert.sha1"].map((name) => path.join(signingDir, name));
  if (!files.every((file) => fs.existsSync(file))) return false;
  let unlocked: string | undefined;
  try {
    if (!files.every((file) => fs.lstatSync(file).isFile())) return false;
    const [keychainFile, passFile, certFile] = files as [string, string, string];
    const keychain = fs.realpathSync(keychainFile);
    const pass = fs.readFileSync(passFile, "utf8").trim();
    const sha1 = fs.readFileSync(certFile, "utf8").trim().toUpperCase();
    if (!pass || !HEX_SHA1.test(sha1)) return false;
    await runSecurityStdin(`unlock-keychain -p "${escapeSecurityArg(pass)}" "${escapeSecurityArg(keychain)}"\n`, env);
    unlocked = keychain;
    await run(CODESIGN_BIN, ["--force", "--keychain", keychain, "--sign", sha1, "--identifier", codesignId, binaryPath], { timeout: 10_000, env });
    return true;
  } catch {
    // The caller signs ad hoc when this keychain can't be used.
    return false;
  } finally {
    if (unlocked) await run(SECURITY_BIN, ["lock-keychain", unlocked], { timeout: 5_000, env }).catch(() => undefined);
  }
}

async function sign(binaryPath: string, codesignId: string): Promise<void> {
  const env = observerChildEnv();
  if (await signLocally(binaryPath, codesignId, env)) return;
  try {
    await run(CODESIGN_BIN, ["--force", "--sign", "-", "--identifier", codesignId, binaryPath], { timeout: 10_000, env });
  } catch {
    // Not fatal: swiftc already emits a valid ad-hoc signature on Apple Silicon.
  }
}

/** Watches the screen for Fast-Forward and writes its inline suggestions. */
export const observerBinary = macHelperBinary({
  binary: "unswitch-observer",
  digest: "observer.sha256",
  codesignId: "com.unswitch.observer",
  sources: "native",
  frameworks: ["AppKit", "ApplicationServices", "ScreenCaptureKit", "Vision", "Carbon", "CoreImage", "ImageIO"],
  timeoutMs: 175_000,
  name: "observer",
  unsupported: "Native screen observer and inline ghost-text writer are available on macOS.",
});

/** Clicks and types for Computer Use. Only the broker starts it. */
export const inputHelperBinary = macHelperBinary({
  binary: "unswitch-input",
  digest: "input-helper.sha256",
  codesignId: "com.unswitch.input-helper",
  sources: "native/input-helper",
  frameworks: ["AppKit", "ApplicationServices", "Carbon"],
  timeoutMs: 120_000,
  name: "input helper",
  unsupported: "The native macOS fast input helper is available on macOS only.",
});
