// Toolchain changes must invalidate CI guest caches even when no runtime inputs changed.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { computeGuestSourceHashes } from "../server/guest/build-inputs.mjs";

export function guestCacheKey(root) {
  return createHash("sha256")
    .update(JSON.stringify(computeGuestSourceHashes(root)))
    .update(readFileSync(join(root, "packaging/toolchain-pins.json")))
    .update(readFileSync(join(root, "scripts/prepare-guest-toolchains.sh")))
    .digest("hex");
}

/** Everything in this repository that decides what the Hosted Browser image holds, starting with the guest it is built on. */
export function browserImageCacheKey(root) {
  const folder = "packaging/browser-guest";
  const { packages } = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const hash = createHash("sha256").update(guestCacheKey(root)).update(packages["node_modules/playwright-core"].integrity);
  for (const file of [
    ...readdirSync(join(root, folder)).sort().map(name => folder + "/" + name),
    "scripts/install-browser-image.ts", "server/broker/browser-guest-installer.ts", "server/guest/browser-alpine-cache.ts",
    "server/guest/browser-image-assembler.mjs", "server/guest/offline-downloads.mjs", "shared/browser-guest-pins.json",
  ]) hash.update(file).update(readFileSync(join(root, file)));
  return hash.digest("hex");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const key = process.argv[2] === "browser" ? browserImageCacheKey : guestCacheKey;
  process.stdout.write(key(process.cwd()) + "\n");
}
