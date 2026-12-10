// Cross-platform browser launcher: prefers a standalone Chromium `--app=` window
// using the user's normal profile for already-paired plain URLs (`http://localhost:<port>/`),
// keeps initial one-time pairing tokens (`#k=...`) out of process arguments via protected HTML
// handoff files opened in a normal browser tab, and falls back cleanly to the OS default browser.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { brokerPrivateDir, dataDir as defaultDataDir } from "./paths.mjs";

const LAUNCH_URL_RE = /^http:\/\/localhost:(\d{4,5})\/(?:#k=([a-f0-9]{64}))?$/;

/** Allows only local loopback `http://localhost:<port>/` with an optional 64-hex pairing token. */
export function validateLaunchUrl(raw) {
  if (typeof raw !== "string") throw new Error("Invalid Unswitch launch URL.");
  const m = LAUNCH_URL_RE.exec(raw);
  if (!m) throw new Error("Invalid Unswitch launch URL.");
  const port = Number(m[1]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("Invalid Unswitch launch port.");
  }
  return {
    url: raw,
    origin: `http://localhost:${port}`,
    port,
    hasPairingToken: Boolean(m[2]),
  };
}

export function readBrowserPreference(prefsPath, env = process.env) {
  const override = env.UNSWITCH_BROWSER?.trim().toLowerCase();
  if (override === "default" || override === "app") return override;
  if (!prefsPath) return "app";
  try {
    const raw = JSON.parse(fs.readFileSync(prefsPath, "utf8"));
    return raw?.browser === "default" ? "default" : "app";
  } catch {
    return "app";
  }
}

export function writeBrowserPreference(prefsPath, mode) {
  if (mode !== "app" && mode !== "default") {
    throw new Error(`Unsupported browser mode: ${String(mode)}. Choose "app" or "default".`);
  }
  const dir = path.dirname(prefsPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${prefsPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ browser: mode }, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, prefsPath);
}

function defaultIsExecutableFile(full) {
  try {
    const st = fs.statSync(full);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      fs.accessSync(full, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function defaultWhich(names, env, existsFn, pathSep = path.delimiter) {
  const dirs = [
    ...(env.PATH ?? "").split(pathSep).filter(Boolean),
    "/usr/bin",
    "/usr/local/bin",
    "/snap/bin",
  ];
  for (const name of names) {
    for (const dir of dirs) {
      const full = path.posix.join(dir, name);
      if (existsFn(full)) return full;
    }
  }
  return null;
}

function findMacChromium(home, existsFn) {
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    path.posix.join(home, "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    path.posix.join(home, "Applications", "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    path.posix.join(home, "Applications", "Brave Browser.app", "Contents", "MacOS", "Brave Browser"),
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    path.posix.join(home, "Applications", "Chromium.app", "Contents", "MacOS", "Chromium"),
    "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
  ];
  return candidates.find((p) => existsFn(p)) ?? null;
}

function findWinChromium(env, home, existsFn) {
  const roots = [
    env.ProgramFiles,
    env["ProgramFiles(x86)"],
    env.LOCALAPPDATA,
    home ? path.win32.join(home, "AppData", "Local") : undefined,
    "C:\\Program Files",
    "C:\\Program Files (x86)",
  ].filter(Boolean);
  const rels = [
    "Google\\Chrome\\Application\\chrome.exe",
    "Microsoft\\Edge\\Application\\msedge.exe",
    "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    "Vivaldi\\Application\\vivaldi.exe",
  ];
  for (const rel of rels) {
    for (const root of roots) {
      const full = path.win32.join(root, rel);
      if (existsFn(full)) return full;
    }
  }
  return null;
}

function defaultWinHandoffUser(env) {
  const user = os.userInfo().username;
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${user}` : user;
}

export function pairingHandoffDir(opts = {}) {
  if (opts.handoffDir) return path.resolve(opts.handoffDir);
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  if (platform === "win32") {
    return path.win32.join(env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local"), "Unswitch", "pair");
  }
  return path.join(brokerPrivateDir(defaultDataDir(platform, env, home)), "pair");
}

function ensureProtectedHandoffDir(dir, opts = {}) {
  const env = opts.env ?? process.env;
  const parent = path.dirname(dir);
  if (parent && parent !== dir) fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { mode: 0o700 });
  } else {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error(`Unsafe pairing handoff directory: ${dir}`);
    }
  }
  if (process.platform !== "win32") {
    fs.chmodSync(dir, 0o700);
  } else if (opts.applyWinAcl !== false) {
    try {
      execFileSync("icacls", [dir, "/inheritance:r", "/grant:r", `${defaultWinHandoffUser(env)}:(OI)(CI)F`], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      // Best-effort ACL tightening; dir still resides inside %LOCALAPPDATA%\Unswitch.
    }
  }
  return dir;
}

export function sweepPairingHandoffFiles(dir, maxAgeMs = 120_000) {
  if (!dir || !fs.existsSync(dir)) return 0;
  let removed = 0;
  const cutoff = Date.now() - Math.max(0, maxAgeMs);
  for (const name of fs.readdirSync(dir)) {
    if (!/^pair-[a-f0-9]+\.html$/.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || maxAgeMs === 0 || st.mtimeMs <= cutoff) {
        fs.rmSync(full, { force: true });
        removed++;
      }
    } catch {
      // Ignore files removed concurrently during handoff sweep.
    }
  }
  return removed;
}

/**
 * Creates an owner-only one-time HTML redirect file so `#k=<token>` never appears in
 * browser process command-line arguments.
 */
export function createPairingHandoffFile(rawUrl, opts = {}) {
  const parsed = validateLaunchUrl(rawUrl);
  if (!parsed.hasPairingToken) {
    throw new Error("Pairing handoff file requires a pairing token URL.");
  }
  const dir = ensureProtectedHandoffDir(pairingHandoffDir(opts), opts);
  sweepPairingHandoffFiles(dir, opts.maxAgeMs ?? 120_000);
  const filePath = path.join(dir, `pair-${randomBytes(16).toString("hex")}.html`);
  const html = [
    "<!doctype html>",
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    `<meta http-equiv="refresh" content="0;url=${parsed.url}">`,
    `<script>location.replace(${JSON.stringify(parsed.url)});</script>`,
    "",
  ].join("\n");
  fs.writeFileSync(filePath, html, { mode: 0o600, flag: "wx" });
  if (process.platform !== "win32") fs.chmodSync(filePath, 0o600);
  const cleanup = () => {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // Ignore already-removed handoff file on timer cleanup.
    }
  };
  return { filePath, fileUrl: pathToFileURL(filePath).href, cleanup };
}

/**
 * Selects the command and arguments to open `rawUrl`.
 * Plain `http://localhost:<port>/` launches prefer Chromium `--app=` windows; pairing URLs
 * (`#k=...`) NEVER enter argv and instead open an owner-only `file://` redirect in a normal tab.
 */
export function buildBrowserLaunchSpec(rawUrl, opts = {}) {
  const { url, hasPairingToken } = validateLaunchUrl(rawUrl);
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const existsFn = opts.existsSync ?? defaultIsExecutableFile;
  const whichFn = opts.whichSync ?? ((names) => defaultWhich(names, env, existsFn));
  const mode = opts.mode ?? "app";

  if (hasPairingToken) {
    const handoffUrl = opts.handoffFileUrl;
    if (typeof handoffUrl !== "string" || !handoffUrl.startsWith("file://")) {
      throw new Error("Pairing launch requires a protected handoffFileUrl instead of passing #k= in argv.");
    }
    if (mode !== "default") {
      if (platform === "darwin") {
        const bin = findMacChromium(home, existsFn);
        if (bin) return { command: bin, args: [handoffUrl], kind: "chromium-pair" };
      } else if (platform === "linux") {
        const bin = whichFn([
          "google-chrome",
          "google-chrome-stable",
          "microsoft-edge",
          "microsoft-edge-stable",
          "brave-browser",
          "chromium",
          "chromium-browser",
          "vivaldi",
          "vivaldi-stable",
        ]);
        if (bin) return { command: bin, args: [handoffUrl], kind: "chromium-pair" };
      } else if (platform === "win32") {
        const bin = findWinChromium(env, home, existsFn);
        if (bin) return { command: bin, args: [handoffUrl], kind: "chromium-pair" };
      }
    }
    if (platform === "darwin") return { command: "/usr/bin/open", args: [handoffUrl], kind: "default-pair" };
    if (platform === "win32") return { command: "cmd.exe", args: ["/c", "start", "", handoffUrl], kind: "default-pair" };
    return { command: "xdg-open", args: [handoffUrl], kind: "default-pair" };
  }

  if (mode !== "default") {
    if (platform === "darwin") {
      const bin = findMacChromium(home, existsFn);
      if (bin) return { command: bin, args: [`--app=${url}`], kind: "chromium-app" };
    } else if (platform === "linux") {
      const bin = whichFn([
        "google-chrome",
        "google-chrome-stable",
        "microsoft-edge",
        "microsoft-edge-stable",
        "brave-browser",
        "chromium",
        "chromium-browser",
        "vivaldi",
        "vivaldi-stable",
      ]);
      if (bin) return { command: bin, args: [`--app=${url}`, "--class=unswitch"], kind: "chromium-app" };
    } else if (platform === "win32") {
      const bin = findWinChromium(env, home, existsFn);
      if (bin) return { command: bin, args: [`--app=${url}`], kind: "chromium-app" };
    }
  }

  if (platform === "darwin") return { command: "/usr/bin/open", args: [url], kind: "default" };
  if (platform === "win32") return { command: "cmd.exe", args: ["/c", "start", "", url], kind: "default" };
  return { command: "xdg-open", args: [url], kind: "default" };
}

export function openBrowserWindow(url, opts = {}) {
  const { hasPairingToken } = validateLaunchUrl(url);
  let handoff;
  let handoffTimer;
  if (hasPairingToken && !opts.handoffFileUrl) {
    handoff = createPairingHandoffFile(url, opts);
    const ttlMs = opts.handoffTtlMs ?? 30_000;
    if (ttlMs > 0) {
      handoffTimer = setTimeout(() => handoff.cleanup(), ttlMs);
      handoffTimer.unref();
    }
  }
  try {
    const spec = buildBrowserLaunchSpec(url, handoff ? { ...opts, handoffFileUrl: handoff.fileUrl } : opts);
    const spawnFn = opts.spawnFn ?? spawn;
    const child = spawnFn(spec.command, spec.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on?.("error", () => {});
    child.unref?.();
    return {
      ok: true,
      kind: spec.kind,
      command: spec.command,
      args: spec.args,
      ...(handoff
        ? {
            handoffFilePath: handoff.filePath,
            cleanup: () => {
              if (handoffTimer) clearTimeout(handoffTimer);
              handoff.cleanup();
            },
          }
        : {}),
    };
  } catch (err) {
    if (handoffTimer) clearTimeout(handoffTimer);
    handoff?.cleanup();
    throw err;
  }
}
