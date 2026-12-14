// A dedicated sign-in window uses an existing signed or system-installed
// browser when possible. The fallback lives in broker-private, never on PATH.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import JSZip from "jszip";
import { UberCliError } from "../connectors/uber-operations.ts";
import { isolatedFetch } from "../egress/dispatch.ts";
import { resolveTrustedExecutable, verifyMacAppSignatureSync } from "../security/sealed-binary.ts";
import { brokerDirectory, safeRmTree } from "../store/private.ts";
import { vaultDir } from "../store/vault-paths.ts";

const version = "159.0.8154.59";
// Pin both the exact Google archive and its installed tree. The tree covers
// every relative filename, file kind (including executable bit), and content.
const releases = {
  "darwin-arm64": { platform: "mac-arm64", bytes: 201375010, sha256: "f5ee4cd641f1c3b0b15ec3f5126881fc08a9bf61a35c84b869379c842b6da0b4", tree: "da983515dc7a6552f25f69f18d9dec6a107d4d34f5f3d8c53da650b66dd4e6d8" },
  "darwin-x64": { platform: "mac-x64", bytes: 212996302, sha256: "e1d5e822c1d4041ca189a316996476d88f1925169d6f8398e1d2234f55eece05", tree: "95cb8b7d62f6d32214c1a94efe144c7b0c2e250e321f1f933c50dff65bf3e108" },
  "linux-arm64": { platform: "linux-arm64", bytes: 207208211, sha256: "fe56e982b4c76a71884a0ebc624ad8c0e47a8b64675bca90e588036adfac3fe9", tree: "6d6f602beafa74535ae7c73e25ba2a69f968d6ea53a78b51318ae053b2103a08" },
  "linux-x64": { platform: "linux64", bytes: 208943154, sha256: "90a50ae501264dcba9ebacf3986475a8ca4fc42c455d06e431da85bea4cca423", tree: "dbd697fc27051d78e5fe9fd5130e0647c78f2192090bdc7818c0ba840334a9fe" },
} as const;
type Host = keyof typeof releases;
type Fixture = { host: Host; send?: typeof fetch; pin?: { bytes: number; sha256: string; tree: string } };
const unavailable = () => new UberCliError("unavailable");

