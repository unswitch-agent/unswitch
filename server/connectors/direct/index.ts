// Registers direct IMAP, SMTP, CalDAV, iCloud Drive and provider-specific integrations
// and provides connection/verification endpoints for server/routes/connections.ts.

import { DIRECT_APP_IDS, type DirectAppId, type DirectConnectInput } from "../../../shared/types.ts";
import { registerToolProvider, type ToolSpec } from "../../core/tools.ts";
import { buildCalDavCalendarTools, buildICloudCalendarTools, clearCalDavCaches, isPlainEmail, readyCalDavCalendarTools, readyICloudCalendarTools, verifyCalDavCalendarAccount, verifyICloudCalendarAccount } from "./caldav.ts";
import { buildMacCalendarTools, clearMacCalendarCaches, readyMacCalendarTools } from "./mac-calendar.ts";
import { serverSettings } from "./server-settings.ts";
import { calendarServiceForSetup } from "./caldav-discovery.ts";
import { buildDropboxTools, readyDropboxTools } from "./dropbox.ts";
import { clearDropboxCaches } from "./dropbox-tools.ts";
import { buildICloudDriveTools, probeICloudDrive, readyICloudDriveTools } from "./icloud-drive.ts";
import { buildDirectMailTools, isDirectMailApp, readyDirectMailAppTools, validateLoopbackHost, validatePort, verifyDirectMailAccount } from "./mail.ts";
import {
  clearAllDirectSecretsAsync,
  type DirectAccountSecret,
  isDirectApp,
  removeAllDirectAccountsAsync,
  removeDirectAccountAsync,
  setDirectAccountAliasAsync,
  syncDirectAccountsFromBroker,
  syncDirectConnections,
  upsertDirectSecretAsync,
} from "./store.ts";

export {
  clearAllDirectSecretsAsync,
  clearCalDavCaches, clearDropboxCaches, clearMacCalendarCaches,
  isDirectApp,
  probeICloudDrive,
  removeAllDirectAccountsAsync,
  removeDirectAccountAsync,
  setDirectAccountAliasAsync,
  syncDirectAccountsFromBroker,
  syncDirectConnections,
};

/** Validates credentials/folder live, then encrypts and saves the direct account in vault.enc. */
export async function connectDirectAccount(
  userId: string,
  app: DirectAppId,
  input: DirectConnectInput,
): Promise<{ accountId: string }> {
  if (app === "mac-calendar") throw new Error("Choose and confirm this calendar on the Mac.");
  if (app === "dropbox") throw new Error("Sign in to Dropbox from its page in Connections.");
  if (app === "icloud-drive") {
    const saved = await upsertDirectSecretAsync(userId, {
      app,
      folderPath: input.folderPath,
      alias: input.alias,
    });
    return { accountId: saved.id };
  }

  const email = typeof input.email === "string" ? input.email.trim() : "";
  const password = typeof input.password === "string" ? input.password : "";
  if (!email || !isPlainEmail(email)) {
    throw new Error("Enter a valid email address for this account.");
  }
  if (!password) {
    throw new Error(
      app === "proton-mail"
        ? "Enter the Bridge password from Proton Mail Bridge."
        : "Enter the app-specific password for this account.",
    );
  }

  const candidate: DirectAccountSecret = {
    id: "verify",
    app,
    email,
    password: password.trim(),
    ...(app === "imap-mail" || app === "caldav-calendar" ? serverSettings(app, { ...input }) : {}),
    ...(app === "proton-mail"
      ? {
          bridgeCertificate: input.bridgeCertificate,
          imapHost: validateLoopbackHost(input.imapHost, "127.0.0.1"),
          imapPort: validatePort(input.imapPort, 1143, "IMAP port"),
          smtpHost: validateLoopbackHost(input.smtpHost, "127.0.0.1"),
          smtpPort: validatePort(input.smtpPort, 1025, "SMTP port"),
        }
      : {}),
    alias: input.alias,
    connectedAt: Date.now(),
  };

  if (isDirectMailApp(app)) {
    await verifyDirectMailAccount(app, candidate);
  } else if (app === "icloud-calendar") {
    await verifyICloudCalendarAccount(candidate);
  } else if (app === "caldav-calendar") {
    candidate.caldavUrl = await calendarServiceForSetup(candidate);
    await verifyCalDavCalendarAccount(candidate);
  }

  const saved = await upsertDirectSecretAsync(userId, {
    app,
    email: candidate.email,
    password: candidate.password,
    mailProvider: candidate.mailProvider,
    calendarProvider: candidate.calendarProvider,
    calendarUsername: candidate.calendarUsername,
    caldavUrl: candidate.caldavUrl,
    imapHost: candidate.imapHost,
    bridgeCertificate: candidate.bridgeCertificate,
    imapPort: candidate.imapPort,
    smtpHost: candidate.smtpHost,
    smtpPort: candidate.smtpPort,
    alias: candidate.alias,
  });
  return { accountId: saved.id };
}

const DIRECT_TOOL_PROVIDERS = {
  "imap-mail": (userId) => readyDirectMailAppTools(userId, "imap-mail"),
  "mac-calendar": (userId) => readyMacCalendarTools(userId),
  "caldav-calendar": (userId) => readyCalDavCalendarTools(userId),
  "icloud-mail": (userId) => readyDirectMailAppTools(userId, "icloud-mail"),
  "proton-mail": (userId) => readyDirectMailAppTools(userId, "proton-mail"),
  "yahoo-mail": (userId) => readyDirectMailAppTools(userId, "yahoo-mail"),
  "icloud-calendar": (userId) => readyICloudCalendarTools(userId),
  "icloud-drive": (userId) => readyICloudDriveTools(userId),
  dropbox: (userId) => readyDropboxTools(userId),
} as const satisfies Record<DirectAppId, (userId: string) => ToolSpec[]>;

const DIRECT_STATIC_BUILDERS = {
  "imap-mail": () => buildDirectMailTools("imap-mail"),
  "mac-calendar": () => buildMacCalendarTools(),
  "caldav-calendar": () => buildCalDavCalendarTools(),
  "icloud-mail": () => buildDirectMailTools("icloud-mail"),
  "proton-mail": () => buildDirectMailTools("proton-mail"),
  "yahoo-mail": () => buildDirectMailTools("yahoo-mail"),
  "icloud-calendar": () => buildICloudCalendarTools(),
  "icloud-drive": () => buildICloudDriveTools(),
  dropbox: () => buildDropboxTools(),
} as const satisfies Record<DirectAppId, () => ToolSpec[]>;

function withDirectDefaults(spec: ToolSpec): ToolSpec {
  return {
    ...spec,
    readsPrivateData: spec.readsPrivateData ?? true,
    readsUntrustedExternal: spec.readsUntrustedExternal ?? true,
    dismissesDesktopSession: spec.dismissesDesktopSession ?? true,
  };
}

/** Returns all direct connector tool specifications with canonical default taint flags. */
export function allDirectToolSpecs(): ToolSpec[] {
  return DIRECT_APP_IDS.flatMap((app) => DIRECT_STATIC_BUILDERS[app]()).map(withDirectDefaults);
}

/** Registers all direct local connectors with the central ToolProvider registry. */
export function registerDirectConnectors(): void {
  registerToolProvider({
    id: "direct",
    tools: ({ userId }) =>
      DIRECT_APP_IDS.flatMap((app) => DIRECT_TOOL_PROVIDERS[app](userId)).map(withDirectDefaults),
  });
}
