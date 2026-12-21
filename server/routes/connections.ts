import { message } from "../../shared/messages.ts";
import {
  canWidenConnectionPolicy,
  commitConnectionPolicy,
  commitConnectionWithdrawal,
  installConnection,
  isPolicyIncrease,
  setConnectionEnabled,
} from "../connectors/connection-permissions.ts";
import {
  clearPendingRevocation,
  commitWithHostApproval,
  PermissionSaveError,
  recordFailedRevocation,
  retryPendingRevocation,
} from "../store/permission-commit.ts";
import { isAttachmentStorageApp, verifiedStorageAccount } from "../../shared/attachment-storage.ts";
import type { OtherApp } from "../../shared/types.ts";
import { listChatReadGrants, listOtherAppChatGrants, revokeChatReadGrant, revokeOtherAppChatGrant } from "../connectors/read-policy.ts";
import { getBrokerClient } from "../broker/client.ts";
import { sensitiveChanges, supportedChanges, validSensitiveScope, type SensitiveChange } from "../../shared/sensitive-changes.ts";
import { liveStandingGrants, sameStandingGrant, standingGrant } from "../../shared/standing-grants.ts";
import { Hono } from "hono";
import { isMailProvider } from "../../shared/direct-servers.ts";
import { isCalendarProvider } from "../../shared/calendar-providers.ts";
import { withConnectionLock } from "./direct-sign-in.ts";
import { macCalendarRoutes } from "./mac-calendar.ts";
import { googleCalendar } from "./google-calendar.ts";
import { microsoftMail } from "./microsoft-mail.ts";
import {
  DISCLOSURE_POLICIES,
  HEALTH_READ_POLICIES,
  isBuiltInConnector,
  READ_POLICIES,
  SCHEDULED_HEALTH_POLICIES,
  type AppId,
  type Connection,
  type DirectConnectInput,
  type DisclosurePolicy,
  type HealthProvider,
  type HealthReadPolicy,
  type ReadPolicy,
  type ScheduledHealthPolicy,
} from "../../shared/types.ts";
import { removeOtherApp, setOtherApp } from "../connectors/access.ts";
import {
  checkOtherAppStatus,
  checkOtherAppStatuses,
  clearConnections,
  clearObservedOtherAppStatus,
  connectSignedIn,
  disconnectComposioHint,
  setAccountAlias,
  signOutConnect,
  startConnectApp,
  startConnectOtherApp,
  syncConnect,
} from "../connectors/composio/index.ts";
import { lookupComposioApp } from "../connectors/composio/lookup.ts";
import { isBuiltInToolkit, validToolkit } from "../connectors/composio/toolkits.ts";
import {
  connectDirectAccount,
  isDirectApp,
  probeICloudDrive,
  removeAllDirectAccountsAsync,
  removeDirectAccountAsync,
  setDirectAccountAliasAsync,
  syncDirectAccountsFromBroker,
  syncDirectConnections,
} from "../connectors/direct/index.ts";
import { hasActiveExtension, publishExtensions } from "../core/plugins.ts";
import { canScheduleConnector } from "../schedules/connectors.ts";
import { connectionChanged } from "../engine/run.ts";
import { resetFileHelper } from "../files/sandbox/index.ts";
import { commitSignedBrokerAction } from "../security/gate.ts";
import { emit, LOCAL_USER, user } from "../store/db.ts";
import { builtInPermissionRoutes } from "./built-in-permissions.ts";
import { composioPolicyRoutes } from "./composio-policy.ts";
import {
  clearModelDisclosureRules,
  isModelDisclosureCategory,
  modelDisclosureRules,
  setModelDisclosureRule,
  setModelDisclosureSensitive,
} from "../store/model-context.ts";
import { runtimeStatus } from "./session.ts";
import { optionalJsonObject, parseJsonObject, plainError } from "./validation.ts";

const uid = LOCAL_USER;
const connection = (app: string) => user(uid).connections.find((x) => x.app === app);

function notifyConnections(): void {
  emit(uid, { type: "connections", connections: user(uid).connections });
  publishExtensions(uid);
}

import {
  healthChats,
  healthPermissionPolicy,
  healthReadPolicy,
  isHealthPolicyIncrease,
  isHealthProviderConnected,
  listDesktopFullControlGrants,
  listDesktopReadGrants,
  revokeDesktopFullControlGrant,
  revokeDesktopReadGrant,
  revokeHealthAccess,
  setHealthReadPolicies,
} from "../connectors/health-consent.ts";

