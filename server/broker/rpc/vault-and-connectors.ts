// Broker RPC handlers for vault secret/flag lifecycle, MCP endpoint/auth storage,
// Composio MCP, direct IMAP/SMTP/CalDAV/iCloud Drive accounts, and host-pinned HTTP proxies.

import fs from "node:fs";
import path from "node:path";
import type { Duplex } from "node:stream";
import { isDirectApp, type DirectAppId } from "../../../shared/types/connections.ts";
import { encodeStoredEndpoint, resolveStoredEndpoint } from "../../connectors/mcp-endpoint.ts";
import { encodeHttpSecret } from "../../connectors/mcp-secrets.ts";
import type { EncryptedVaultStore } from "../../store/credentials.ts";
import { clearRuntimeLogs } from "../../store/private.ts";
import { VAULT_PRIVATE_FILES } from "../../store/vault-paths.ts";
import type { BrokerComposio } from "../composio.ts";
import type { BrokerTelegram } from "../telegram.ts";
import type { SignalDevice } from "../signal-device.ts";
import { SignalCli } from "../signal-cli.ts";
import type { BrokerUber } from "../uber.ts";
import { UberCliError } from "../../connectors/uber-operations.ts";
import type { BrokerOpenBudget } from "../openbudget.ts";
import { hasExplicitVerifyCredentials, type DirectAccounts } from "../direct-accounts.ts";
import { isDirectMailApp } from "../direct-mail-transport.ts";
import type { HostPermissions } from "../host-permissions.ts";
import { type BrokerHttpMcpPool, mcpServerId } from "../http-mcp.ts";
import { ALLOWED_VAULT_FLAGS } from "../protocol.ts";
import { GARMIN_SECRET_ID, type ProviderProxies } from "../provider-proxies.ts";
import type { BrokerWebPolicyOwner } from "../web-policy-owner.ts";
import type { BrokerSignedActionGate } from "./signed-actions.ts";

const SET_SECRET_ALLOWED_IDS = new Set(["anthropic", "openai", "google", "openrouter", "elevenlabs"]);
const HINT_ALLOWED_IDS = new Set([...SET_SECRET_ALLOWED_IDS, GARMIN_SECRET_ID]);
const isMcpSecretId = (id: string) =>
  id.startsWith("mcp:") || id.startsWith("mcp_env:") || id.startsWith("mcp_endpoint:");

export interface VaultAndConnectorRpcDeps {
  dataDir: string;
  vault: EncryptedVaultStore;
  httpMcp: BrokerHttpMcpPool;
  proxies: ProviderProxies;
  composio: BrokerComposio;
  telegram: BrokerTelegram;
  signalDevice: SignalDevice;
  openBudget: BrokerOpenBudget;
  uber: BrokerUber;
  direct: DirectAccounts;
  hostPermissions: HostPermissions;
  webPolicy: BrokerWebPolicyOwner;
  signedActions: BrokerSignedActionGate;
  allowUnsignedMcpForTest: boolean;
  removeDrivePermissions: (id?: string) => Promise<void>;
}

async function writeValidatedVaultSecret(vault: EncryptedVaultStore, id: string, value: string): Promise<void> {
  if (Buffer.byteLength(value, "utf8") > 16 * 1024) throw new Error("Credential value exceeds maximum allowed size.");
  const existing = await vault.read(id);
  if (!existing && (await vault.list()).length >= 128) {
    throw new Error("Credential store limit reached.");
  }
  await vault.writeSecret(id, value);
}

