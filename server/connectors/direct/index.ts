// Direct local connectors registry: wires iCloud Mail, iCloud Calendar, iCloud Drive,
// Proton Mail (via local Bridge), and Yahoo Mail into the central ToolProvider registry
// and provides connection/verification endpoints for server/routes/connections.ts.

import { DIRECT_APP_IDS, type DirectAppId, type DirectConnectInput } from "../../../shared/types.ts";
import { registerToolProvider, type ToolSpec } from "../../core/tools.ts";
import { clearCalDavCaches, isPlainEmail, readyICloudCalendarTools, verifyICloudCalendarAccount } from "./caldav.ts";
import { probeICloudDrive, readyICloudDriveTools } from "./icloud-drive.ts";
import { isDirectMailApp, readyDirectMailAppTools, validateLoopbackHost, validatePort, verifyDirectMailAccount } from "./mail.ts";
import {
  clearAllDirectSecretsAsync,
  type DirectAccountSecret,
  isDirectApp,
  listDirectSecrets,
  removeAllDirectAccountsAsync,
  removeDirectAccountAsync,
  setDirectAccountAliasAsync,
  syncDirectAccountsFromBroker,
  syncDirectConnections,
  upsertDirectSecretAsync,
} from "./store.ts";

export {
  clearAllDirectSecretsAsync,
  clearCalDavCaches,
  isDirectApp,
  listDirectSecrets,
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
  if (app === "icloud-drive") {
    const saved = await upsertDirectSecretAsync(userId, {
      app,
      folderPath: input.folderPath,
      alias: input.alias,
    });
    return { accountId: saved.id };
  }

  const email = typeof input.email === "string" ? input.email.trim() : "";
  const password = typeof input.password === "string" ? input.password.trim() : "";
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
    password,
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
  }

  const saved = await upsertDirectSecretAsync(userId, {
    app,
    email: candidate.email,
    password: candidate.password,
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
  "icloud-mail": (userId) => readyDirectMailAppTools(userId, "icloud-mail"),
  "proton-mail": (userId) => readyDirectMailAppTools(userId, "proton-mail"),
  "yahoo-mail": (userId) => readyDirectMailAppTools(userId, "yahoo-mail"),
  "icloud-calendar": (userId) => readyICloudCalendarTools(userId),
  "icloud-drive": (userId) => readyICloudDriveTools(userId),
} as const satisfies Record<DirectAppId, (userId: string) => ToolSpec[]>;

/** Registers all direct local connectors with the central ToolProvider registry. */
export function registerDirectConnectors(): void {
  registerToolProvider({
    id: "direct",
    tools: ({ userId }) =>
      DIRECT_APP_IDS.flatMap((app) => DIRECT_TOOL_PROVIDERS[app](userId)).map((spec) => ({
        ...spec,
        readsPrivateData: spec.readsPrivateData ?? true,
        readsUntrustedExternal: spec.readsUntrustedExternal ?? true,
        dismissesDesktopSession: spec.dismissesDesktopSession ?? true,
      })),
  });
}