export const connectionRoutes = new Hono();
connectionRoutes.use("/connections/model-context", async (c, next) => {
  const provider = c.req.query("provider");
  if (provider !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(provider)) return c.json({ error: "Invalid provider." }, 400);
  await next();
});
connectionRoutes.get("/connections/model-context", c => c.json(modelDisclosureRules(user(uid), c.req.query("provider"))));
connectionRoutes.put("/connections/model-context", async c => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  if (body.sensitive !== undefined || body.category === "sensitive") {
    const raw = body.category === "sensitive" ? body.policy : body.sensitive;
    if (raw !== "ask" && raw !== "trust") return c.json({ error: "Choose ask or trust for sensitive data checks." }, 400);
    return c.json(setModelDisclosureSensitive(uid, raw, c.req.query("provider")));
  }
  const policy = body.policy;
  if (policy !== "allow" && policy !== "ask") return c.json({ error: "Choose allow or ask for chat model permissions." }, 400);
  if (body.category === undefined && policy === "ask") return c.json(clearModelDisclosureRules(uid, c.req.query("provider")));
  if (!isModelDisclosureCategory(body.category)) {
    return c.json({ error: "Choose memory, tools, files, or sensitive for chat model permissions." }, 400);
  }
  return c.json(setModelDisclosureRule(uid, body.category, policy, c.req.query("provider")));
});
connectionRoutes.delete("/connections/model-context", c => c.json(clearModelDisclosureRules(uid, c.req.query("provider"))));
connectionRoutes.route("/connections/built-in", builtInPermissionRoutes);
connectionRoutes.route("/connections/composio", composioPolicyRoutes);
const HEALTH_PROVIDER_LABEL: Record<HealthProvider, string> = {
  garmin: "Garmin Connect",
  oura: "Oura Ring",
};

connectionRoutes.get("/connections/health/permissions", async c => {
  const [garminConnected, ouraConnected] = await Promise.all([
    isHealthProviderConnected("garmin"),
    isHealthProviderConnected("oura"),
  ]);
  return c.json({
    garmin: healthChats(LOCAL_USER, "garmin"),
    oura: healthChats(LOCAL_USER, "oura"),
    policies: {
      garmin: { ...healthPermissionPolicy(LOCAL_USER, "garmin"), connected: garminConnected },
      oura: { ...healthPermissionPolicy(LOCAL_USER, "oura"), connected: ouraConnected },
    },
  });
});
connectionRoutes.patch("/connections/health/:provider/policy", async c => {
  const provider = c.req.param("provider");
  if (provider !== "garmin" && provider !== "oura") return c.json({ error: "Unknown health provider." }, 404);
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const patch: { readPolicy?: HealthReadPolicy; scheduledReadPolicy?: ScheduledHealthPolicy } = {};
  if (body.readPolicy !== undefined) {
    if (typeof body.readPolicy !== "string" || !(HEALTH_READ_POLICIES as readonly string[]).includes(body.readPolicy)) {
      return c.json({ error: 'Choose "chat" or "allow" for health read permissions.' }, 400);
    }
    patch.readPolicy = body.readPolicy as HealthReadPolicy;
  }
  if (body.scheduledReadPolicy !== undefined) {
    if (
      typeof body.scheduledReadPolicy !== "string" ||
      !(SCHEDULED_HEALTH_POLICIES as readonly string[]).includes(body.scheduledReadPolicy)
    ) {
      return c.json({ error: 'Choose "inherit", "chat", or "allow" for scheduled health read permissions.' }, 400);
    }
    patch.scheduledReadPolicy = body.scheduledReadPolicy as ScheduledHealthPolicy;
  }
  if (patch.readPolicy === undefined && patch.scheduledReadPolicy === undefined) {
    return c.json({ error: "Provide readPolicy or scheduledReadPolicy." }, 400);
  }
  const label = HEALTH_PROVIDER_LABEL[provider];
  const widening = isHealthPolicyIncrease(LOCAL_USER, provider, patch);
  const connected = await isHealthProviderConnected(provider);
  if (widening) {
    if (!hasActiveExtension(LOCAL_USER, provider)) {
      return c.json({ error: `${label} is turned off. Enable it under Skills & Plugins first.` }, 403);
    }
    if (!connected) {
      return c.json({ error: `Connect ${label} first before allowing reads without asking.` }, 409);
    }
  }
  if (patch.scheduledReadPolicy === "allow" && !canScheduleConnector(user(LOCAL_USER), provider)) {
    return c.json({ error: `Allow ${label} in scheduled tasks first.` }, 409);
  }
  if (patch.readPolicy !== undefined) await commitSignedBrokerAction(c);
  const next = setHealthReadPolicies(LOCAL_USER, provider, patch);
  return c.json({ ...next, connected });
});
connectionRoutes.delete("/connections/health/:provider/policy", async c => {
  const provider = c.req.param("provider");
  if (provider !== "garmin" && provider !== "oura") return c.json({ error: "Unknown health provider." }, 404);
  const scope = c.req.query("scope");
  if (scope !== undefined && scope !== "chat" && scope !== "scheduled") {
    return c.json({ error: 'Choose "chat" or "scheduled" for scope.' }, 400);
  }
  const patch: { readPolicy?: HealthReadPolicy; scheduledReadPolicy?: ScheduledHealthPolicy } =
    scope === "chat"
      ? { readPolicy: "chat" }
      : scope === "scheduled"
        ? { scheduledReadPolicy: healthReadPolicy(LOCAL_USER, provider) === "allow" ? "chat" : "inherit" }
        : { readPolicy: "chat", scheduledReadPolicy: "inherit" };
  if (patch.readPolicy !== undefined) await commitSignedBrokerAction(c);
  const next = setHealthReadPolicies(LOCAL_USER, provider, patch);
  const connected = await isHealthProviderConnected(provider);
  return c.json({ ...next, connected });
});
connectionRoutes.delete("/connections/health/:provider/permissions/:chatId", async c => {
  const { provider, chatId } = c.req.param();
  if (provider !== "garmin" && provider !== "oura") return c.json({ error: "Unknown health provider." }, 404);
  await commitSignedBrokerAction(c);
  revokeHealthAccess(LOCAL_USER, provider, chatId);
  return c.json({ ok: true });
});
connectionRoutes.get("/connections/chat-reads", c => c.json({
  connectorReads: listChatReadGrants(LOCAL_USER),
  desktopReads: listDesktopReadGrants(LOCAL_USER),
  desktopFullControl: listDesktopFullControlGrants(LOCAL_USER),
  otherAppGrants: listOtherAppChatGrants(LOCAL_USER),
}));
connectionRoutes.delete("/connections/chat-reads", async c => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const chatId = typeof body.chatId === "string" ? body.chatId.trim() : "";
  if (!chatId) return c.json({ error: "Missing chatId." }, 400);
  if (body.kind === "desktop") {
    const target = typeof body.target === "string" && body.target.trim() ? body.target.trim() : undefined;
    return c.json({ ok: revokeDesktopReadGrant(LOCAL_USER, chatId, target) });
  }
  if (body.kind === "desktop-full-control") {
    return c.json({ ok: revokeDesktopFullControlGrant(LOCAL_USER, chatId) });
  }
  if (body.kind === "connector") {
    const grantKey = typeof body.grantKey === "string" ? body.grantKey : "";
    if (!grantKey) return c.json({ error: "Missing grantKey." }, 400);
    await commitSignedBrokerAction(c);
    return c.json({ ok: revokeChatReadGrant(LOCAL_USER, chatId, grantKey) });
  }
  if (body.kind === "other-app") {
    const grantKey = typeof body.grantKey === "string" ? body.grantKey : "";
    if (!grantKey) return c.json({ error: "Missing grantKey." }, 400);
    return c.json({ ok: revokeOtherAppChatGrant(LOCAL_USER, chatId, grantKey) });
  }
  return c.json({ error: "Unknown read grant kind." }, 400);
});
connectionRoutes.use("/connections/:app/*", async (c, next) => {
  if (isBuiltInConnector(c.req.param("app"))) return c.json({ error: "Built-in connectors are always available. Configure their permissions in Connections." }, 409);
  await next();
});

