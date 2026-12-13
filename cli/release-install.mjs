// Used by both the CLI and the standalone shell installer. Regenerate the latter with
// node scripts/sync-installers.mjs after changing this module or shared/release-policy.mjs.
import fs from "node:fs";
import path from "node:path";
import { isValidReleaseVersion, parseSha256Sums, platformReleaseAssets } from "../shared/release-policy.mjs";

/** Select only assets named and hashed in the authenticated manifest. */
export function releaseAssets(manifest, sumsText, platform, arch, managedWsl) {
  const { tag } = manifest;
  const checksums = parseSha256Sums(sumsText);
  const assets = [];
  for (const key of platformReleaseAssets(platform, arch)) {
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

/** Resolve only a tag for a pinned build. A previous pin leaves HEAD detached. */
export function updateSourceCheckout(execFileSync, repo, version) {
  if (version && !isValidReleaseVersion(version)) throw new Error("Invalid source tag.");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  if (!version && git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD") {
    git("pull", "--ff-only");
    return;
  }
  const ref = version ? "refs/tags/v" + version.replace(/^v/, "") + "^{commit}" : "refs/remotes/origin/HEAD^{commit}";
  const commit = git("rev-parse", "--verify", ref);
  git("checkout", "--detach", commit);
  if (git("rev-parse", "HEAD") !== commit) throw new Error("Source checkout did not match the requested commit.");
}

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

/** Publish a compatible app + QEMU pair. Preserve the previous app on same-version retries.
 * Put the staging directory and metadata on the destination filesystem before switching. */
export function publishRelease(installRoot, version, stageDir, stagedQemuDir, source) {
  const root = fs.realpathSync(installRoot);
  const link = path.join(root, "current");
  const previousRelease = fs.existsSync(link) ? fs.realpathSync(link) : null;
  const finalDir = path.join(root, "releases", version);
  const publishedDir = fs.existsSync(finalDir) ? finalDir + ".r" + Date.now() + "." + process.pid : finalDir;
  const qemu = path.join(root, "runtime", "qemu");
  const backup = path.join(root, "runtime", ".qemu.backup." + process.pid);
  const meta = path.join(root, ".release." + process.pid);
  const record = { version, installedAt: new Date().toISOString(), ...(source ? { source } : {}) };
  let moved = false;
  let replaced = false;
  let installed = false;
  let linked = false;
  fs.writeFileSync(meta, JSON.stringify(record) + "\n", { mode: 0o644, flag: "wx" });
  try {
    fs.renameSync(stageDir, publishedDir);
    moved = true;
    if (stagedQemuDir) {
      fs.mkdirSync(path.dirname(qemu), { recursive: true });
      if (fs.existsSync(qemu)) {
        fs.renameSync(qemu, backup);
        replaced = true;
      }
      fs.renameSync(stagedQemuDir, qemu);
      installed = true;
    }
    swapCurrentSymlink(root, publishedDir);
    linked = true;
    if (fs.realpathSync(link) !== publishedDir) throw new Error("Updated symlink verification failed.");
    fs.renameSync(meta, path.join(root, "release.json"));
  } catch (err) {
    if (linked) {
      if (previousRelease) swapCurrentSymlink(root, previousRelease);
      else fs.unlinkSync(link);
    }
    if (installed) fs.renameSync(qemu, stagedQemuDir);
    if (replaced) fs.renameSync(backup, qemu);
    if (moved) fs.renameSync(publishedDir, stageDir);
    throw err;
  } finally {
    fs.rmSync(meta, { force: true });
  }
  if (replaced) fs.rmSync(backup, { recursive: true, force: true });
  return { publishedDir, previousRelease };
}
