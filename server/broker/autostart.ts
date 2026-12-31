// Start at login for the installed app. The sandboxed runtime cannot write startup entries, so the broker does.
// The runtime can only ask for on or off: the command is fixed, and turning it on needs a yes on this computer.

import { detectHostPlatform, type HostPlatform } from "../../shared/host-platform.ts";
import { linuxAutostart } from "../../shared/linux-autostart.mjs";
import type { AutostartStatus } from "../../shared/types.ts";
import { DATA_DIR } from "../store/data-dir.ts";
import { autostartStatus } from "../system/autostart.ts";
import type { WinHostBridge } from "./win-host-bridge.ts";

export interface AutostartDeps {
  launched: boolean;
  bridge?: Pick<WinHostBridge, "connected" | "autostartEnabled" | "setAutostart">;
  confirmAutostart: () => Promise<void>;
  platform?: HostPlatform;
  linux?: ReturnType<typeof linuxAutostart>;
}

interface StartupEntry {
  enabled: () => boolean | Promise<boolean>;
  set: (enabled: boolean) => void | Promise<void>;
}

function startupEntry(deps: AutostartDeps): StartupEntry | null {
  const platform = deps.platform ?? detectHostPlatform();
  if (platform === "win32") {
    const { bridge } = deps;
    return bridge?.connected ? { enabled: () => bridge.autostartEnabled(), set: (enabled) => bridge.setAutostart(enabled) } : null;
  }
  if (platform !== "linux" || !deps.launched) return null;
  const entry = deps.linux ?? linuxAutostart({ dataRoot: DATA_DIR });
  if (!entry.available()) return null;
  return {
    enabled: () => entry.enabled(),
    set: (enabled) => entry.set(enabled),
  };
}

export async function readAutostart(deps: AutostartDeps): Promise<AutostartStatus> {
  const entry = startupEntry(deps);
  return entry ? { available: true, enabled: await entry.enabled() } : autostartStatus();
}

export async function setAutostart(enabled: unknown, deps: AutostartDeps): Promise<AutostartStatus> {
  if (typeof enabled !== "boolean") throw new Error("Invalid startup setting.");
  const entry = startupEntry(deps);
  if (!entry) throw new Error(autostartStatus().reason);
  if (enabled && !(await entry.enabled())) {
    try {
      await deps.confirmAutostart();
    } catch (err) {
      // Many Linux desktops have no dialog the broker can trust, and a terminal on this computer is as good a yes.
      if (!deps.bridge && err instanceof Error) throw new Error(`${err.message} You can also run "unswitch autostart on" in a terminal on this computer.`, { cause: err });
      throw err;
    }
  }
  await entry.set(enabled);
  return { available: true, enabled: await entry.enabled() };
}