connectionRoutes.get("/connections/icloud-drive/probe", async (c) => {
  return c.json(await getBrokerClient().call<ReturnType<typeof probeICloudDrive>>("icloud.probe"));
});

function commitPolicyWithRevokeTracking(
  conn: Connection,
  patch: Parameters<typeof commitConnectionPolicy>[1],
  revokeKey?: string,
): void {
  try {
    commitConnectionPolicy(conn, patch);
    if (revokeKey) clearPendingRevocation(conn, revokeKey);
  } catch (err) {
    if (err instanceof PermissionSaveError && revokeKey) {
      recordFailedRevocation(conn, revokeKey);
    }
    throw err;
  }
}

function isSelectableOtherApp(id: string): boolean {
  return validToolkit(id) && !isBuiltInToolkit(id) && id !== "unknown" && id !== "composio" && id !== "composio_search";
}

connectionRoutes.post("/connections/sync", async (c) => {
  const body = await optionalJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const app = typeof body.app === "string" && connection(body.app) ? (body.app as AppId) : undefined;
  return withConnectionLock(app ?? "*", async () => {
    if (await syncDirectAccountsFromBroker()) {
      syncDirectConnections(uid);
    }
    if (app && !isDirectApp(app) && !connectSignedIn()) {
      return c.json({ error: "Sign in to Composio to refresh this connection." }, 409);
    }
    if (connectSignedIn()) {
      try {
        const repair = body.repair === true && !!app && !isDirectApp(app);
        await syncConnect(uid, { force: repair || body.force === true, app });
        if (repair && app) {
          const current = connection(app);
          if (current?.state === "ready" && current.accounts?.length && current.accounts.every(a => a.status === "active")) {
            connectionChanged(uid, app);
          }
        }
      } catch (err) {
        return c.json({ error: plainError(err) }, 502);
      }
    }
    return c.json({ connections: user(uid).connections });
  });
});

connectionRoutes.post("/connections/composio/signout", async (c) => {
  return withConnectionLock("*", async () => {
    try { await signOutConnect(); } finally { clearConnections(uid); }
    const runtime = runtimeStatus();
    emit(uid, { type: "runtime", runtime });
    return c.json({ runtime, connections: user(uid).connections, settings: user(uid).settings });
  });
});

