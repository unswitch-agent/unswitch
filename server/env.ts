// A local .env configures these non-secret application settings only.
import fs from "node:fs";
import { parseEnv } from "node:util";

export const ENV_FILE_SETTING_SUFFIXES = ["PORT", "WEB_PORT", "HTTPS_PORT", "DATA_DIR", "PRINT_PAIRING_LINK", "VOICE_LANGUAGE", "VOICE_IDLE_MS",
  "MEMORY_POOLING", "MEMORY_IDLE_MS", "AGENT_DESKTOP_PATH", "MICROSOFT_MAIL_CLIENT_ID", "DROPBOX_CLIENT_ID"] as const;
if (process.env.UNSWITCH_ROLE !== "runtime") {
  // A packaged publisher registration takes precedence over development settings.
  for (const [file, name, format] of [
    ["../microsoft-mail-client-id", "UNSWITCH_MICROSOFT_MAIL_CLIENT_ID", /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i],
    ["../dropbox-client-id", "UNSWITCH_DROPBOX_CLIENT_ID", /^[a-z\d]{15}$/],
  ] as const) {
    try {
      const id = fs.readFileSync(new URL(file, import.meta.url), "utf8");
      process.env[name] = format.test(id) ? id : "";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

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

/** Installed desktop registrations identify a public client. No token or user account belongs here. */
export function googleCalendarRegistration(): { clientId: string; clientSecret: string } | undefined {
  if (process.env.UNSWITCH_ROLE === "runtime") return;
  if (process.env.NODE_ENV === "test") {
    const clientId = process.env.UNSWITCH_GOOGLE_CALENDAR_CLIENT_ID;
    const clientSecret = process.env.UNSWITCH_GOOGLE_CALENDAR_CLIENT_SECRET;
    return clientId && clientSecret ? { clientId, clientSecret } : undefined;
  }
  try {
    const config: unknown = JSON.parse(fs.readFileSync(new URL("../google-calendar-desktop.json", import.meta.url), "utf8"));
    if (config && typeof config === "object" && "clientId" in config && "clientSecret" in config &&
        typeof config.clientId === "string" && typeof config.clientSecret === "string") {
      return { clientId: config.clientId, clientSecret: config.clientSecret };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