function installedBrowser() {
  if (process.platform === "darwin") {
    for (const [name, team] of [["Google Chrome", "EQHXZ8M8AV"], ["Microsoft Edge", "UBF8T346G9"]] as const) {
      const app = "/Applications/" + name + ".app";
      const exe = path.join(app, "Contents/MacOS", name);
      if (resolveTrustedExecutable([exe]) === exe && verifyMacAppSignatureSync(app, team).ok) return exe;
    }
  }
  if (process.platform === "linux") {
    // Distribution Chromium and official Chrome/Edge packages. Do not trust
    // aliases or wrappers selected by the environment of the launcher.
    for (const exe of ["/opt/google/chrome/chrome", "/opt/microsoft/msedge/msedge", "/usr/lib/chromium/chromium",
      "/usr/lib64/chromium/chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
      if (resolveTrustedExecutable([exe]) === exe && fs.lstatSync(exe).uid === 0) return exe;
    }
  }
}

async function download(dataDir: string, pin: { platform: string; bytes: number; sha256: string },
  signal: AbortSignal, progress: (n: number) => void, fixture?: Fixture) {
  const url = "https://storage.googleapis.com/chrome-for-testing-public/" + version + "/" + pin.platform + "/chrome-" + pin.platform + ".zip";
  const send = fixture?.send ?? isolatedFetch(dataDir, {
    authorize: target => { if (target.href !== url) throw unavailable(); },
    responseLimit: pin.bytes, timeoutMs: 600_000, idleTimeoutMs: 60_000,
  });
  progress(0);
  const reply = await send(url, { method: "GET", redirect: "manual", signal });
  const length = reply.headers.get("content-length");
  if (reply.status !== 200 || reply.redirected || !reply.body || (length !== null && Number(length) !== pin.bytes)) {
    await reply.body?.cancel();
    throw unavailable();
  }
  const bytes = Buffer.allocUnsafe(pin.bytes);
  const hash = createHash("sha256");
  let received = 0;
  let percent = 0;
  for await (const chunk of reply.body) {
    signal.throwIfAborted();
    if (received + chunk.byteLength > pin.bytes) throw unavailable();
    bytes.set(chunk, received);
    hash.update(chunk);
    received += chunk.byteLength;
    const next = Math.floor(80 * received / pin.bytes);
    if (next > percent) progress(percent = next);
  }
  signal.throwIfAborted();
  if (received !== pin.bytes || hash.digest("hex") !== pin.sha256) throw unavailable();
  return bytes;
}

const appName = "Google Chrome for Testing";
const framework = appName + ".app/Contents/Frameworks/" + appName + " Framework.framework/";
const links = new Map([
  [framework + "Versions/Current", version],
  ...["Resources", "Libraries", "Helpers", appName + " Framework"].map(name => [framework + name, "Versions/Current/" + name] as const),
]);
const validPart = (part: string) => /^[\w.+() -]+$/.test(part) && part !== "." && part !== "..";
const maxBytes = 540 * 1024 * 1024;

async function extract(stage: string, archive: Buffer, platform: string, signal: AbortSignal, progress: (n: number) => void) {
  // The archive hash was verified before invoking the parser. Stream each file
  // so the largest binary need not be held in memory alongside its archive.
  const zip = await JSZip.loadAsync(archive);
  const list = Object.values(zip.files);
  if (list.length > 1200) throw unavailable();
  const aliases = new Map<string, string>();
  let bytes = 0;
  let percent = 80;
  for (const entry of list) {
    signal.throwIfAborted();
    const mode = Number(entry.unixPermissions);
    const type = mode & 0o170000;
    if (entry.dir) {
      if (type !== 0o040000) throw unavailable();
      continue;
    }
    const [prefix, ...parts] = entry.name.split("/");
    if (entry.unsafeOriginalName !== entry.name || prefix !== "chrome-" + platform ||
        !parts.length || parts.length > 16 || !parts.every(validPart)) throw unavailable();
    const relative = parts.join("/");
    const file = path.join(stage, relative);
    if (type === 0o120000) {
      const target = links.get(relative);
      if (!platform.startsWith("mac-") || !target || await entry.async("string") !== target) throw unavailable();
      aliases.set(file, target);
      continue;
    }
    if (type !== 0o100000) throw unavailable();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const source = entry.nodeStream("nodebuffer");
    await pipeline(source, async function* (chunks) {
      for await (const chunk of chunks) {
        if ((bytes += Buffer.byteLength(chunk)) > maxBytes) throw unavailable();
        const next = 80 + Math.floor(15 * bytes / maxBytes);
        if (next > percent) progress(percent = next);
        yield chunk;
      }
    }, fs.createWriteStream(file, { flags: "wx", mode: mode & 0o111 ? 0o700 : 0o600 }), { signal });
  }
  // Only the five known internal framework aliases are needed on macOS.
  // Create them last so no extraction operation ever follows a symlink.
  for (const [file, target] of aliases) fs.symlinkSync(target, file);
}

async function verified(root: string, tree: string, signal: AbortSignal) {
  const rows: string[] = [];
  let count = 0;
  let bytes = 0;
  async function visit(file: string, relative: string, depth: number) {
    signal.throwIfAborted();
    const st = fs.lstatSync(file);
    if (++count > 1200 || depth > 16 || st.uid !== process.getuid?.()) throw unavailable();
    const mode = st.mode & 0o7777;
    if (st.isDirectory()) {
      const names = fs.readdirSync(file);
      if (mode !== 0o700 || !names.length) throw unavailable();
      for (const name of names) {
        if (!validPart(name)) throw unavailable();
        await visit(path.join(file, name), relative ? relative + "/" + name : name, depth + 1);
      }
      return;
    }
    const hash = createHash("sha256");
    let kind = mode === 0o700 ? "exec" : "file";
    if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(file);
      if (links.get(relative) !== target) throw unavailable();
      kind = "link";
      hash.update(target);
    } else {
      if (!st.isFile() || st.nlink !== 1 || (mode !== 0o700 && mode !== 0o600) || (bytes += st.size) > maxBytes) throw unavailable();
      const handle = await open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const actual = await handle.stat();
        if (st.dev !== actual.dev || st.ino !== actual.ino || st.size !== actual.size) throw unavailable();
        for await (const chunk of handle.createReadStream({ autoClose: false, signal })) hash.update(chunk);
      } finally {
        await handle.close();
      }
    }
    rows.push(relative + "\0" + kind + "\0" + hash.digest("hex") + "\n");
  }
  try {
    await visit(root, "", 0);
    return createHash("sha256").update(rows.sort().join("")).digest("hex") === tree;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

export async function ensureUberBrowser(dataDir: string, signal: AbortSignal, progress: (percent: number) => void,
  fixture?: Fixture): Promise<string> {
  if (fixture && process.env.NODE_ENV !== "test") throw unavailable();
  signal.throwIfAborted();
  const installed = !fixture && installedBrowser();
  if (installed) {
    progress(100);
    return installed;
  }
  const host = fixture?.host ?? process.platform + "-" + process.arch;
  if (!Object.hasOwn(releases, host)) throw unavailable();
  const pin = { ...releases[host as Host], ...fixture?.pin };
  const parent = brokerDirectory(path.join(vaultDir(fs.realpathSync(dataDir)), "uber-browser"));
  const root = path.join(parent, pin.platform + "-" + version);
  if (!await verified(root, pin.tree, signal)) {
    const stage = fs.mkdtempSync(path.join(parent, ".install-"));
    try {
      const archive = await download(dataDir, pin, signal, progress, fixture);
      await extract(stage, archive, pin.platform, signal, progress);
      progress(95);
      if (!await verified(stage, pin.tree, signal)) throw unavailable();
      signal.throwIfAborted();
      safeRmTree(root);
      fs.renameSync(stage, root);
    } finally {
      safeRmTree(stage);
    }
  }
  signal.throwIfAborted();
  const exe = path.join(root, pin.platform.startsWith("mac-") ? appName + ".app/Contents/MacOS/" + appName : "chrome");
  if (resolveTrustedExecutable([exe]) !== exe) throw unavailable();
  progress(100);
  return exe;
}