// The per-connector lock includes enrollment and permission changes. Hono also matches the bare app path.
connectionRoutes.use("/connections/:app/*", async (c, next) => {
  if (c.req.method === "GET") return next();
  return withConnectionLock(c.req.param("app"), () => next());
});
connectionRoutes.route("/", macCalendarRoutes);
const signIns = [microsoftMail, googleCalendar];
for (const flow of signIns) connectionRoutes.route("/", flow.routes);
const cancelSignIn = (app: AppId) => signIns.find(flow => flow.app === app)?.cancel();

connectionRoutes.delete("/connections/:app/installation", async c => {
  if ((await c.req.text()).length > 0) return c.json({ error: "Expected an empty request body." }, 400);
  const conn = connection(c.req.param("app"));
  if (!conn) return c.json({ error: "Unknown app." }, 404);
  if (conn.app === "icloud-drive") {
    // Runs inside `withConnectionLock("icloud-drive")`: when iCloud Drive still has enrolled accounts,
    // broker commit only mints a single-use `driveUninstallToken` and keeps web protection intact until
    // `direct.removeAll` completes host confirmation.
    await commitSignedBrokerAction(c);
    const webError = c.get("webPolicyError");
    if (webError) return c.json({ error: webError }, 409);
    const uninstallToken = typeof c.get("driveUninstallToken") === "string" ? String(c.get("driveUninstallToken")) : undefined;
    await removeAllDirectAccountsAsync(uid, conn.app, uninstallToken);
    resetFileHelper();
  } else {
    if (isDirectApp(conn.app)) {
      cancelSignIn(conn.app);
      await removeAllDirectAccountsAsync(uid, conn.app);
    }
    await commitSignedBrokerAction(c);
    const webError = c.get("webPolicyError");
    if (webError) return c.json({ error: webError }, 409);
  }
  commitConnectionWithdrawal(conn, "uninstall");
  notifyConnections();
  return c.json(conn);
});

connectionRoutes.post("/connections/:app/connect", async (c) => {
  const conn = connection(c.req.param("app"));
  if (!conn) return c.json({ error: "Unknown app." }, 404);
  const body = await optionalJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  if (isDirectApp(conn.app)) {
    if ((body.calendarProvider !== undefined && !isCalendarProvider(body.calendarProvider)) ||
        (body.calendarUsername !== undefined && typeof body.calendarUsername !== "string") ||
        (body.caldavUrl !== undefined && typeof body.caldavUrl !== "string")) {
      return c.json({ error: "Check the calendar provider and server settings." }, 400);
    }
    if (conn.app === "imap-mail" && ((body.mailProvider !== undefined && !isMailProvider(body.mailProvider)) ||
        [body.imapPort, body.smtpPort].some(value => value !== undefined && (typeof value !== "number" || !Number.isInteger(value))) ||
        [body.imapHost, body.smtpHost].some(value => value !== undefined && typeof value !== "string"))) {
      return c.json({ error: "Check the mail provider and server settings." }, 400);
    }
    const input: DirectConnectInput = {
      mailProvider: isMailProvider(body.mailProvider) ? body.mailProvider : undefined,
      calendarProvider: isCalendarProvider(body.calendarProvider) ? body.calendarProvider : undefined,
      calendarUsername: typeof body.calendarUsername === "string" ? body.calendarUsername : undefined,
      caldavUrl: typeof body.caldavUrl === "string" ? body.caldavUrl : undefined,
      email: typeof body.email === "string" ? body.email : undefined,
      password: typeof body.password === "string" ? body.password : undefined,
      bridgeCertificate: typeof body.bridgeCertificate === "string" ? body.bridgeCertificate : undefined,
      imapHost: typeof body.imapHost === "string" ? body.imapHost : undefined,
      imapPort: typeof body.imapPort === "number" ? body.imapPort : typeof body.imapPort === "string" && body.imapPort.trim() ? Number(body.imapPort) : undefined,
      smtpHost: typeof body.smtpHost === "string" ? body.smtpHost : undefined,
      smtpPort: typeof body.smtpPort === "number" ? body.smtpPort : typeof body.smtpPort === "string" && body.smtpPort.trim() ? Number(body.smtpPort) : undefined,
      folderPath: typeof body.folderPath === "string" ? body.folderPath : undefined,
      alias: typeof body.alias === "string" ? body.alias : undefined,
    };
    try {
      await connectDirectAccount(uid, conn.app, input);
      cancelSignIn(conn.app);
      if (conn.uninstalled || conn.disconnected || !conn.webProtectionInstalled) {
        installConnection(conn, user(uid));
        syncDirectConnections(uid, conn.app);
      }
      connectionChanged(uid, conn.app);
      return c.json({ connection: connection(conn.app) });
    } catch (err) {
      return c.json({ error: plainError(err) }, 400);
    }
  }

  if (!connectSignedIn()) return c.json({ error: "Sign in to Composio first, then connect this app." }, 409);
  try {
    const started = await startConnectApp(uid, conn.app, {
      addAnother: body.addAnother === true,
      repair: body.repair === true,
      reinitiate: body.reinitiate === true,
      alias: typeof body.alias === "string" ? body.alias : undefined,
    });
    notifyConnections();
    await getBrokerClient().call("web.protectConnectors", { apps: [conn.app] }).catch(() => undefined);
    if (!started.redirectUrl) {
      connectionChanged(uid, conn.app);
      return c.json({ connection: connection(conn.app) });
    }
    return c.json(started);
  } catch (err) {
    return c.json({ error: plainError(err) }, 502);
  }
});

