// Broker-safe stat-locking helpers for verified GGUF model weights.
import fs from "node:fs";

export interface WeightsIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  uid: number;
}

/** Captures file identity and verifies regular non-symlink ownership and permissions before model execution. */
export function captureWeightsIdentity(weightsPath: string): WeightsIdentity | null {
  try {
    const st = fs.lstatSync(weightsPath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    if (process.platform !== "win32") {
      if ((st.mode & 0o022) !== 0) return null;
      const uid = process.getuid?.();
      if (uid !== undefined && st.uid !== uid && st.uid !== 0) return null;
    }
    return {
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      uid: st.uid,
    };
  } catch {
    return null;
  }
}

/** Re-verifies that `weightsPath` still matches a previously captured `WeightsIdentity`. */
export function verifyWeightsUnchanged(weightsPath: string, expected: WeightsIdentity | undefined): boolean {
  if (!expected) return false;
  try {
    const st = fs.lstatSync(weightsPath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    if (process.platform !== "win32" && (st.mode & 0o022) !== 0) return false;
    return (
      st.dev === expected.dev &&
      st.ino === expected.ino &&
      st.size === expected.size &&
      st.mtimeMs === expected.mtimeMs &&
      st.ctimeMs === expected.ctimeMs &&
      st.uid === expected.uid
    );
  } catch {
    return false;
  }
}
