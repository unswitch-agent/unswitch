import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { envName } from "../../shared/brand.ts";
import { appOrigin } from "../security/gate-helpers.ts";

const run = promisify(execFile);
const panes = {
  accessibility: "Privacy_Accessibility",
  "screen-recording": "Privacy_ScreenCapture",
  "input-monitoring": "Privacy_ListenEvent",
} as const;
let lastOpened = 0;
let cachedSigning: { key: string; adHocSigned: boolean } | null = null;

/** Only the pairing link's origin and the named System Settings panes may be opened. */
export function macWindowAddress(destination: unknown): string | null {
  if (destination === "app") return appOrigin() + "/";
  if (typeof destination === "string" && Object.hasOwn(panes, destination)) {
    return "x-apple.systempreferences:com.apple.preference.security?" + panes[destination as keyof typeof panes];
  }
  return null;
}

export function installedMacAppPath(overrideAppPath?: string): string | null {
  const raw = (overrideAppPath ?? process.env[envName("APP_PATH")])?.trim() ?? "";
  if (!raw || !path.isAbsolute(raw) || !raw.endsWith(".app") || !fs.existsSync(raw)) return null;
  return raw;
}

export async function isMacAppAdHocSigned(overrideAppPath?: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const appPath = installedMacAppPath(overrideAppPath);
  if (!appPath) return false;
  let mtimeMs = 0;
  try {
    const exePath = path.join(appPath, "Contents", "MacOS", "Unswitch");
    const st = fs.existsSync(exePath) ? fs.statSync(exePath) : fs.statSync(appPath);
    mtimeMs = Math.trunc(st.mtimeMs);
  } catch {
    return false;
  }
  const cacheKey = `${appPath}:${mtimeMs}`;
  if (cachedSigning?.key === cacheKey) return cachedSigning.adHocSigned;
  try {
    const { stdout, stderr } = await run("/usr/bin/codesign", ["-dv", appPath], {
      env: { PATH: "/usr/bin:/bin" },
      timeout: 3000,
    });
    const combined = `${stderr ?? ""}\n${stdout ?? ""}`;
    const adHocSigned = /(?:^|\n)Signature=adhoc(?:\r?\n|$)/i.test(combined);
    cachedSigning = { key: cacheKey, adHocSigned };
    return adHocSigned;
  } catch {
    return false;
  }
}

export async function openMacWindow(destination: unknown): Promise<boolean> {
  if (process.platform !== "darwin" || Date.now() - lastOpened < 1500) return false;
  try {
    if (destination === "reveal-app") {
      const appPath = installedMacAppPath();
      if (!appPath) return false;
      lastOpened = Date.now();
      await run("/usr/bin/open", ["-R", appPath], { env: { PATH: "/usr/bin:/bin" }, timeout: 5000 });
      return true;
    }
    const address = macWindowAddress(destination);
    if (!address) return false;
    lastOpened = Date.now();
    if (destination === "app") {
      const appPath = installedMacAppPath();
      if (appPath) {
        try {
          await run("/usr/bin/open", ["-a", appPath], { env: { PATH: "/usr/bin:/bin" }, timeout: 5000 });
          return true;
        } catch {
          // Fall back to opening the local app URL directly.
        }
      }
    }
    await run("/usr/bin/open", [address], { env: { PATH: "/usr/bin:/bin" }, timeout: 5000 });
    return true;
  } catch { return false; }
}