connectionRoutes.patch("/connections/:app/accounts/:accountId", async (c) => {
  const conn = connection(c.req.param("app"));
  if (!conn) return c.json({ error: "Unknown app." }, 404);
  const body = await parseJsonObject(c);
  if (!body || typeof body.alias !== "string") return c.json({ error: "Label must be text." }, 400);
  const accountId = c.req.param("accountId");
  const updated = isDirectApp(conn.app)
    ? await setDirectAccountAliasAsync(uid, conn.app, accountId, body.alias)
    : setAccountAlias(uid, conn.app, accountId, body.alias);
  if (!updated) return c.json({ error: "Account not found." }, 404);
  return c.json(connection(conn.app));
});

connectionRoutes.delete("/connections/:app/accounts/:accountId", async (c) => {
  const conn = connection(c.req.param("app"));
  if (!conn) return c.json({ error: "Unknown app." }, 404);
  if (!isDirectApp(conn.app)) {
    return c.json({ error: disconnectComposioHint() }, 409);
  }
  cancelSignIn(conn.app);
  const removed = await removeDirectAccountAsync(uid, conn.app, c.req.param("accountId"));
  if (!removed) return c.json({ error: "Account not found." }, 404);
  if (conn.app === "icloud-drive") resetFileHelper();
  return c.json(connection(conn.app));
});

connectionRoutes.post("/connections/:app/disconnect", async (c) => {
  const conn = connection(c.req.param("app"));
  if (!conn) return c.json({ error: "Unknown app." }, 404);
  if (isDirectApp(conn.app)) {
    cancelSignIn(conn.app);
    await removeAllDirectAccountsAsync(uid, conn.app);
    if (conn.app === "icloud-drive") resetFileHelper();
  }
  commitConnectionWithdrawal(conn, "disconnect");
  notifyConnections();
  return c.json(conn);
});

connectionRoutes.post("/connections/:app/enabled", async (c) => {
  const conn = connection(c.req.param("app"));
  if (!conn) return c.json({ error: "Unknown app." }, 404);
  const raw = await parseJsonObject(c);
  if (!raw || typeof raw.enabled !== "boolean") return c.json({ error: "Provide enabled as true or false." }, 400);
  const enabled = raw.enabled;
  if (conn.state === "needs-setup" || conn.state === "needs-attention") {
    return c.json({ error: "Connect this app first." }, 409);
  }
  if (conn.app === "icloud-drive") {
    resetFileHelper();
    try {
      await commitWithHostApproval({
        isIncrease: enabled,
        applyBroker: async () => {
          await getBrokerClient().call("permissions.drive", { mode: enabled ? (conn.access === "read" ? "read" : "write") : null });
        },
        rollbackBroker: async () => {
          await getBrokerClient().call("permissions.drive", { mode: null });
        },
        commitRuntime: () => setConnectionEnabled(conn, enabled),
      });
    } catch (err) {
      if (err instanceof PermissionSaveError) throw err;
      return c.json({ error: plainError(err) }, 403);
    }
  } else setConnectionEnabled(conn, enabled);
  if (!enabled) cancelSignIn(conn.app);
  notifyConnections();
  if (enabled) connectionChanged(uid, conn.app);
  return c.json(conn);
});

