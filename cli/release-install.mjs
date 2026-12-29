// Used by both the CLI and the standalone shell installer. Regenerate the latter with
// node scripts/sync-installers.mjs after changing this module or shared/release-policy.mjs.
import fs from "node:fs";
import path from "node:path";
import { defaultDataDirForBrand } from "../shared/paths.mjs";
import { isValidReleaseVersion, parseSha256Sums, platformReleaseAssets } from "../shared/release-policy.mjs";

/** Select only assets named and hashed in the authenticated manifest. */
export function releaseAssets(manifest, sumsText, platform, arch, managedWsl, keys = platformReleaseAssets(platform, arch)) {
  const { tag } = manifest;
  const checksums = parseSha256Sums(sumsText);
  const assets = [];
  for (const key of keys) {
    if (managedWsl && key.startsWith("guest-")) continue;
    const entry = manifest.assets?.[key];
    if (!entry) {
      if (key === "app" || key.startsWith("guest-")) {
        throw new Error("Release manifest is missing required asset " + key + ". Try --from-source.");
      }
      continue;
    }
    const file = entry.file;
    const expectedName = "unswitch-" + (key === "app" ? "app-" + tag : key) + ".tar.gz";
    if (file !== expectedName) throw new Error("Invalid asset filename for " + key + ".");
    if (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(entry.sha256) || checksums.get(file) !== entry.sha256.toLowerCase()) {
      throw new Error("Missing or conflicting release checksum for " + file + ".");
    }
    assets.push({ key, file, sha256: entry.sha256.toLowerCase() });
  }
  return assets;
}

// BEGIN storage compatibility
function storageRoots(env) {
  const fallback = defaultDataDirForBrand(undefined, process.platform, env, env.HOME || undefined);
  return [...new Set([fallback, env.UNSWITCH_DATA_DIR?.trim()].filter(Boolean).map(p => path.resolve(p)))];
}

// Resolve existing ancestors even when the installer is about to create the leaf.
function physicalPath(file) {
  const absolute = path.resolve(file);
  let probe = absolute;
  while (!fs.lstatSync(probe, { throwIfNoEntry: false })) {
    if (probe === path.dirname(probe)) throw new Error("Unavailable storage volume.");
    probe = path.dirname(probe);
  }
  const full = path.join(fs.realpathSync(probe), path.relative(probe, absolute));
  return process.platform === "linux" ? full : full.toLowerCase();
}

export function assertSeparateInstall(installRoot, env = process.env) {
  const install = physicalPath(installRoot);
  if (fs.lstatSync(path.join(installRoot, "broker-private"), { throwIfNoEntry: false })) {
    throw new Error("Installation directory contains private Unswitch data.");
  }
  for (const data of storageRoots(env)) {
    const user = physicalPath(data);
    if ([path.relative(user, install), path.relative(install, user)].some(p =>
      !path.isAbsolute(p) && p !== ".." && !p.startsWith(".." + path.sep))) {
      throw new Error("Unswitch installation and data directories overlap. Choose a separate code directory.");
    }
  }
  for (const child of ["runtime", "releases", "src"]) {
    if (fs.lstatSync(path.join(installRoot, child), { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("Refusing a linked installation directory.");
    }
  }
}

/** Read only format markers and the authenticated release's declared readers.
 * Never execute a staging script to find out whether it can open the profile. */
export function requireStorageReader(stage, env = process.env, tree) {
  const formats = new Set();
  for (const data of storageRoots(env)) {
    const state = fs.lstatSync(path.join(data, "state.json"), { throwIfNoEntry: false });
    if (state?.isDirectory() || fs.lstatSync(path.join(data, "state.enc"), { throwIfNoEntry: false })) formats.add("2");
    const dir = path.join(data, "broker-private");
    const info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!info) continue;
    if (!info.isDirectory()) throw new Error("Unsafe storage directory. Update cancelled.");
    for (const name of fs.readdirSync(dir)) {
      if (name === "storage.binding" || name.startsWith("storage-v2.setup-")) formats.add("2");
      const id = /^storage-v(\d+)$/.exec(name)?.[1];
      if (id) formats.add(id);
    }
  }
  if (!formats.size) return;
  const regular = file => {
    if (tree) return /^100(?:644|755) blob /.test(tree.git("ls-tree", tree.commit, "--", file));
    const target = path.join(stage, file);
    return fs.lstatSync(target, { throwIfNoEntry: false })?.isFile() &&
      fs.realpathSync(target) === path.join(fs.realpathSync(stage), file);
  };
  const readers = regular("package.json") && JSON.parse(tree
    ? tree.git("show", tree.commit + ":package.json")
    : fs.readFileSync(path.join(stage, "package.json"), "utf8")).unswitchStorageReaders;
  for (const format of formats) {
    const file = readers?.[format];
    if (typeof file !== "string" || !/^server\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:ts|mjs)$/.test(file) || !regular(file)) {
      throw new Error("This release cannot read the encrypted Unswitch profile. The current release was preserved.");
    }
  }
}

