// Pinned signal-cli and Eclipse Temurin JRE. Neither an installer script nor a
// system Java lookup is needed. The broker alone writes the runtime directory.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { parseTarEntries } from "../../packaging/guest/alpine-verify.mjs";
import { isolatedFetch } from "../egress/dispatch.ts";
import { VAULT_DIR_NAME } from "../store/vault-paths.ts";
import { brokerDirectory, safeRmTree } from "../store/private.ts";

const unzip = promisify(gunzip);
export const SIGNAL_CLI_VERSION = "0.14.11";
const jreVersion = "25.0.5.1";
const cliDir = "signal-cli-" + SIGNAL_CLI_VERSION;
const javaDir = "jdk-" + jreVersion + "+2-jre";
const releases = "https://github.com/";
const cli = {
  url: releases + "AsamK/signal-cli/releases/download/v" + SIGNAL_CLI_VERSION + "/" + cliDir + ".tar.gz",
  bytes: 130684494, sha256: "8653c5eb2b6ca7ba7561a198142b5534b7aa082460e4080afa2968948d969c77",
};
// Archive sizes and SHA-256 digests from the projects' corresponding GitHub
// releases. Each tree digest also binds every installed file to its location.
const platforms = {
  "darwin-arm64": {
    platform: "aarch64_mac", bytes: 56303568, sha256: "70adbb3ce5cf924c8b60dd84272fdd5fba6d021014aa0c1f5cf66a198bd270c5",
    tree: "e38b1af60a7ccc899cf64cd5145a42eed87f53de9dfc8db5b034996976173c0e",
  },
  "darwin-x64": {
    platform: "x64_mac", bytes: 42215950, sha256: "fac7e81bba96b45cfc3381dbc8bbca6ffd129e3e30aed70493245b61dde7d639",
    tree: "03270eb27eed4797ef126a84918386b031caa7eebabb9275c4eba3b0d14e8858",
  },
  "linux-x64": {
    platform: "x64_linux", bytes: 61751939, sha256: "2edef9e4f81ec5ee426d023336d4cfbd7b4644e99884e7a73a6a867b70b17acf",
    tree: "c15bfaa5b76405c72fe1a2d0b572abd665adeb221e7f060c69c91edf0b2f26b6",
  },
};
// Windows runs the broker under Linux in WSL. libsignal only ships Linux x86_64 JNI.
const host = process.platform + "-" + process.arch;
const platform = Object.hasOwn(platforms, host) ? platforms[host as keyof typeof platforms] : undefined;
const java = javaDir + (process.platform === "darwin" ? "/Contents/Home" : "") + "/bin/java";
const invalid = () => new Error("Signal software verification failed.");
const active = new Set<string>();

export function signalSupported(): boolean {
  return !!platform;
}

function runtimeRoot(dataDir: string, create: boolean) {
  const parent = path.join(fs.realpathSync(dataDir), VAULT_DIR_NAME);
  const dir = path.join(parent, "signal");
  if (dir.includes(path.delimiter)) throw invalid(); // JVM classpath separator
  for (const part of [parent, dir]) {
    if (create) brokerDirectory(part);
    else if (!fs.lstatSync(part).isDirectory()) throw invalid();
  }
  return path.join(dir, "runtime-" + host + "-" + SIGNAL_CLI_VERSION + "-" + jreVersion);
}

// Fast presence hint for Settings only. Every launch must call ensureSignalCli.
export function signalInstalled(dataDir: string): boolean {
  if (!platform) return false;
  try {
    const root = runtimeRoot(dataDir, false);
    const file = path.join(root, java);
    return fs.realpathSync(file) === file && fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

type Pin = { bytes: number; sha256: string };
type Fixture = { send: typeof fetch; cli?: Pin; jre?: Pin; tree?: string };
const validPart = (part: string) => /^[\w.+-]+$/.test(part) && part !== "." && part !== "..";

function authorize(url: URL, original: string) {
  if (url.href === original) return;
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash ||
      !["release-assets.githubusercontent.com", "objects.githubusercontent.com"].includes(url.hostname) ||
      !url.pathname.startsWith("/github-production-release-asset/")) throw invalid();
}

async function download(dataDir: string, asset: Pin & { url: string }, signal: AbortSignal,
  progress: (bytes: number) => void, fixture?: Fixture) {
  const send = fixture?.send ?? isolatedFetch(dataDir, {
    responseLimit: asset.bytes, timeoutMs: 600_000, idleTimeoutMs: 60_000,
    authorize: url => authorize(url, asset.url),
  });
  let target = new URL(asset.url);
  for (let hop = 0; hop <= 3; hop++) {
    signal.throwIfAborted();
    authorize(target, asset.url);
    const response = await send(target, { method: "GET", redirect: "manual", signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location) throw invalid();
      target = new URL(location, target);
      continue;
    }
    const length = response.headers.get("content-length");
    if (response.status !== 200 || response.redirected || !response.body || (length && Number(length) !== asset.bytes)) {
      await response.body?.cancel();
      throw invalid();
    }
    const buffer = Buffer.allocUnsafe(asset.bytes);
    const hash = createHash("sha256");
    let offset = 0;
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      if (offset + chunk.byteLength > asset.bytes) throw invalid();
      buffer.set(chunk, offset);
      hash.update(chunk);
      offset += chunk.byteLength;
      progress(chunk.byteLength);
    }
    if (offset !== asset.bytes || hash.digest("hex") !== asset.sha256) throw invalid();
    return buffer;
  }
  throw invalid();
}