connectionRoutes.patch("/connections/:app", async (c) => {
  const conn = connection(c.req.param("app"));
  if (!conn) return c.json({ error: "Unknown app." }, 404);
  const raw = await parseJsonObject(c);
  if (!raw) return c.json({ error: "Expected a JSON object body." }, 400);
  if (raw.revokeAccountRead !== undefined) {
    const scope = raw.revokeAccountRead;
    if (!scope || typeof scope !== "object" || !("accountId" in scope) || !("connectedAt" in scope) ||
        typeof scope.accountId !== "string" || typeof scope.connectedAt !== "number" ||
        ("providerScope" in scope && typeof scope.providerScope !== "string")) {
      return c.json({ error: "Unknown read permission." }, 400);
    }
    const mailbox = "providerScope" in scope ? scope.providerScope : undefined;
    const retained = (conn.accountReadGrants ?? []).filter(g => g.accountId !== scope.accountId ||
      g.connectedAt !== scope.connectedAt || g.providerScope !== mailbox);
    const key = JSON.stringify(["account-read", scope.accountId, scope.connectedAt, mailbox]);
    if (retained.length < (conn.accountReadGrants?.length ?? 0)) {
      await commitSignedBrokerAction(c);
      commitPolicyWithRevokeTracking(conn, { accountReadGrants: retained }, key);
    } else if (!retryPendingRevocation(conn, key)) {
      return c.json({ error: "The account or its permissions changed. Refresh Connections." }, 409);
    }
    notifyConnections();
    return c.json(conn);
  }
  const body = raw as { attachmentStorageDecision?: unknown; standingDecision?: unknown; standing?: unknown; access?: unknown; readPolicy?: ReadPolicy; disclosurePolicy?: DisclosurePolicy };

  // Validate EVERY requested field against the effective access level before mutating `conn`.
  if (body.access !== undefined && body.access !== "read" && body.access !== "ask" && body.access !== "write") {
    return c.json({ error: "Unknown access level." }, 400);
  }
  const nextAccess = body.access ?? (conn.access ?? "ask");
  if (body.readPolicy !== undefined && !READ_POLICIES.includes(body.readPolicy)) {
    return c.json({ error: "Unknown read policy." }, 400);
  }
  if (body.disclosurePolicy !== undefined && !DISCLOSURE_POLICIES.includes(body.disclosurePolicy)) {
    return c.json({ error: "Unknown sensitive data policy." }, 400);
  }
  if (Array.isArray(body.standing) && body.standing.some(g => !g?.sensitive) && nextAccess !== "ask") {
    return c.json({ error: message(user(uid).settings.locale, "approval.standing") }, 409);
  }
  let resolvedDecision: { grant: ReturnType<typeof liveStandingGrants>[number]; allow: boolean } | undefined;
  let standingRevokeKey: string | undefined;
  if (body.standingDecision !== undefined) {
    const change = body.standingDecision;
    const allow = change && typeof change === "object" && "allow" in change && typeof change.allow === "boolean" ? change.allow : undefined;
    if (allow === undefined) {
      return c.json({ error: "The account or its permissions changed. Refresh Connections." }, 409);
    }
    if (allow) {
      const [grant] = liveStandingGrants({ ...conn, access: nextAccess }, [change]);
      if (!grant) {
        return c.json({ error: "The account or its permissions changed. Refresh Connections." }, 409);
      }
      resolvedDecision = { grant, allow: true };
    } else {
      const candidate = change as Partial<ReturnType<typeof liveStandingGrants>[number]>;
      standingRevokeKey = JSON.stringify([
        "standing",
        candidate.kind ?? null,
        candidate.accountId ?? null,
        candidate.connectedAt ?? null,
        candidate.sensitive ?? null,
      ]);
      // Always allow revoking a persisted standing grant even when the connector is disabled,
      // needs attention, or has switched away from Ask first.
      const [liveGrant] = liveStandingGrants({ ...conn, access: nextAccess }, [change]);
      const existing = conn.standing.find((saved) => sameStandingGrant(saved, change as ReturnType<typeof liveStandingGrants>[number]));
      const grant = liveGrant ?? existing;
      if (!grant) {
        if (retryPendingRevocation(conn, standingRevokeKey)) {
          notifyConnections();
          return c.json(conn);
        }
        return c.json({ error: "The account or its permissions changed. Refresh Connections." }, 409);
      }
      resolvedDecision = { grant, allow: false };
    }
  }

  const patch: Parameters<typeof commitConnectionPolicy>[1] = {};
  if (body.attachmentStorageDecision !== undefined) {
    const decision = body.attachmentStorageDecision;
    if (!decision || typeof decision !== "object" || !("policy" in decision) || !("accountId" in decision) ||
        !("connectedAt" in decision) || !isAttachmentStorageApp(conn.app) ||
        typeof decision.policy !== "string" || !["allow", "ask", "block"].includes(decision.policy)) {
      return c.json({ error: "Unknown attachment storage policy." }, 400);
    }
    const account = conn.accounts?.find(a => a.status === "active" && a.composioId === decision.accountId && a.connectedAt === decision.connectedAt);
    if (!account?.composioId || !account.connectedAt || !verifiedStorageAccount(account.composioId, account.connectedAt, conn.app) || (decision.policy === "allow" && conn.state !== "ready")) {
      return c.json({ error: "Refresh the account before changing attachment storage." }, 409);
    }
    patch.attachmentStorage = (conn.attachmentStorage ?? []).filter(g => g.accountId !== account.composioId);
    if (decision.policy === "block" || decision.policy === "allow")
      patch.attachmentStorage.push({ accountId: account.composioId, connectedAt: account.connectedAt, policy: decision.policy });
  }
  if (body.access === "read" || body.access === "ask" || body.access === "write") {
    patch.access = body.access;
    if (body.access !== "ask") patch.standing = body.access === "write" ? conn.standing.filter(g => g.sensitive) : [];
  }
  if (body.readPolicy !== undefined && body.readPolicy !== (conn.readPolicy ?? "allow")) {
    patch.readPolicy = body.readPolicy;
  }
  if (body.disclosurePolicy !== undefined) {
    patch.disclosurePolicy = body.disclosurePolicy === "trust" ? "trust" : undefined;
  }
  if (resolvedDecision) {
    patch.standing = (patch.standing ?? conn.standing).filter(g => !sameStandingGrant(g, resolvedDecision.grant));
    if (resolvedDecision.allow) patch.standing.push(resolvedDecision.grant);
  }
  if (body.standing !== undefined) {
    return c.json({ error: "Use standingDecision to update an individual standing permission." }, 400);
  }

  if (!canWidenConnectionPolicy(conn) && isPolicyIncrease(conn, patch)) {
    return c.json({ error: "Connect this app first." }, 409);
  }

  if (body.readPolicy === "allow" && raw.readAccounts !== undefined) {
    const active = conn.accounts?.filter(a => a.status === "active" && a.composioId).map(a => a.composioId) ?? [];
    if (!Array.isArray(raw.readAccounts) || raw.readAccounts.length !== active.length ||
        !active.every(id => Array.isArray(raw.readAccounts) && raw.readAccounts.includes(id))) {
      return c.json({ error: "The accounts changed. Refresh Connections." }, 409);
    }
  }
  if (body.readPolicy !== undefined) await commitSignedBrokerAction(c);
  const prevAccess = conn.access;
  const commitPatch = () => commitPolicyWithRevokeTracking(conn, patch, standingRevokeKey);
  if (conn.app === "icloud-drive" && conn.state === "ready" && patch.access) {
    const prevMode = prevAccess === "read" ? "read" : "write";
    const nextMode = patch.access === "read" ? "read" : "write";
    if (prevMode !== nextMode) {
      try {
        await commitWithHostApproval({
          isIncrease: nextMode === "write",
          applyBroker: async () => {
            await getBrokerClient().call("permissions.drive", { mode: nextMode });
          },
          rollbackBroker: async () => {
            await getBrokerClient().call("permissions.drive", { mode: prevMode });
          },
          commitRuntime: commitPatch,
        });
      } catch (err) {
        if (err instanceof PermissionSaveError) throw err;
        return c.json({ error: plainError(err) }, 403);
      }
    } else {
      commitPatch();
    }
    if (prevAccess !== patch.access) resetFileHelper();
  } else {
    commitPatch();
    if (conn.app === "icloud-drive" && patch.access && prevAccess !== patch.access) resetFileHelper();
  }
  notifyConnections();
  return c.json(conn);
});