export async function dispatchVaultAndConnectorsRpc(
  method: string,
  params: Record<string, unknown>,
  ctx: {
    abort: AbortController;
    emitEvent: (event: unknown) => void;
    transfers: ReturnType<BrokerComposio["fileTransfers"]>;
    channel: Duplex;
    authority?: string;
    preparedId?: string;
  },
  deps: VaultAndConnectorRpcDeps,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  switch (method) {
    case "vault.status":
      return { handled: true, result: { locked: deps.vault.locked, keyring: deps.vault.keyring } };
    case "vault.hasSecret":
      return { handled: true, result: Boolean(await deps.vault.readSecret(String(params.id ?? ""))) };
    case "vault.hint": {
      const id = String(params.id ?? "").trim();
      return { handled: true, result: HINT_ALLOWED_IDS.has(id) ? (deps.vault.hint(id) ?? null) : null };
    }
    case "voice.credentialIdentity":
      return { handled: true, result: deps.vault.credentialIdentity("elevenlabs") };
    case "mcp.credentialIdentity":
      return { handled: true, result: deps.vault.credentialIdentity(`mcp:${mcpServerId(params.serverId)}`) };
    case "voice.beginKeySetup":
      return { handled: true, result: deps.vault.beginEnrollment("elevenlabs") };
    case "vault.setSecret": {
      const id = String(params.id ?? "").trim();
      const value = typeof params.value === "string" ? params.value : "";
      if (!/^[a-z0-9:_-]{1,80}$/i.test(id) || ["__proto__", "prototype", "constructor"].includes(id)) {
        throw new Error("Invalid credential identifier.");
      }
      if (!value) throw new Error("Missing secret id or value.");
      if (Buffer.byteLength(value, "utf8") > 16 * 1024) throw new Error("Credential value exceeds maximum allowed size.");
      if (isMcpSecretId(id)) throw new Error("MCP server secrets are saved with their address, not through this call.");
      if (id === GARMIN_SECRET_ID || id === "garmin") throw new Error("Garmin keys are saved with their region through http.garmin.");
      if (!SET_SECRET_ALLOWED_IDS.has(id)) throw new Error("Invalid credential identifier.");
      const result = await deps.vault.withEnrollment(
        id,
        async () => {
          if ((await deps.vault.read(id))?.type === "oauth") {
            throw new Error("Remove the existing browser sign-in before saving an API key.");
          }
          await writeValidatedVaultSecret(deps.vault, id, value);
          return { ok: true, hint: deps.vault.hint(id) };
        },
        typeof params.enrollment === "string" ? params.enrollment : undefined,
      );
      return { handled: true, result };
    }
    case "vault.deleteSecret": {
      const id = String(params.id ?? "").trim();
      if (id === GARMIN_SECRET_ID || id === "garmin") {
        await deps.proxies.clearGarmin();
      } else if (id) {
        const evicted =
          id.startsWith("mcp:") || id.startsWith("mcp_endpoint:") ? deps.httpMcp.detach(id.slice(id.indexOf(":") + 1)) : [];
        try {
          await deps.vault.delete(id);
        } finally {
          await Promise.all(evicted.map((client) => client.close().catch(() => undefined)));
        }
      }
      return { handled: true, result: { ok: true } };
    }
    case "mcp.saveEndpoint": {
      const id = mcpServerId(params.serverId);
      const existingRaw = await deps.vault.readSecret(`mcp_endpoint:${id}`);
      const encoded = encodeStoredEndpoint(String(params.url ?? ""), existingRaw);
      if (!deps.allowUnsignedMcpForTest) {
        const enrollToken = typeof params.enrollToken === "string" ? params.enrollToken : "";
        if (!deps.signedActions.consumeMcpEnrollment(enrollToken, ctx.channel, encoded.canonicalUrl)) {
          throw new Error("Enrolling an MCP endpoint requires a signed browser request.");
        }
      }
      await writeValidatedVaultSecret(deps.vault, `mcp_endpoint:${id}`, encoded.encoded);
      return { handled: true, result: { endpointKey: encoded.endpointKey, privateEndpoint: encoded.privateEndpoint } };
    }
    case "mcp.setHttpAuth": {
      const serverId = mcpServerId(params.serverId);
      const token = typeof params.token === "string" ? params.token : "";
      if (/[\r\n\0]/.test(token)) throw new Error("Invalid authentication token.");
      const evicted = deps.httpMcp.detach(serverId);
      try {
        if (!token) {
          await deps.vault.delete(`mcp:${serverId}`);
          return { handled: true, result: { hasAuth: false } };
        }
        await writeValidatedVaultSecret(
          deps.vault,
          `mcp:${serverId}`,
          encodeHttpSecret(await resolveStoredEndpoint(deps.vault, serverId, String(params.url ?? ""), params.endpointKey), token),
        );
        return { handled: true, result: { hasAuth: true } };
      } finally {
        await Promise.all(evicted.map((client) => client.close().catch(() => undefined)));
      }
    }
    case "vault.clearAll": {
      deps.direct.cancelEnrollments();
      const evicted = deps.httpMcp.detach();
      deps.proxies.clear();
      deps.telegram.close();
      deps.uber.close();
      try {
        await deps.signalDevice.disconnect();
        await deps.vault.forgetCredentials();
        for (const name of VAULT_PRIVATE_FILES) {
          try {
            fs.rmSync(path.join(deps.dataDir, name), { force: true });
          } catch {
            // Best-effort cleanup of stray top-level vault copies.
          }
        }
      } finally {
        await Promise.all([
          deps.composio.close().catch(() => undefined),
          deps.openBudget.close().catch(() => undefined),
          ...evicted.map((client) => client.close().catch(() => undefined)),
        ]);
      }
      return { handled: true, result: { ok: true } };
    }
    case "vault.getFlag": {
      const key = String(params.key ?? "");
      if (!ALLOWED_VAULT_FLAGS.has(key)) throw new Error(`Flag "${key}" is not allowed.`);
      return { handled: true, result: deps.vault.readBlob(key) ?? null };
    }
    case "vault.setFlag": {
      const key = String(params.key ?? "");
      if (!ALLOWED_VAULT_FLAGS.has(key)) throw new Error(`Flag "${key}" is not allowed.`);
      if (params.value === null || params.value === undefined) deps.vault.eraseBlobs([key]);
      else if (key === "claude-code:linked") {
        if (typeof params.value !== "boolean") throw new Error(`Flag "${key}" must be a boolean.`);
        deps.vault.writeBlob(key, params.value);
      } else {
        throw new Error(`Flag "${key}" is not allowed.`);
      }
      return { handled: true, result: { ok: true } };
    }
    case "vault.resetDeviceId":
      deps.vault.eraseBlobs(["runtime:device-id"]);
      return { handled: true, result: { ok: true } };
    case "logs.clear":
      return { handled: true, result: { ok: true, cleared: clearRuntimeLogs() } };

    case "composio.status":
      return { handled: true, result: await deps.composio.composioStatus() };
    case "composio.listTools":
      return { handled: true, result: await deps.composio.composioListTools(ctx.abort.signal) };
    case "composio.transferBegin":
      return { handled: true, result: ctx.transfers.begin(params.plan, params.session, params.chunks) };
    case "composio.transferStep":
      return { handled: true, result: await ctx.transfers.advance(params, ctx.abort.signal) };
    case "composio.transferClose":
      await ctx.transfers.close(String(params.id));
      return { handled: true, result: true };
    case "composio.readAttachment":
      return { handled: true, result: await deps.composio.readAttachment(params, ctx.abort.signal) };
    case "composio.callTool":
      return {
        handled: true,
        result: await deps.composio.composioCallTool(
          String(params.name ?? ""),
          (params.args as Record<string, unknown>) ?? {},
          ctx.abort.signal,
        ),
      };
    case "composio.renew":
      return { handled: true, result: await deps.composio.composioRenew() };
    case "composio.startSignIn":
      return { handled: true, result: await deps.composio.composioStartSignIn(ctx.emitEvent, ctx.abort.signal) };
    case "composio.signOut":
      return { handled: true, result: await deps.composio.composioSignOut() };

    case "signal.status":
      return { handled: true, result: deps.signalDevice.status() };
    case "signal.link":
      return { handled: true, result: await deps.signalDevice.link(ctx.emitEvent, ctx.abort.signal) };
    case "signal.resume":
      return { handled: true, result: await deps.signalDevice.resume(params.enrollment, params.accountId, ctx.abort.signal) };
    case "signal.disconnect":
      return { handled: true, result: await deps.signalDevice.disconnect() };
    case "http.signalAccounts":
      return { handled: true, result: await new SignalCli(deps.dataDir).discover(ctx.abort.signal) };
    case "http.signalRead":
      return { handled: true, result: params.enrollment === undefined
        ? await new SignalCli(deps.dataDir).read(params, ctx.abort.signal)
        : await deps.signalDevice.read(params, ctx.abort.signal) };

    case "telegram.status":
      return { handled: true, result: deps.telegram.status() };
    case "telegram.start":
      return { handled: true, result: await deps.telegram.start(params.token, ctx.abort.signal) };
    case "telegram.pair":
      return { handled: true, result: await deps.telegram.pair(params.attempt, ctx.abort.signal) };
    case "telegram.poll":
      return { handled: true, result: await deps.telegram.poll(params.enrollment, params.readSince, ctx.abort.signal) };
    case "telegram.reply":
      return { handled: true, result: await deps.telegram.reply(params.enrollment, params.ticket, params.text, ctx.abort.signal, params.notice, params.locale) };
    case "telegram.disconnect":
      return { handled: true, result: deps.telegram.disconnect() };

    case "uber.status":
      return { handled: true, result: deps.uber.status() };
    case "uber.disconnect":
      return { handled: true, result: deps.uber.disconnect() };
    case "uber.prepare":
    case "uber.signIn":
    case "uber.call":
      try {
        if (method === "uber.prepare") {
          const result = await deps.uber.prepare(ctx.abort.signal, percent => ctx.emitEvent({ percent }));
          return { handled: true, result };
        }
        if (method === "uber.signIn") {
          return { handled: true, result: await deps.uber.signIn(params.token, ctx.channel, ctx.abort.signal) };
        }
        return { handled: true, result: await deps.uber.call(params, ctx.abort.signal) };
      } catch (error) {
        throw error instanceof UberCliError ? error : new UberCliError("failed");
      }
    case "openbudget.status":
      return { handled: true, result: deps.openBudget.status() };
    case "openbudget.start":
      return { handled: true, result: await deps.openBudget.start(ctx.emitEvent, ctx.abort.signal) };
    case "openbudget.disconnect":
      return { handled: true, result: await deps.openBudget.disconnect() };
    case "openbudget.callTool":
      if (typeof params.name !== "string" || typeof params.enrollment !== "string" ||
          !params.args || typeof params.args !== "object" || Array.isArray(params.args)) throw new Error("Invalid OpenBudget request.");
      return { handled: true, result: await deps.openBudget.callTool(
        params.name, params.args as Record<string, unknown>, ctx.abort.signal, params.enrollment,
      ) };

    case "direct.listAccounts": {
      if (deps.vault.locked) throw new Error("The credential vault is locked.");
      const appRaw = params.app !== undefined && params.app !== null && params.app !== "" ? String(params.app) : undefined;
      if (appRaw !== undefined && !isDirectApp(appRaw)) throw new Error(`Unsupported direct app: ${appRaw}`);
      return { handled: true, result: deps.direct.directListPublicAccounts(appRaw as DirectAppId | undefined) };
    }
    case "direct.upsertAccount": {
      const app = String(params.app ?? "");
      if (!isDirectApp(app)) throw new Error(`Unsupported direct app: ${app || "(empty)"}`);
      const save = (account: Record<string, unknown>) => {
        const saved = deps.direct.directUpsertAccount({ ...account, app });
        deps.webPolicy.protectInstalled([app]);
        return saved;
      };
      if (app !== "icloud-drive") return { handled: true, result: save(params) };
      const { verifyICloudDriveFolder } = await import("../../connectors/direct/icloud-drive-probe.ts");
      const folder = verifyICloudDriveFolder(typeof params.folderPath === "string" ? params.folderPath : undefined);
      const requestedMode = params.folderMode === "write" ? "write" : "read";
      const result = await deps.hostPermissions.enrollDrive(folder, requestedMode, confirmed => save({ ...params, folderPath: confirmed }));
      return { handled: true, result };
    }
    case "direct.removeAccount": {
      const app = String(params.app ?? "");
      if (!isDirectApp(app)) throw new Error(`Unsupported direct app: ${app || "(empty)"}`);
      if (deps.vault.locked) throw new Error("The credential vault is locked.");
      if (app === "icloud-drive") await deps.removeDrivePermissions(String(params.accountId));
      return { handled: true, result: { removed: deps.direct.directRemoveAccount(app, String(params.accountId ?? "")) } };
    }
    case "direct.removeAll": {
      const app = String(params.app ?? "");
      if (!isDirectApp(app)) throw new Error(`Unsupported direct app: ${app || "(empty)"}`);
      if (deps.vault.locked) throw new Error("The credential vault is locked.");
      if (app === "icloud-drive") {
        const uninstallToken = typeof params.uninstallToken === "string" ? params.uninstallToken : "";
        const validUninstall = deps.signedActions.consumeDriveUninstall(uninstallToken);
        await deps.removeDrivePermissions();
        const removed = deps.direct.directRemoveAllAccounts(app);
        if (validUninstall) {
          deps.webPolicy.unprotectInstalled("icloud-drive");
          return { handled: true, result: { ok: true, removed, webCommit: deps.webPolicy.committedWebState() } };
        }
        return { handled: true, result: { ok: true, removed } };
      }
      return { handled: true, result: { ok: true, removed: deps.direct.directRemoveAllAccounts(app) } };
    }
    case "direct.setAlias": {
      const app = String(params.app ?? "");
      if (!isDirectApp(app)) throw new Error(`Unsupported direct app: ${app || "(empty)"}`);
      return {
        handled: true,
        result: { updated: deps.direct.directSetAlias(app, String(params.accountId ?? ""), String(params.alias ?? "")) },
      };
    }
    case "direct.clearAll":
      await deps.removeDrivePermissions();
      await deps.direct.clear();
      return { handled: true, result: { ok: true } };
    case "direct.macCalendarAvailable":
      return { handled: true, result: { available: !deps.vault.locked && deps.direct.macCalendar.available() } };
    case "direct.macCalendars":
      if (deps.vault.locked) throw new Error("The credential vault is locked.");
      return { handled: true, result: await deps.direct.macCalendar.calendars(ctx.abort.signal) };
    case "direct.macCalendarVerify":
      if (deps.vault.locked) throw new Error("The credential vault is locked.");
      return { handled: true, result: await deps.direct.macCalendar.verify(params.id, ctx.abort.signal) };
    case "direct.macCalendarActivate":
      if (deps.vault.locked) throw new Error("The credential vault is locked.");
      return { handled: true, result: deps.direct.finishMacCalendar(params.token, params.alias,
        () => deps.webPolicy.protectInstalled(["mac-calendar"])) };
    case "direct.macCalendarOp":
      return { handled: true, result: await deps.direct.withAccount("mac-calendar", params, ctx,
        () => deps.direct.directMacCalendarOp(params, ctx.abort.signal)) };
    case "direct.googleCalendarAvailable":
      return { handled: true, result: { available: !deps.vault.locked && deps.direct.googleCalendar.available() } };
    case "direct.googleCalendarBegin":
      if (deps.vault.locked) throw new Error("The credential vault is locked.");
      return { handled: true, result: await deps.direct.beginGoogleCalendar(params, ctx.emitEvent, ctx.abort.signal) };
    case "direct.googleCalendarActivate":
      return { handled: true, result: deps.direct.finishGoogleCalendar(params.id, () => deps.webPolicy.protectInstalled(["caldav-calendar"])) };
    case "direct.googleCalendarCancel":
      deps.direct.googleCalendar.cancel();
      return { handled: true, result: { ok: true } };
    case "direct.microsoftAvailable":
      return { handled: true, result: { available: !deps.vault.locked && deps.direct.microsoft.available() } };
    case "direct.microsoftBegin":
      if (deps.vault.locked) throw new Error("The credential vault is locked.");
      return { handled: true, result: await deps.direct.microsoft.begin(params, ctx.emitEvent, ctx.abort.signal,
        (secret, signal) => deps.direct.verifyTransport(secret, signal)) };
    case "direct.microsoftActivate": {
      return { handled: true, result: deps.direct.finishMicrosoft(params.id, () => deps.webPolicy.protectInstalled(["imap-mail"])) };
    }
    case "direct.microsoftCancel":
      deps.direct.microsoft.cancel();
      return { handled: true, result: { ok: true } };
    case "direct.verifyMail": {
      const app = String(params.app ?? "");
      if (!isDirectMailApp(app)) throw new Error(`Unsupported mail app: ${app || "(empty)"}`);
      return { handled: true, result: await deps.direct.directVerifyMail({ ...params, app }, ctx.abort.signal) };
    }
    case "direct.mailOp": {
      const app = String(params.app ?? "");
      if (!isDirectMailApp(app)) throw new Error(`Unsupported mail app: ${app || "(empty)"}`);
      return {
        handled: true,
        result: await deps.direct.withAccount(app, params, ctx, () => deps.direct.directMailOp({ ...params, app }, ctx.abort.signal)),
      };
    }
    case "direct.discoverCalDav": {
      if (typeof params.url !== "string" || Object.keys(params).length !== 1) {
        throw new Error("Calendar discovery takes only a server address.");
      }
      return { handled: true, result: await deps.direct.discoverCalDav(params.url, ctx.abort.signal) };
    }
    case "direct.caldavOp": {
      if (params.verifyCredentials !== undefined && !hasExplicitVerifyCredentials(params.verifyCredentials)) {
        throw new Error("iCloud calendar verification requires explicit email and app-specific password.");
      }
      const send = () => deps.direct.directCaldavOp(params, ctx.abort.signal);
      return {
        handled: true,
        result: await (hasExplicitVerifyCredentials(params.verifyCredentials)
          ? send()
          : deps.direct.withAccount(params.app === "caldav-calendar" ? "caldav-calendar" : "icloud-calendar", params, ctx, send)),
      };
    }

    case "http.garmin":
      return { handled: true, result: await deps.proxies.handleGarminProxy(params, ctx.abort.signal) };
    case "http.oura":
      return { handled: true, result: await deps.proxies.handleOuraProxy(params, ctx.abort.signal) };
    case "http.elevenlabs":
      return { handled: true, result: await deps.proxies.handleElevenLabsProxy(params, ctx.emitEvent, ctx.abort.signal) };
    case "mcpHttp.op":
      return { handled: true, result: await deps.httpMcp.handleOp(params, ctx.abort.signal) };

    default:
      return { handled: false };
  }
}
