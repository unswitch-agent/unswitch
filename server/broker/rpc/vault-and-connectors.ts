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
import { removeSealedLogs } from "../../store/profile-cleanup.ts";
import { VAULT_PRIVATE_FILES } from "../../store/vault-paths.ts";
import type { BrokerComposio } from "../composio.ts";
import type { BrokerTelegram } from "../telegram.ts";
import { BrokerSlackChannel } from "../slack-channel.ts";
import type { BrokerOpenBudget } from "../openbudget.ts";
import type { BrokerShop } from "../shop.ts";
import type { BrokerTelebee } from "../telebee.ts";
import { calendarHeaders, hasExplicitVerifyCredentials, type DirectAccounts } from "../direct-accounts.ts";
import { isDirectMailApp } from "../direct-mail-transport.ts";
import type { HostPermissions } from "../host-permissions.ts";
import { type BrokerHttpMcpPool, mcpServerId } from "../http-mcp.ts";
import { ALLOWED_VAULT_FLAGS } from "../protocol.ts";
import { GARMIN_SECRET_ID, type ProviderProxies } from "../provider-proxies.ts";
import { composioGrantIdentity } from "../read-scopes.ts";
import type { BrokerWebPolicyOwner } from "../web-policy-owner.ts";
import type { BrokerSignedActionGate } from "./signed-actions.ts";

const SET_SECRET_ALLOWED_IDS = new Set(["anthropic", "openai", "google", "openrouter", "elevenlabs"]);
const HINT_ALLOWED_IDS = new Set([...SET_SECRET_ALLOWED_IDS, GARMIN_SECRET_ID]);
const isMcpSecretId = (id: string) =>
  id.startsWith("mcp:") || id.startsWith("mcp_env:") || id.startsWith("mcp_endpoint:");

const slackChannels = new WeakMap<EncryptedVaultStore, BrokerSlackChannel>();
function slackChannelFor(deps: VaultAndConnectorRpcDeps): BrokerSlackChannel {
  let ch = slackChannels.get(deps.vault);
  if (!ch) {
    ch = new BrokerSlackChannel(deps.vault, deps.dataDir);
    slackChannels.set(deps.vault, ch);
  }
  return ch;
}