// The client enumerates the effects displayed to the user. No wildcard can cover a future effect.
connectionRoutes.patch("/connections/:app/sensitive-changes", async c => {
  const conn = connection(c.req.param("app"));
  if (!conn) return c.json({ error: "Unknown app." }, 404);
  const body = await parseJsonObject(c);
  const supported = supportedChanges(conn.app);
  if (!body || typeof body.allow !== "boolean" || typeof body.accountId !== "string" || !body.accountId ||
      !Array.isArray(body.effects) || !body.effects.length || body.effects.length > Object.keys(sensitiveChanges).length ||
      !(body.allow
        ? body.effects.every(effect => validSensitiveScope(conn.app, { effect, target: null }))
        : body.effects.every(effect => typeof effect === "string" && supported.includes(effect as SensitiveChange)))) {
    return c.json({ error: "Choose the listed changes for one account." }, 400);
  }
  const effects = new Set(body.effects as SensitiveChange[]);
  let standing = [...conn.standing];
  let revokeKey: string | undefined;
  if (body.allow) {
    const grants = [...effects].map(effect => standingGrant(conn, sensitiveChanges[effect].kind, body.accountId as string, { effect, target: null }));
    if (!grants.every(g => g && g.accountId === body.accountId && g.connectedAt === body.connectedAt)) {
      return c.json({ error: "The account or its permissions changed. Refresh Connections." }, 409);
    }
    for (const grant of grants) if (grant && !standing.some(g => sameStandingGrant(g, grant))) standing.push(grant);
  } else {
    if (typeof body.connectedAt !== "number" || !Number.isFinite(body.connectedAt)) {
      return c.json({ error: "The account or its permissions changed. Refresh Connections." }, 409);
    }
    revokeKey = JSON.stringify(["sensitive", body.accountId, body.connectedAt, [...effects].sort()]);
    const matches = (g: (typeof conn.standing)[number]) =>
      g.accountId === body.accountId && g.connectedAt === body.connectedAt && Boolean(g.sensitive && effects.has(g.sensitive.effect));
    if (!conn.standing.some(matches)) {
      if (retryPendingRevocation(conn, revokeKey)) {
        notifyConnections();
        return c.json(conn);
      }
      const activeAccount = conn.accounts?.some(a =>
        a.status === "active" &&
        (conn.connector === "direct" ? a.id : a.composioId) === body.accountId &&
        a.connectedAt === body.connectedAt,
      );
      if (!activeAccount || conn.state !== "ready" || conn.uninstalled || conn.disconnected || conn.access === "read") {
        return c.json({ error: "The account or its permissions changed. Refresh Connections." }, 409);
      }
    }
    standing = conn.standing.filter(g => !matches(g));
  }
  commitPolicyWithRevokeTracking(conn, { standing }, revokeKey);
  notifyConnections();
  return c.json(conn);
});