/** Resolve only a tag for a pinned build. A previous pin leaves HEAD detached. */
export function updateSourceCheckout(execFileSync, repo, version, env = process.env) {
  if (version && !isValidReleaseVersion(version)) throw new Error("Invalid source tag.");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const tracking = !version && git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD";
  const ref = version ? "refs/tags/v" + version.replace(/^v/, "") + "^{commit}"
    : tracking ? "@{upstream}^{commit}" : "refs/remotes/origin/HEAD^{commit}";
  const commit = git("rev-parse", "--verify", ref);
  requireStorageReader(repo, env, { git, commit });
  if (tracking) {
    git("merge", "--ff-only", commit);
    return;
  }
  git("checkout", "--detach", commit);
  if (git("rev-parse", "HEAD") !== commit) throw new Error("Source checkout did not match the requested commit.");
}
// END storage compatibility

function swapCurrentSymlink(installRoot, targetReleaseDir) {
  const linkPath = path.join(installRoot, "current");
  const tmpLink = path.join(installRoot, `.current.tmp.${process.pid}`);
  try {
    fs.rmSync(tmpLink, { force: true });
  } catch {
    // Ignore absent temporary link.
  }
  fs.symlinkSync(targetReleaseDir, tmpLink, process.platform === "win32" ? "junction" : "dir");
  if (process.platform === "win32") {
    let hasExisting = false;
    try {
      fs.lstatSync(linkPath);
      hasExisting = true;
    } catch {
      // No existing `current` junction/symlink yet.
    }
    if (hasExisting) {
      const prevLink = path.join(installRoot, `.current.prev.${process.pid}`);
      try {
        fs.rmSync(prevLink, { force: true });
      } catch {
        // Ignore absent backup link.
      }
      fs.renameSync(linkPath, prevLink);
      try {
        fs.renameSync(tmpLink, linkPath);
      } catch (err) {
        try {
          fs.renameSync(prevLink, linkPath);
        } catch {
          // Best-effort rollback of previous `current` link.
        }
        throw err;
      }
      try {
        fs.rmdirSync(prevLink);
      } catch {
        try {
          fs.unlinkSync(prevLink);
        } catch {
          // Best-effort cleanup of retired `current` junction/symlink.
        }
      }
      return;
    }
  }
  fs.renameSync(tmpLink, linkPath);
}

/**
 * Moves the staged parts of the runtime (`qemu`, `node`) to runtime/<name>. What was there stays aside until `finish`
 * deletes it, so `undo` can bring it back. Stage the parts on the filesystem of the installation.
 */
export function swapRuntime(installRoot, staged) {
  const dir = path.join(installRoot, "runtime");
  const moved = [];
  const replaced = [];
  const move = (from, to) => {
    fs.renameSync(from, to);
    moved.push([from, to]);
  };
  const undo = () => {
    while (moved.length) fs.renameSync(...moved.pop().reverse());
  };
  try {
    for (const [name, source] of Object.entries(staged)) {
      if (!source) continue;
      const target = path.join(dir, name);
      const backup = path.join(dir, "." + name + ".backup." + process.pid);
      fs.mkdirSync(dir, { recursive: true });
      if (fs.lstatSync(target, { throwIfNoEntry: false })) {
        move(target, backup);
        replaced.push(backup);
      }
      move(source, target);
    }
  } catch (err) {
    undo();
    throw err;
  }
  return { undo, finish: () => replaced.forEach(old => fs.rmSync(old, { recursive: true, force: true })) };
}

/** Publish an app with the QEMU and Node.js it needs, all or nothing. Preserve the previous app on same-version retries.
 * Put the staging directory and metadata on the destination filesystem before switching. */
