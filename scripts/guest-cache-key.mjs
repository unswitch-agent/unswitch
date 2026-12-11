// Toolchain changes must invalidate CI guest caches even when no runtime inputs changed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stdout.write(guestCacheKey(process.cwd()) + "\n");
}
