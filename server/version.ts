// Reads the package version once at startup so no module hardcodes it.

import { readFileSync } from "node:fs";

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "0.1.17";
  } catch {
    return "0.1.17";
  }
}

export const APP_VERSION = readVersion();
