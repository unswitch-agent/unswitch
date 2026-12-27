// Linux Secret Service via libsecret. Its CreateItem API supports immutable
// records, while the secret-tool store command replaces matching attributes.
import { spawnSync } from "node:child_process";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { brandCopy } from "../../../shared/brand.ts";
import { resolveTrustedExecutable } from "../../security/sealed-binary.ts";
import type { KeyLoadResult, KeyringDriver } from "./types.ts";

const HEX_KEY = /^[a-f0-9]{64}$/i;
const helper = fileURLToPath(new URL("./linux-secret.py", import.meta.url));

function helperEnv(): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    HOME: process.env.HOME || os.homedir(),
    ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
    ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
    ...(process.env.DISPLAY ? { DISPLAY: process.env.DISPLAY } : {}),
    LANG: "C",
  };
}

function python() {
  return resolveTrustedExecutable(["/usr/bin/python3", "/bin/python3"]);
}

function secretRequest(action: "read" | "create" | "delete", service: string, account: string, key = "") {
  const bin = python();
  if (!bin || !service || !account || !process.env.DBUS_SESSION_BUS_ADDRESS) return null;
  const label = brandCopy().name + " Vault Key";
  // The isolated helper has no user modules or environment-dependent import paths.
  // Do not surface raw exceptions, stdout or stderr from a secret-bearing process.
  return spawnSync(bin, ["-IS", helper, action, service, account, label], {
    input: key,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 60_000,
    maxBuffer: 4096,
    env: helperEnv(),
  });
}

export const linuxKeyringDriver: KeyringDriver = {
  backend: "linux-secret-service",
  label: "Linux Secret Service",

  available(): boolean {
    return process.platform === "linux" && Boolean(process.env.DBUS_SESSION_BUS_ADDRESS) && python() !== null;
  },

  loadKey(service: string, account: string): KeyLoadResult {
    const res = secretRequest("read", service, account);
    if (res?.status === 3 && !res.error && !res.stdout && !res.stderr) return { status: "not-found" };
    if (res?.status !== 0 || res.error || !HEX_KEY.test(res.stdout)) {
      return { status: "error", detail: "Could not verify a unique, unlocked Linux Secret Service key." };
    }
    return { status: "ok", key: res.stdout.toLowerCase() };
  },

  saveKey(service: string, account: string, keyHex: string): boolean {
    if (!HEX_KEY.test(keyHex)) return false;
    const res = secretRequest("create", service, account, keyHex.toLowerCase());
    if (res?.status !== 0 || res.error) return false;
    const check = this.loadKey(service, account, "");
    return check.status === "ok" && check.key === keyHex.toLowerCase();
  },

  deleteKey(service: string, account: string): void {
    if (account.startsWith("device-")) throw new Error("Linux storage slots cannot be removed by reset.");
    const res = secretRequest("delete", service, account);
    if (!res || res.error || (res.status !== 0 && res.status !== 3)) {
      throw new Error("Could not remove the old key from the keyring. Unlock the keyring and try again, or delete the key in your keyring app.");
    }
  },
};