connectionRoutes.post("/other-apps/lookup", async (c) => {
  const body = await parseJsonObject(c);
  if (!body || typeof body.query !== "string") {
    return c.json({ error: "Enter an app name to search." }, 400);
  }
  let result;
  try {
    result = await lookupComposioApp(uid, body.query);
  } catch (err) {
    const msg = plainError(err);
    const status = msg.startsWith("Enter a short app name") ? 400 : 502;
    return c.json({ error: msg }, status);
  }
  return c.json(result);
});

connectionRoutes.post("/other-apps/:id/connect", async (c) => {
  if (!connectSignedIn()) return c.json({ error: "Sign in to Composio first, then connect this app." }, 409);
  const id = c.req.param("id").trim().toLowerCase();
  if (!isSelectableOtherApp(id)) {
    return c.json({ error: "Choose a valid Composio app outside the built-in connections." }, 400);
  }
  const body = await optionalJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  return withConnectionLock("other:" + id, async () => {
    const existing = user(uid).otherApps.find((a) => a.id === id);
    if (existing?.access === "off") {
      return c.json({ error: `${existing.name} is turned off under Other apps.` }, 409);
    }
    try {
      return c.json(await startConnectOtherApp(uid, id, { reinitiate: body.reinitiate === true }));
    } catch (err) {
      return c.json({ error: plainError(err) }, 502);
    }
  });
});

connectionRoutes.post("/other-apps/status", async (c) => {
  if (!connectSignedIn()) return c.json({ error: "Sign in to Composio first, then check apps." }, 409);
  const body = await optionalJsonObject(c);
  if (!body || !Array.isArray(body.ids) || !body.ids.length || body.ids.length > 100 || !body.ids.every((id) => typeof id === "string")) {
    return c.json({ error: "Provide 1 to 100 Composio app identifiers." }, 400);
  }
  const normalizedIds = body.ids.map((id) => id.trim().toLowerCase());
  if (normalizedIds.some((id) => !isSelectableOtherApp(id))) {
    return c.json({ error: "Choose valid Composio apps outside the built-in connections." }, 400);
  }
  try {
    return c.json(await checkOtherAppStatuses(uid, normalizedIds, { readOnly: body.readOnly === true }));
  } catch (err) {
    return c.json({ error: plainError(err) }, 502);
  }
});

connectionRoutes.post("/other-apps/:id/status", async (c) => {
  if (!connectSignedIn()) return c.json({ error: "Sign in to Composio first, then check this app." }, 409);
  const id = c.req.param("id").trim().toLowerCase();
  if (!isSelectableOtherApp(id)) {
    return c.json({ error: "Choose a valid Composio app outside the built-in connections." }, 400);
  }
  const body = await optionalJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  try {
    return c.json(await checkOtherAppStatus(uid, id, { readOnly: body.readOnly === true }));
  } catch (err) {
    return c.json({ error: plainError(err) }, 502);
  }
});

connectionRoutes.put("/other-apps/:id", async (c) => {
  const id = c.req.param("id").trim().toLowerCase();
  const body = await optionalJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  if (body.access !== undefined && (typeof body.access !== "string" || !["off", "read", "ask"].includes(body.access)))
    return c.json({ error: "Unknown access level." }, 400);
  const access = body.access as OtherApp["access"] | undefined;
  if (body.disclosurePolicy !== undefined && !DISCLOSURE_POLICIES.includes(body.disclosurePolicy as DisclosurePolicy)) {
    return c.json({ error: "Unknown sensitive data policy." }, 400);
  }
  if (body.name !== undefined && typeof body.name !== "string") {
    return c.json({ error: "App display name must be text." }, 400);
  }
  const disclosurePolicy = body.disclosurePolicy as DisclosurePolicy | undefined;
  const name = typeof body.name === "string" ? body.name : undefined;
  return withConnectionLock("other:" + id, async () => {
    const entry = setOtherApp(uid, id, access, disclosurePolicy, name);
    if (entry === "full") return c.json({ error: "The Other apps permission list is full. Remove an unused entry in Connections." }, 409);
    if (!entry) return c.json({ error: "Type the app's name as Composio shows it, for example github. Apps listed above are set there." }, 400);
    return c.json(user(uid).otherApps);
  });
});

connectionRoutes.delete("/other-apps/:id", (c) => {
  const id = c.req.param("id").trim().toLowerCase();
  return withConnectionLock("other:" + id, async () => {
    try {
      removeOtherApp(uid, id);
    } catch (err) {
      if (!user(uid).otherApps.some((a) => a.id === id)) {
        clearObservedOtherAppStatus(uid, id);
      }
      throw err;
    }
    clearObservedOtherAppStatus(uid, id);
    return c.json(user(uid).otherApps);
  });
});
