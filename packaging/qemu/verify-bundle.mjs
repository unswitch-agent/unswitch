// Verifies a prebuilt QEMU bundle via shared broker-safe `server/guest/verify-qemu.mjs`.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyQemuBundle as verifyQemuBundleShared } from "../../server/guest/verify-qemu.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

export function verifyQemuBundle(bundleDir, opts = {}) {
  return verifyQemuBundleShared(bundleDir, { qemuDir: here, ...opts });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  verifyQemuBundle(process.argv[2]);
}
