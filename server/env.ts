// A local .env configures these non-secret application settings only.
import fs from "node:fs";
import { parseEnv } from "node:util";

export const ENV_FILE_SETTING_SUFFIXES = ["PORT", "WEB_PORT", "HTTPS_PORT", "DATA_DIR", "PRINT_PAIRING_LINK", "VOICE_LANGUAGE", "VOICE_IDLE_MS",
  "MEMORY_POOLING", "MEMORY_IDLE_MS", "AGENT_DESKTOP_PATH"] as const;
if (process.env.UNSWITCH_ROLE !== "runtime") {
  try {
    const settings = parseEnv(fs.readFileSync(new URL("../.env", import.meta.url), "utf8"));
    for (const suffix of ENV_FILE_SETTING_SUFFIXES) {
      const name = "UNSWITCH_" + suffix;
      if (settings[name] !== undefined && process.env[name] === undefined) process.env[name] = settings[name];
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
