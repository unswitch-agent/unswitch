/** Leaf policy & connector primitive types shared across settings, connections, web policy, voice, and sensitive changes. */

export const DISCLOSURE_POLICIES = ["ask", "trust"] as const;
export type DisclosurePolicy = (typeof DISCLOSURE_POLICIES)[number];

export const DIRECT_APP_IDS = ["icloud-mail", "icloud-calendar", "icloud-drive", "proton-mail", "yahoo-mail", "imap-mail", "caldav-calendar", "mac-calendar"] as const;
export type DirectAppId = (typeof DIRECT_APP_IDS)[number];

export function isDirectApp(app: string): app is DirectAppId {
  return (DIRECT_APP_IDS as readonly string[]).includes(app);
}

export const APP_IDS = [
  "gmail", "google-calendar", "google-drive", "google-docs", "google-sheets", "google-slides",
  "outlook", "onedrive", "icloud-mail", "icloud-calendar", "icloud-drive", "proton-mail",
  "yahoo-mail", "imap-mail", "caldav-calendar", "mac-calendar", "slack", "notion", "google-meet", "microsoft-teams", "zoom",
] as const;
export type AppId = (typeof APP_IDS)[number];

export type ComposioAppId = Exclude<AppId, DirectAppId>;
export const COMPOSIO_APP_IDS = APP_IDS.filter((app): app is ComposioAppId => !isDirectApp(app));

export type ActionKind = "send" | "share" | "delete" | "invite" | "write";

export interface WebRule {
  target: string;
  scope: "site" | "url";
  access: "read" | "write";
  decision: "allow" | "deny";
}

export type VoiceTtsProvider = "kokoro" | "elevenlabs" | "none";
