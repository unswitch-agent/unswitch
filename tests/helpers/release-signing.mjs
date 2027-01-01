// Exercise the real installer generator with a disposable public key. No production
// flag, environment variable or remote metadata can replace the pinned key.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });

export function signManifest(bytes) {
  return sign("sha256", Buffer.from(bytes), privateKey);
}

export function signedCheckout(root, pins) {
  const copy = path.join(root, "checkout");
  for (const file of [
    "scripts/sync-installers.mjs", "scripts/reuse-cuda-archive.mjs", "cli/release-install.mjs", "cli/updater.mjs", "cli/node-runtime.mjs", "cli/paths.mjs", "cli/cuda-runner.mjs", "shared/cuda-runner.mjs",
    "shared/node-support.mjs", "shared/release-signature.mjs", "shared/release-policy.mjs", "shared/tar-safety.mjs", "shared/paths.mjs",
    "server/guest/verify-qemu.mjs", "server/guest/build-inputs.mjs",
    "packaging/toolchain-pins.json", "packaging/mac/node-pin.json", "packaging/windows/common.ps1",
    "install.sh", "install.ps1", "README.md", "package.json",
  ]) {
    const target = path.join(copy, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
  }
  if (pins) fs.writeFileSync(path.join(copy, "packaging/toolchain-pins.json"), JSON.stringify(pins));
  // This disposable signing key has no prior release.
  fs.writeFileSync(path.join(copy, "packaging/installer-pins.json"), JSON.stringify({ published: null }));
  fs.writeFileSync(path.join(copy, "packaging/release-key.pub"), publicKey.export({ type: "spki", format: "pem" }));
  execFileSync(process.execPath, ["scripts/sync-installers.mjs"], { cwd: copy });
  return {
    root: copy,
    shell: path.join(copy, "install.sh"),
    windows: path.join(copy, "packaging/windows/common.ps1"),
    updater: () => import(pathToFileURL(path.join(copy, "cli/updater.mjs")).href),
    verifier: () => import(pathToFileURL(path.join(copy, "shared/release-signature.mjs")).href),
  };
}
