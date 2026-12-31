import fs from "node:fs";
import path from "node:path";
import { brandCopy, envName } from "../../shared/brand.ts";
import type { AutostartStatus } from "../../shared/types.ts";

// Start-at-login status where Unswitch does not write the startup entry itself: on a Mac, Login Items are managed
// in System Settings. On Windows and Linux, `server/broker/autostart.ts` answers for the installed app instead.

const NOT_INSTALLED = "Start at login is available in the installed app.";

export function autostartStatus(): AutostartStatus {
  const given = process.env[envName("APP_PATH")];
  if (process.platform !== "darwin" || !given || !path.isAbsolute(given)) {
    return { available: false, enabled: false, code: "not-installed", reason: NOT_INSTALLED };
  }
  const app = path.resolve(given);
  try {
    if (!app.endsWith(".app") || !fs.statSync(app).isDirectory()) {
      return { available: false, enabled: false, code: "not-installed", reason: NOT_INSTALLED };
    }
  } catch {
    return { available: false, enabled: false, code: "not-installed", reason: NOT_INSTALLED };
  }
  const appName = brandCopy().name;
  if (/[\u0000-\u001f\u007f]/.test(app)) {
    return {
      available: false,
      enabled: false,
      code: "invalid-location",
      reason: `Start at login is not available from this location. Move ${appName} to the Applications folder.`,
    };
  }
  if (app.includes("/AppTranslocation/")) {
    return {
      available: false,
      enabled: false,
      code: "translocated",
      reason: `Move ${appName} to the Applications folder to start it at login.`,
    };
  }
  return {
    available: false,
    enabled: false,
    code: "managed-in-macos",
    reason: `Start at login is managed from macOS System Settings → General → Login Items while ${appName}'s process sandbox is active.`,
  };
}