async function extract(stage: string, archive: Buffer, folder: string, signal: AbortSignal) {
  const tar = await unzip(archive, { maxOutputLength: 220 * 1024 * 1024 });
  for (const entry of parseTarEntries(tar)) {
    signal.throwIfAborted();
    if (entry.type === "5") continue; // Create directories only for verified regular files.
    const parts = entry.name.split("/");
    if (parts[0] !== folder || parts.length < 2 || parts.length > 16 || !parts.every(validPart)) throw invalid();
    // Linux Temurin includes symlink aliases for bundled licenses. Preserve the
    // originals, and never materialize links, devices or other special files.
    if (entry.type === "2" && folder === javaDir && parts[1] === "legal") continue;
    if (entry.type !== "0" && entry.type !== "\0") throw invalid();
    const file = path.join(stage, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, entry.content, { flag: "wx", mode: entry.name === java ? 0o700 : 0o600 });
  }
}

// SHA-256 of sorted "<relative path>\0<file SHA-256>\n" rows. This is pinned
// in the app, independent of any mutable on-disk marker or manifest.
async function verified(root: string, expected: string, signal: AbortSignal) {
  const rows: string[] = [];
  let entries = 0;
  let bytes = 0;
  async function visit(file: string, relative: string, depth: number) {
    signal.throwIfAborted();
    const st = fs.lstatSync(file);
    if (++entries > 512 || depth > 16 || (process.getuid && st.uid !== process.getuid())) throw invalid();
    if (st.isDirectory()) {
      const names = fs.readdirSync(file);
      if ((st.mode & 0o7777) !== 0o700 || !names.length) throw invalid();
      for (const name of names) {
        if (!validPart(name)) throw invalid();
        await visit(path.join(file, name), relative ? relative + "/" + name : name, depth + 1);
      }
      return;
    }
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o7777) !== (relative === java ? 0o700 : 0o600) ||
        (bytes += st.size) > 400 * 1024 * 1024) throw invalid();
    const handle = await open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const actual = await handle.stat();
      if (st.dev !== actual.dev || st.ino !== actual.ino || st.size !== actual.size) throw invalid();
      const hash = createHash("sha256");
      for await (const chunk of handle.createReadStream({ autoClose: false, signal })) hash.update(chunk);
      rows.push(relative + "\0" + hash.digest("hex") + "\n");
    } finally {
      await handle.close();
    }
  }
  try {
    await visit(root, "", 0);
    return createHash("sha256").update(rows.sort().join("")).digest("hex") === expected;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

export async function ensureSignalCli(dataDir: string, signal: AbortSignal, onProgress: (percent: number) => void,
  fixture?: Fixture): Promise<{ binary: string; args: string[]; root: string }> {
  if (!platform || (fixture && process.env.NODE_ENV !== "test")) throw invalid();
  signal.throwIfAborted();
  const root = runtimeRoot(dataDir, true);
  if (active.has(root)) throw new Error("Signal installation in progress.");
  const first = { ...cli, ...fixture?.cli };
  const second = {
    ...platform, ...fixture?.jre,
    url: releases + "adoptium/temurin25-binaries/releases/download/jdk-" + jreVersion + "%2B2/OpenJDK25U-jre_" +
      platform.platform + "_hotspot_" + jreVersion + "_2.tar.gz",
  };
  const tree = fixture?.tree ?? platform.tree;
  active.add(root);
  try {
    if (!await verified(root, tree, signal)) {
      const stage = fs.mkdtempSync(path.join(path.dirname(root), ".install-"));
      try {
        let downloaded = 0;
        let last = -1;
        const progress = (received: number) => {
          downloaded += received;
          const percent = Math.floor(90 * downloaded / (first.bytes + second.bytes));
          if (percent !== last) onProgress(last = percent);
        };
        progress(0);
        await extract(stage, await download(dataDir, first, signal, progress, fixture), cliDir, signal);
        await extract(stage, await download(dataDir, second, signal, progress, fixture), javaDir, signal);
        onProgress(95);
        if (!await verified(stage, tree, signal)) throw invalid();
        signal.throwIfAborted();
        safeRmTree(root);
        fs.renameSync(stage, root);
      } finally {
        safeRmTree(stage);
      }
    }
    signal.throwIfAborted();
    onProgress(100);
    return {
      binary: path.join(root, java), root,
      args: ["--enable-native-access=ALL-UNNAMED", "-cp", path.join(root, cliDir, "lib", "*"), "org.asamk.signal.Main"],
    };
  } finally {
    active.delete(root);
  }
}