export interface VaultAndConnectorRpcDeps {
  dataDir: string;
  vault: EncryptedVaultStore;
  httpMcp: BrokerHttpMcpPool;
  proxies: ProviderProxies;
  composio: BrokerComposio;
  telegram: BrokerTelegram;
  openBudget: BrokerOpenBudget;
  shop: BrokerShop;
  telebee: BrokerTelebee;
  direct: DirectAccounts;
  hostPermissions: HostPermissions;
  webPolicy: BrokerWebPolicyOwner;
  signedActions: BrokerSignedActionGate;
  transactions: import("../transaction.ts").TransactionReview;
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
    replyReview?: (target: unknown, text: string) => Promise<void>;
    ask: (prompt: unknown, signal: AbortSignal) => Promise<string>;
  },
  deps: VaultAndConnectorRpcDeps,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  const grants = deps.transactions.grants;
  if (method === "vault.clearAll" || method === "direct.clearAll" || method === "direct.removeAll") {
    await deps.transactions.confirm("Remove stored credentials", { operation: method, app: params.app }, ctx.abort.signal, grants.unattended);
    // Do not make credential erasure depend on an unrelated vault write.
    grants.invalidate();
    deps.transactions.events.clear();
  }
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
    case "voice.speechAllowed":
      return { handled: true, result: deps.transactions.speechAllowed() };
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
      try {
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
          deps.telebee.close().catch(() => undefined),
          ...evicted.map((client) => client.close().catch(() => undefined)),
        ]);
        deps.shop.close();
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
      try {
        return { handled: true, result: { ok: true, cleared: clearRuntimeLogs() } };
      } finally {
        removeSealedLogs(deps.dataDir);
      }

    case "composio.status":
      return { handled: true, result: await deps.composio.composioStatus() };
    case "composio.listTools":
      return { handled: true, result: await deps.composio.composioListTools(ctx.abort.signal) };
    case "composio.transferBegin": {
      const scope = grants.binding();
      return { handled: true, result: ctx.transfers.begin(params.plan, params.session, params.chunks, () => {
        if (scope !== grants.binding()) throw new Error("File transfer permission changed.");
      }) };
    }
    case "composio.transferStep":
      return { handled: true, result: await ctx.transfers.advance(params, ctx.abort.signal) };
    case "composio.transferClose":
      await ctx.transfers.close(String(params.id));
      return { handled: true, result: true };
    case "composio.readAttachment":
      return { handled: true, result: await deps.composio.readAttachment(params, ctx.abort.signal) };
    case "composio.callTool": {
      const name = String(params.name ?? ""), args = (params.args as Record<string, unknown>) ?? {}, { names } = deps.transactions.events;
      if (name === "COMPOSIO_MANAGE_CONNECTIONS") names.clear();
      try {
        const result = await deps.composio.composioCallTool(name, args, ctx.abort.signal);
        names.seen(composioGrantIdentity(deps.vault), name, args, result.structured);
        return { handled: true, result };
      } finally {
        // The provider can change a default account even if its response is lost.
        if (name === "COMPOSIO_MANAGE_CONNECTIONS") grants.revoke("Composio", { keepPages: true });
      }
    }
    case "composio.renew":
      return { handled: true, result: await deps.composio.composioRenew() };
    case "composio.startSignIn":
      return { handled: true, result: await deps.composio.composioStartSignIn(ctx.emitEvent, ctx.abort.signal, params.remote === true ? ctx.ask : undefined) };
    case "composio.signOut":
      return { handled: true, result: await deps.composio.composioSignOut() };

    case "telegram.status":
      return { handled: true, result: deps.telegram.status() };
    case "telegram.start":
      return { handled: true, result: await deps.telegram.start(params.token, ctx.abort.signal) };
    case "telegram.pair":
      return { handled: true, result: await deps.telegram.pair(params.attempt, ctx.abort.signal) };
    case "telegram.poll":
      return { handled: true, result: await deps.telegram.poll(params.enrollment, params.readSince, ctx.abort.signal) };
    case "telegram.reply":
      if (!ctx.replyReview) throw new Error("Missing Telegram host review.");
      return { handled: true, result: await deps.telegram.reply(params.enrollment, params.ticket, params.text, ctx.abort.signal, params.notice, params.locale, ctx.replyReview) };
    case "telegram.disconnect":
      return { handled: true, result: deps.telegram.disconnect() };

    case "slackChannel.resume":
      return { handled: true, result: slackChannelFor(deps).resume() };
    case "slackChannel.status":
      return { handled: true, result: slackChannelFor(deps).status() };
    case "slackChannel.enroll":
      return { handled: true, result: await slackChannelFor(deps).enroll(params, ctx.abort.signal) };
    case "slackChannel.poll":
      return { handled: true, result: await slackChannelFor(deps).pollConnected(params.enrollment, ctx.abort.signal) };
    case "slackChannel.reply":
      if (!ctx.replyReview) throw new Error("Missing Slack host review.");
      return {
        handled: true,
        result: await slackChannelFor(deps).reply(
          params.enrollment,
          params.ticket,
          params.text,
          ctx.abort.signal,
          params.notice as Parameters<BrokerSlackChannel["reply"]>[4],
          params.locale as Parameters<BrokerSlackChannel["reply"]>[5],
          ctx.replyReview,
        ),
      };
    case "slackChannel.disconnect":
      return { handled: true, result: slackChannelFor(deps).disconnect() };

    case "openbudget.status":
      return { handled: true, result: deps.openBudget.status() };
    case "openbudget.start":
      return { handled: true, result: await deps.openBudget.start(ctx.emitEvent, ctx.abort.signal) };
    case "openbudget.disconnect": {
      const result = await deps.openBudget.disconnect();
      grants.revoke("OpenBudget");
      return { handled: true, result };
    }
    case "openbudget.callTool":
      if (typeof params.name !== "string" || typeof params.enrollment !== "string" ||
          !params.args || typeof params.args !== "object" || Array.isArray(params.args)) throw new Error("Invalid OpenBudget request.");
      return { handled: true, result: await deps.openBudget.callTool(
        params.name, params.args as Record<string, unknown>, ctx.abort.signal, params.enrollment,
      ) };
    case "shop.callTool":
      if (typeof params.name !== "string" ||
          !params.args || typeof params.args !== "object" || Array.isArray(params.args)) throw new Error("Invalid Shop request.");
      return { handled: true, result: await deps.shop.callTool(
        params.name, params.args as Record<string, unknown>, ctx.abort.signal,
      ) };

    case "telebee.status":
      return { handled: true, result: deps.telebee.status() };
    case "telebee.start":
      return { handled: true, result: await deps.telebee.start(ctx.emitEvent, ctx.abort.signal) };
    case "telebee.saveApiKey":
      return { handled: true, result: await deps.telebee.saveApiKey(params.apiKey, ctx.abort.signal) };
    case "telebee.disconnect": {
      const result = await deps.telebee.disconnect();
      deps.transactions.clearTelebeeSettings();
      grants.revoke("Telebee");
      return { handled: true, result };
    }
    case "telebee.callTool":
      if (typeof params.name !== "string" || typeof params.enrollment !== "string" ||
          !params.args || typeof params.args !== "object" || Array.isArray(params.args)) throw new Error("Invalid Telebee request.");
      return { handled: true, result: await deps.telebee.callTool(
        params.name, params.args as Record<string, unknown>, ctx.abort.signal, params.enrollment,
      ) };
    case "telebee.pollInbound":
      return { handled: true, result: await deps.telebee.pollInbound(params.enrollment, ctx.abort.signal) };
    case "telebee.trackInbound":
      return { handled: true, result: await deps.telebee.trackInbound(params.enrollment, params.callId, ctx.abort.signal) };
    case "telebee.replyLookup":
      if (!ctx.replyReview) throw new Error("Missing Telebee host review.");
      return { handled: true, result: await deps.telebee.replyLookup(
        params.enrollment, params.ticket, params.text, ctx.abort.signal, ctx.replyReview,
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
        async () => {
          const answer = await deps.direct.directMacCalendarOp(params, ctx.abort.signal);
          deps.transactions.events.seen(params, answer);
          return answer;
        }) };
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
    case "direct.dropboxAvailable":
      return { handled: true, result: { available: !deps.vault.locked && deps.direct.dropbox.available() } };
    case "direct.dropboxBegin":
      if (deps.vault.locked) throw new Error("The credential vault is locked.");
      return { handled: true, result: await deps.direct.dropbox.begin(params, ctx.emitEvent, ctx.abort.signal) };
    case "direct.dropboxCode":
      return { handled: true, result: { accepted: await deps.direct.dropbox.enterCode(params.code) } };
    case "direct.dropboxActivate":
      return { handled: true, result: deps.direct.finishDropbox(params.id, () => deps.webPolicy.protectInstalled(["dropbox"])) };
    case "direct.dropboxCancel":
      deps.direct.dropbox.cancel();
      return { handled: true, result: { ok: true } };
    case "direct.dropboxOp":
      return { handled: true, result: await deps.direct.withAccount("dropbox", params, ctx,
        () => deps.direct.directDropboxOp(params, ctx.abort.signal)) };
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
    case "direct.submissionAccepted":
      return { handled: true, result: deps.direct.submissionAccepted(params.accountId, params.effectId) };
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
      const app = params.app === "caldav-calendar" ? "caldav-calendar" : "icloud-calendar";
      const send = async () => {
        const answer = await deps.direct.directCaldavOp(params, ctx.abort.signal);
        const request = { ...params, app, headers: calendarHeaders(params) };
        if (params.method === "GET") deps.transactions.pages.seen({ ...params, headers: request.headers }, answer);
        if (!hasExplicitVerifyCredentials(params.verifyCredentials)) deps.transactions.events.seen(request, answer);
        return answer;
      };
      return {
        handled: true,
        result: await (hasExplicitVerifyCredentials(params.verifyCredentials)
          ? send()
          : deps.direct.withAccount(app, params, ctx, send)),
      };
    }

    case "http.garmin":
    case "http.oura": {
      const result = method === "http.garmin" ? await deps.proxies.handleGarminProxy(params, ctx.abort.signal)
        : await deps.proxies.handleOuraProxy(params, ctx.abort.signal);
      if (["disconnect", "clearCredentials", "reset"].includes(String(params.action))) grants.revoke(method);
      return { handled: true, result };
    }
    case "http.elevenlabs":
      return { handled: true, result: await deps.proxies.handleElevenLabsProxy(params, ctx.emitEvent, ctx.abort.signal) };
    case "mcpHttp.op":
      return { handled: true, result: await deps.httpMcp.handleOp(params, ctx.abort.signal) };

    default:
      return { handled: false };
  }
}
