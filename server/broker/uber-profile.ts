// A legacy Settings enrollment can select a local CLI profile. Managed
// sign-in keeps its session in the broker vault and needs no CLI profile.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { UberCliError, uberProfile } from "../connectors/uber-operations.ts";
import { uberProfileKey } from "../store/keyring/macos.ts";

export const hashUber = (value: string) => createHash("sha256").update(value).digest("hex");
const state = process.platform === "darwin" ? "Library/Application Support" : ".local/state";
const home = () => join(realpathSync(homedir()), state, "uber");

// Resolve the locked production dependency without loading any CLI code
// into the broker. The worker verifies the bytes before every invocation.
const require = createRequire(import.meta.url);
export function uberBundle(): string {
  try {
    return require.resolve("@crafter/uber-cli/dist/main.js");
  } catch {
    throw new UberCliError("unavailable");
  }
}

function owned(profile: string, name: string) {
  // An external CLI override must never select an older profile. Managed
  // sessions still honor the default kill switch regardless of CLI settings.
  if (process.env.UBER_HOME?.trim() || process.env.UBER_SESSION_KEY?.trim() ||
      (process.platform === "linux" && process.env.XDG_STATE_HOME && process.env.XDG_STATE_HOME !== join(homedir(), state))) {
    throw new UberCliError("auth");
  }
  const file = join(home(), "profiles", uberProfile(profile), name);
  const dir = lstatSync(dirname(file));
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077 || realpathSync(file) !== file) {
    throw new UberCliError("auth");
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== dir.uid || info.nlink !== 1 || info.mode & 0o077 || !info.size || info.size > 1024 * 1024) {
      throw new UberCliError("auth");
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export const uberHost = {
  session(profile: string) {
    try { return owned(profile, "session.enc"); }
    catch { throw new UberCliError("auth"); }
  },
  frozen: () => Boolean(lstatSync(join(home(), "KILLSWITCH"), { throwIfNoEntry: false })),
  credentials(profile: string) {
    const file = uberBundle();
    try {
      if (process.platform === "darwin") {
        const result = uberProfileKey(profile);
        if (result.status !== "ok") throw new UberCliError("auth");
        return { bundle: file, key: result.key };
      }
      const key = owned(profile, "session.key").trim();
      if (/^[a-f0-9]{64}$/i.test(key)) return { bundle: file, key };
    } catch {
      // Never return profile paths or OS keyring errors to a caller.
    }
    throw new UberCliError("auth");
  },
};
