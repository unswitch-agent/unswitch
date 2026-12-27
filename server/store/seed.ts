// Initial state for a new installation: default settings, personality, and the catalog of apps.
// Declarative skills live in skills/ and code-backed plugins live in plugins/.

import { BRAND } from "../../shared/brand.ts";
import { type AppId, DEFAULT_THINKING_EFFORT, type Connection, type Personality, type Settings, type SetupState } from "../../shared/types.ts";

export function defaultSetup(): SetupState {
  return { completed: false, step: "model" };
}

export function defaultSettings(): Settings {
  return {
    profileName: "",
    defaultModel: null,
    defaultThinkingEffort: DEFAULT_THINKING_EFFORT,
    promptCacheRetention: "short",
    backgroundModelTier: "same",
    theme: "system",
    textSize: "default",
    locale: BRAND.defaultLocale,
    memoryEnabled: true,
    scheduledConnectors: {},
    memorySearch: false,
    showTechnicalDetails: false,
  };
}

export function defaultPersonality(): Personality {
  return {
    preset: "balanced",
    tone: "warm",
    verbosity: "balanced",
    formatting: "balanced",
    initiative: "balanced",
    instructions: "",
  };
}

type AppTemplate = Omit<Connection, "state" | "standing" | "notes">;

const APP_SEEDS: Record<AppId, Omit<AppTemplate, "app">> = {
  gmail: {
    name: "Gmail",
    vendor: "Google",
    connector: "composio",
    description: "Search, read, draft, send, reply to and organize email.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
  },
  outlook: {
    name: "Outlook",
    vendor: "Microsoft",
    connector: "composio",
    description: "Microsoft email and calendar for work or personal accounts.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
  },
  "imap-mail": {
    name: "IMAP / SMTP",
    vendor: "Mail server",
    connector: "direct",
    description: "Connect Gmail, Outlook and other mailboxes directly to read, organize and send email.",
    reviewActions: ["send", "delete", "write"],
    readPolicy: "chat",
  },
  "mac-calendar": {
    name: "Mac Calendar",
    vendor: "Apple",
    connector: "direct",
    description: "Connect calendars synced to this Mac. List events and manage personal events in selected calendars.",
    reviewActions: ["delete", "write"],
    readPolicy: "chat",
  },
  dropbox: {
    name: "Dropbox",
    vendor: "Dropbox",
    connector: "direct",
    description: "Find, read, save, organize and share files in Dropbox, including shared and team folders.",
    reviewActions: ["share", "delete", "write"],
    readPolicy: "chat",
  },
  "caldav-calendar": {
    name: "CalDAV",
    vendor: "Calendar server",
    connector: "direct",
    description: "Connect compatible calendar servers to list calendars and manage events.",
    reviewActions: ["invite", "delete", "write"],
    readPolicy: "chat",
  },
  "icloud-mail": {
    name: "iCloud Mail",
    vendor: "Apple",
    connector: "direct",
    description: "Connect directly via IMAP/SMTP with an Apple app-specific password.",
    reviewActions: ["send", "delete", "write"],
  },
  "proton-mail": {
    name: "Proton Mail",
    vendor: "Proton",
    connector: "direct",
    description: "Connect locally through the official Proton Mail Bridge desktop app.",
    reviewActions: ["send", "delete", "write"],
  },
  "yahoo-mail": {
    name: "Yahoo Mail",
    vendor: "Yahoo",
    connector: "direct",
    description: "Connect directly via IMAP/SMTP with a Yahoo app password.",
    reviewActions: ["send", "delete", "write"],
  },
  "google-calendar": {
    name: "Google Calendar",
    vendor: "Google",
    connector: "composio",
    description: "Check availability, book rooms and invite people to events.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
  },
  "icloud-calendar": {
    name: "iCloud Calendar",
    vendor: "Apple",
    connector: "direct",
    description: "Read and manage iCloud calendars directly over CalDAV.",
    reviewActions: ["invite", "delete", "write"],
  },
  "google-drive": {
    name: "Google Drive",
    vendor: "Google",
    connector: "composio",
    description: "Find, upload, organize and share files. Connect Docs, Sheets or Slides to edit their contents.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
  },
  "google-docs": {
    name: "Google Docs",
    vendor: "Google",
    connector: "composio",
    description: "Create and edit Google documents.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
  },
  "google-sheets": {
    name: "Google Sheets",
    vendor: "Google",
    connector: "composio",
    description: "Read and edit Google spreadsheets.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
  },
  "google-slides": {
    name: "Google Slides",
    vendor: "Google",
    connector: "composio",
    description: "Create and edit Google presentations.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
  },
  onedrive: {
    name: "OneDrive",
    vendor: "Microsoft",
    connector: "composio",
    description: "Find, upload, organize and share files in OneDrive.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
  },
  "icloud-drive": {
    name: "iCloud Drive",
    vendor: "Apple",
    connector: "direct",
    description: "Search, read and edit files in your synced iCloud Drive folder with OS sandboxing.",
    reviewActions: ["write"],
  },
  slack: {
    name: "Slack",
    vendor: "Slack",
    connector: "composio",
    description: "Search conversations, read threads, draft and send messages.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
  },
  notion: {
    name: "Notion",
    vendor: "Notion",
    connector: "composio",
    description: "Find and edit pages and database relations. Notion calculates rollups automatically.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
  },
  "google-meet": {
    name: "Google Meet",
    vendor: "Google",
    connector: "composio",
    description: "Create meeting links and find conference records, participants and transcripts.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
  },
  "microsoft-teams": {
    name: "Microsoft Teams",
    vendor: "Microsoft",
    connector: "composio",
    description: "Read chats and channels, send messages and find online meetings.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
  },
  zoom: {
    name: "Zoom",
    vendor: "Zoom",
    connector: "composio",
    description: "Find and schedule meetings and list cloud recordings.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
  },
};

const APPS: AppTemplate[] = (Object.keys(APP_SEEDS) as AppId[]).map((app) => ({ app, ...APP_SEEDS[app] }));

/** Reset to the same read policy as a new installation, including after a restart. */
export function defaultAppReadPolicy(app: AppId) {
  return APP_SEEDS[app].readPolicy ?? "allow";
}

/** Direct and hosted connectors start disconnected. */
export function seedConnections(): Connection[] {
  return APPS.map((app) => ({ ...app, state: "needs-setup" as const, access: "ask" as const, standing: [], notes: [] }));
}
