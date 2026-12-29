// A stand-in for the official Node.js build that installers download, so tests need no network.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const NODE_PINS = JSON.parse(fs.readFileSync("packaging/toolchain-pins.json", "utf8")).node;

/**
 * Fills `dir` with a `node` that says it is `version` and otherwise is the one these tests run on, and with an `npm`.
 * Windows cannot start a script as a program, so there it is a copy that says its real version.
 */
export function writeNode(dir, { version = NODE_PINS.version, npm = "exit 0" } = {}) {
  const real = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  if (process.platform === "win32") fs.copyFileSync(process.execPath, path.join(dir, "bin", "node.exe"));
  else fs.writeFileSync(path.join(dir, "bin", "node"), `#!/bin/sh
case "$*" in --version) echo "v${version}"; exit 0 ;; "-p process.versions.node") echo "${version}"; exit 0 ;; esac
exec ${real} "$@"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "bin", "npm"), `#!/bin/sh\n${npm}\n`, { mode: 0o755 });
}

/** Puts that Node.js where an installation keeps it, which spares the installer the download. */
export function installNode(installRoot, options) {
  writeNode(path.join(installRoot, "runtime", "node"), options);
}

/** Packs that Node.js in `dir` like the official download, and returns `toolchain-pins.json` with its checksum. */
export function packNode(dir, platform, arch, options) {
  const target = `${platform}-${arch}`;
  const { file } = NODE_PINS.tarballs[target];
  const name = file.replace(".tar.xz", "");
  writeNode(path.join(dir, name), options);
  const archive = path.join(dir, file);
  execFileSync("tar", ["-cJf", archive, "-C", dir, name]);
  const sha256 = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  const pins = JSON.parse(fs.readFileSync("packaging/toolchain-pins.json", "utf8"));
  pins.node.tarballs[target].sha256 = sha256;
  return { archive, url: `https://nodejs.org/dist/v${pins.node.version}/${file}`, pins };
}
