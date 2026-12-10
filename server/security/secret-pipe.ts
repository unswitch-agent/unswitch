// Reads one secret line from an inherited pipe.
//
// A secret handed to a child process must not travel in its environment: every process of the same
// user can read another process's start-up environment for as long as it runs. An inherited pipe is
// visible only to the process that holds it, and is empty once read.

import { fstatSync, readSync } from "node:fs";
import { envName } from "../../shared/brand.ts";

const MAX_LINE_BYTES = 256;
const MAX_WAIT_MS = 2_000;
const HEX_LAUNCHER_SECRET = /^[a-f0-9]{64}$/;

/** True when `fd` is a pipe or socket, so a flag set by mistake in a terminal cannot leave start-up waiting for a typed line. */
export function isInheritedPipe(fd: number): boolean {
  try {
    const st = fstatSync(fd);
    return st.isFIFO() || st.isSocket();
  } catch {
    return false;
  }
}

/**
 * Reads one line from `fd` and returns it trimmed when it matches `pattern`, otherwise null. It
 * reads a byte at a time, stops at the newline and never waits for end-of-file, so a sender that
 * keeps its end of the pipe open cannot hang start-up and nothing after the line is consumed.
 */
export function readSecretLine(fd: number, pattern: RegExp): string | null {
  const byte = Buffer.alloc(1);
  let line = "";
  let waited = 0;
  while (line.length < MAX_LINE_BYTES) {
    let count: number;
    try {
      count = readSync(fd, byte, 0, 1, null);
    } catch (err) {
      // A non-blocking descriptor with nothing to read yet: wait a little, but not forever.
      if ((err as NodeJS.ErrnoException).code !== "EAGAIN" || waited >= MAX_WAIT_MS) return null;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      waited += 20;
      continue;
    }
    const ch = byte[0];
    if (count === 0 || ch === undefined || ch === 0x0a) break;
    line += String.fromCharCode(ch);
  }
  const raw = line.trim();
  return pattern.test(raw) ? raw : null;
}

/**
 * The Mac launcher hands over its per-launch HMAC secret as one line on standard input, and sets
 * `UNSWITCH_LAUNCHER_SECRET_STDIN=1` (not a secret) to say the line is waiting. That pipe is the
 * only place the secret is taken from; any environment copy is removed immediately.
 */
export function takeLauncherSecret(): string | null {
  const stdinFlagKey = envName("LAUNCHER_SECRET_STDIN");
  const waiting = process.env[stdinFlagKey] === "1";
  delete process.env[stdinFlagKey];
  delete process.env[envName("LAUNCHER_SECRET")];
  return waiting && isInheritedPipe(0) ? readSecretLine(0, HEX_LAUNCHER_SECRET) : null;
}

/**
 * On Linux (used by the Windows WSL 2 launcher with Windows DPAPI), accepts the 256-bit vault
 * master key as one 64-hex line on standard input when `UNSWITCH_MASTER_KEY_STDIN=1` is set and
 * fd 0 is an inherited pipe or socket. Refused on macOS (Keychain only) and native Windows.
 */
export function takeStdinMasterKey(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  fd = 0,
  reader: (fd: number, pattern: RegExp) => string | null = readSecretLine,
  pipeCheck: (fd: number) => boolean = isInheritedPipe,
): Buffer | null {
  const flagKey = envName("MASTER_KEY_STDIN");
  const waiting = env[flagKey] === "1";
  delete env[flagKey];
  if (!waiting) return null;
  if (platform !== "linux") {
    throw new Error(
      platform === "darwin"
        ? `Remove ${flagKey} and use the macOS Keychain.`
        : `${flagKey} is supported only on Linux.`,
    );
  }
  if (!pipeCheck(fd)) return null;
  const hex = reader(fd, HEX_LAUNCHER_SECRET);
  return hex ? Buffer.from(hex, "hex") : null;
}