export function publishRelease(installRoot, version, stageDir, stagedRuntime = {}, source) {
  assertSeparateInstall(installRoot);
  requireStorageReader(stageDir);
  const root = fs.realpathSync(installRoot);
  const link = path.join(root, "current");
  const previousRelease = fs.existsSync(link) ? fs.realpathSync(link) : null;
  const finalDir = path.join(root, "releases", version);
  const publishedDir = fs.existsSync(finalDir) ? finalDir + ".r" + Date.now() + "." + process.pid : finalDir;
  const meta = path.join(root, ".release." + process.pid);
  // Lets pruneReleases keep this version to fall back to.
  const previous = previousRelease && path.dirname(previousRelease) === path.join(root, "releases") ? path.basename(previousRelease) : null;
  const record = { version, installedAt: new Date().toISOString(), ...(source ? { source } : {}), ...(previous ? { previous } : {}) };
  let moved = false;
  let runtime = null;
  let linked = false;
  fs.writeFileSync(meta, JSON.stringify(record) + "\n", { mode: 0o644, flag: "wx" });
  try {
    fs.renameSync(stageDir, publishedDir);
    moved = true;
    runtime = swapRuntime(root, stagedRuntime);
    swapCurrentSymlink(root, publishedDir);
    linked = true;
    if (fs.realpathSync(link) !== publishedDir) throw new Error("Updated symlink verification failed.");
    fs.renameSync(meta, path.join(root, "release.json"));
  } catch (err) {
    if (linked) {
      if (previousRelease) swapCurrentSymlink(root, previousRelease);
      else fs.unlinkSync(link);
    }
    runtime?.undo();
    if (moved) fs.renameSync(publishedDir, stageDir);
    throw err;
  } finally {
    fs.rmSync(meta, { force: true });
  }
  runtime.finish();
  return { publishedDir, previousRelease };
}

/** The folders that running processes work in. A broker and its file workers keep using the release they started from. */
function processFolders(exec) {
  if (process.platform === "linux") {
    return fs.readdirSync("/proc").filter(name => /^\d+$/.test(name)).flatMap(pid => {
      try { return [fs.readlinkSync("/proc/" + pid + "/cwd")]; } catch { return []; }
    });
  }
  const list = exec("/usr/sbin/lsof", ["-w", "-nP", "-a", "-u", String(process.getuid()), "-d", "cwd", "-Fn"],
    { encoding: "utf8", timeout: 30_000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  return list.split("\n").filter(line => line.startsWith("n/")).map(line => line.slice(1));
}

/**
 * Deletes old releases, which take gigabytes each, and what interrupted installs left more than a day ago. Keeps the
 * installed release, the one before it and any that a process still uses. Never fails an installation that succeeded.
 */
export function pruneReleases(exec, installRoot) {
  const removed = [];
  try {
    assertSeparateInstall(installRoot);
    const root = fs.realpathSync(installRoot);
    const releases = path.join(root, "releases");
    const current = fs.realpathSync(path.join(root, "current"));
    const { previous } = JSON.parse(fs.readFileSync(path.join(root, "release.json"), "utf8"));
    // Without a previous release on record, nothing tells which one to fall back to.
    if (path.dirname(current) !== releases || typeof previous !== "string") return removed;
    const yesterday = Date.now() - 24 * 60 * 60_000;
    const old = fs.readdirSync(releases).filter(name => {
      const entry = fs.lstatSync(path.join(releases, name));
      if (!entry.isDirectory() || name === path.basename(current) || name === previous) return false;
      if (/^(?:\.download-|.+\.staging\.)[A-Za-z0-9]+$/.test(name)) return entry.mtimeMs < yesterday;
      return isValidReleaseVersion(name.replace(/\.r\d+\.\d+$/, ""));
    });
    if (!old.length) return removed;
    const used = processFolders(exec);
    const unused = old.filter(name => {
      const dir = path.join(releases, name);
      return !used.some(folder => folder === dir || folder.startsWith(dir + path.sep));
    });
    if (unused.length) console.log("==> Removing old versions of Unswitch (" + unused.length + ")");
    for (const name of unused) {
      try {
        fs.rmSync(path.join(releases, name), { recursive: true, force: true });
        removed.push(name);
      } catch (error) {
        console.warn("Warning: could not remove Unswitch " + name + ". " + error.message);
      }
    }
  } catch (error) {
    console.warn("Warning: could not look for old versions of Unswitch. " + error.message);
  }
  return removed;
}
