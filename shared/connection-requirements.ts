import { APP_IDS, type AppId, type Connection } from "./types/connections.ts";

/**
 * Setup and extension requirements use the same provider lists. Outlook covers both email and calendar.
 * The first one is what setup recommends: free, and nothing between this computer and the account.
 */
export const CONNECTION_GROUPS = {
  email: ["imap-mail", "icloud-mail", "proton-mail", "yahoo-mail", "gmail", "outlook"],
  calendar: ["mac-calendar", "caldav-calendar", "icloud-calendar", "google-calendar", "outlook"],
  drive: ["google-drive", "onedrive", "icloud-drive", "dropbox"],
} as const satisfies Record<string, readonly AppId[]>;

type ConnectionGroup = keyof typeof CONNECTION_GROUPS;
export type ConnectionRequirement = AppId | ConnectionGroup;

export function isConnectionGroup(value: string): value is ConnectionGroup {
  return Object.hasOwn(CONNECTION_GROUPS, value);
}

const apps = new Set<string>(APP_IDS);

export function isConnectionRequirement(value: string): value is ConnectionRequirement {
  return apps.has(value) || isConnectionGroup(value);
}

export function requirementApps(requirement: ConnectionRequirement): readonly AppId[] {
  return isConnectionGroup(requirement) ? CONNECTION_GROUPS[requirement] : [requirement];
}

/** Each requirement needs one ready provider. Keep all matches for display and per-app scheduling checks. */
export function resolveRequirement(requirement: ConnectionRequirement, connections: readonly Connection[]) {
  const choices = requirementApps(requirement)
    .map(app => connections.find(c => c.app === app))
    .filter(c => c !== undefined);
  const ready = choices.filter(c => c.state === "ready" && !c.userDisabled && !c.uninstalled);
  return { requirement, choices, ready };
}
