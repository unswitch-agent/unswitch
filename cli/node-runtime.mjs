// The Node.js that runs an installed Unswitch: the official build its release pins, in runtime/node. A Node.js from the
// PATH can change underneath the app, for example with `brew upgrade`. install.sh does the same for a first install.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { samePlace } from "./paths.mjs";

/** The version of the complete Node.js in `dir`, or null. A link could lead to a build that something else replaces. */
function versionIn(dir) {
  try {
    if (!fs.lstatSync(dir).isDirectory() || !fs.existsSync(path.join(dir, "bin", "npm"))) return null;
    return execFileSync(path.join(dir, "bin", "node"), ["-p", "process.versions.node"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // Missing or unable to start, which a new copy repairs.
    return null;
  }
}

/**
 * The Node.js to install and run a release with. `staged` is null when runtime/node already is the pinned version.
 * Otherwise it is a new copy in `workDir` for `swapRuntime`, so an update that fails leaves the installed one alone.
 * `download(url, file, sha256)` must check the archive.
 */
export async function pinnedNode({ installRoot, pins, platform, arch, workDir, download }) {
  const installed = path.join(installRoot, "runtime", "node");
  const at = dir => path.join(dir, "bin", "node");
  if (versionIn(installed) === pins.version) return { nodeBin: at(installed), staged: null };

  const target = `${platform}-${arch}`;
  const { file, sha256 } = pins.tarballs?.[target] ?? {};
  if (!/^\d+\.\d+\.\d+$/.test(pins.version) || file !== `node-v${pins.version}-${target}.tar.xz`) {
    throw new Error(`This release has no Node.js for ${target}.`);
  }
  console.log(`==> Downloading verified Node.js v${pins.version} (${target})`);
  const archive = path.join(workDir, file);
  await download(`https://nodejs.org/dist/v${pins.version}/${file}`, archive, sha256);
  const staged = path.join(workDir, "node");
  fs.mkdirSync(staged, { mode: 0o755 });
  try {
    execFileSync("tar", ["-xJf", archive, "--strip-components=1", "-C", staged], { stdio: "inherit" });
  } catch (cause) {
    throw new Error("Could not unpack Node.js. On Linux, install xz (the package is xz-utils on Debian and Ubuntu) and try again.", { cause });
  }
  if (versionIn(staged) !== pins.version) throw new Error("The downloaded Node.js did not pass its version check.");
  return { nodeBin: at(staged), staged };
}

const QUOTED = "'(?:[^']|'\\\\'')*'";
const SHIM = new RegExp(`^(#!/bin/sh\\nexec )(${QUOTED})( --disable-sigusr1 (${QUOTED}) "\\$@"\\n)$`);

/** The installation that an `unswitch` command starts, or null when there is none or somebody else wrote it. */
export function shimInstall(shim) {
  if (!fs.lstatSync(shim, { throwIfNoEntry: false })?.isFile()) return null;
  const entry = SHIM.exec(fs.readFileSync(shim, "utf8"))?.[4];
  return entry ? path.resolve(entry.slice(1, -1).replaceAll("'\\''", "'"), "../../..") : null;
}

/**
 * Makes the `unswitch` command that install.sh wrote start the Node.js in runtime/node. An older one can name a Node.js
 * from the PATH. Leaves a command alone that somebody else wrote or that belongs to another installation.
 */
export function updateShim(shim, installRoot) {
  const nodeBin = path.join(installRoot, "runtime", "node", "bin", "node");
  const root = shimInstall(shim);
  if (!root || !fs.existsSync(nodeBin) || !samePlace(root, installRoot)) return;
  const [, start, node, rest] = SHIM.exec(fs.readFileSync(shim, "utf8"));
  const wanted = "'" + nodeBin.replaceAll("'", "'\\''") + "'";
  if (node === wanted) return;
  const next = shim + ".staging." + process.pid;
  fs.writeFileSync(next, start + wanted + rest, { mode: 0o755 });
  fs.renameSync(next, shim);
}
