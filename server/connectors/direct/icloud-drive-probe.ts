// Pure broker-safe iCloud Drive folder discovery & verification (zero `store/db` or `broker/client` imports).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { brandCopy } from "../../../shared/brand.ts";
import type { ICloudDriveProbe } from "../../../shared/types.ts";
import { realTarget, unshareable } from "../../files/paths.ts";

/** Locates the default synced iCloud Drive directory on macOS or Windows if present. */
export function defaultICloudDrivePath(): string | null {
  const home = os.homedir();
  const candidates =
    process.platform === "darwin"
      ? [path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs")]
      : process.platform === "win32"
        ? [path.join(home, "iCloudDrive")]
        : [];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try {
        if (fs.statSync(candidate).isDirectory()) return realTarget(candidate);
      } catch {
        // Ignore unreadable candidate.
      }
    }
  }
  return null;
}

export function probeICloudDrive(): ICloudDriveProbe {
  const foundPath = defaultICloudDrivePath();
  return {
    found: Boolean(foundPath),
    defaultPath: foundPath,
    platform: process.platform,
  };
}

/** Validates and resolves a synced iCloud Drive folder path before connecting it. */
export function verifyICloudDriveFolder(inputPath?: string): string {
  const raw = inputPath?.trim() || defaultICloudDrivePath();
  if (!raw) {
    throw new Error(
      process.platform === "darwin"
        ? "iCloud Drive folder was not found on this Mac. Make sure iCloud Drive is turned on in System Settings → Apple Account → iCloud."
        : process.platform === "win32"
          ? "iCloud Drive folder was not found. Install iCloud for Windows and enable iCloud Drive, or enter the synced folder path."
          : "iCloud Drive is not synced natively on this operating system. Enter the path to your synced folder if you mount one locally.",
    );
  }
  const home = os.homedir();
  const expanded = raw.startsWith("~/") ? path.join(home, raw.slice(2)) : path.resolve(raw);
  const resolved = realTarget(expanded);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error("That iCloud Drive folder could not be found on this computer.");
  }
  if (!stat.isDirectory()) throw new Error("Choose a folder, not a file.");
  const refusal = unshareable(resolved);
  if (refusal) throw new Error(refusal);
  try {
    fs.readdirSync(resolved);
  } catch {
    throw new Error(`${brandCopy().name} does not have permission to read that iCloud Drive folder yet. Check macOS Privacy & Security → Files and Folders.`);
  }
  return resolved;
}
