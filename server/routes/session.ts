// Health, session cookie exchange, bootstrap payload, and SSE event stream routes.

import type { DispatchPermission, DispatchPermissions, LivePermission, ReadReceipt } from "../../shared/dispatch-permissions.ts";
import { isRecord } from "../../shared/record.ts";
import { applyPermissionReceipt } from "../connectors/permission-receipt.ts";
import { PI_AI_VERSION } from "@earendil-works/pi-ai";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { brandCopy, envName } from "../../shared/brand.ts";
import type { Bootstrap, RuntimeStatus, ServerEvent } from "../../shared/types.ts";
import { alertForChat } from "../alerts/index.ts";
import { getBrokerClient } from "../broker/client.ts";
import type { TailscalePrepareResult, TailscaleStatusSummary } from "../broker/tailscale.ts";
import { permissionAccountName, rowAccount, shortId, unconfirmedReads } from "../connectors/unconfirmed-reads.ts";
import { connectSignedIn } from "../connectors/composio/oauth.ts";
import { getObservedOtherAppStatuses } from "../connectors/composio/status.ts";
import { listExtensions } from "../core/plugins.ts";
import { computeJobInboxSummary } from "../jobs/store.ts";
import { shownSkills } from "../saved-skills/store.ts";
import { listProviders } from "../core/providers.ts";
import { forgetAccounts, isPagePermission, shownPages } from "../pages/shown-accounts.ts";
import { listTiles } from "../tiles/store.ts";
import { attachLiveOwner, liveOwner } from "../desktop/live-owner.ts";
import { signInAttention, warmSignIns } from "../engine/renewal.ts";
import { fileMenusKept } from "../files/handed.ts";
import { sandboxStatus } from "../files/sandbox/index.ts";
import { memorySearchStatus } from "../memory/search.ts";
import { ensureMemoryGraphBackfilled, expireStaleMemories } from "../memory/store.ts";
import {
  appOrigin,
  activeStreamCount,
  authFailureReason,
  closeSessionAsync,
  commitSignedBrokerAction,
  configureLanHttpsProxy,
  cookieOf,
  discardSignedBrokerAction,
  streamSessionValid,
  registerStream,
  handleLauncherPair,
  hasSessionAsync,
  verifiedSessionId,
  mintStreamTicket,
  openSession,
  proveSession,
  resolveRequestOrigin,
  revokeOtherSessionsAsync,
  SignedActionExpired,
  startSessionRecovery,
  completeSessionRecovery,
} from "../security/gate.ts";
import { processIsolation } from "../security/isolation.ts";
import { credentials, keyringStatus } from "../store/credentials.ts";
import { DATA_DIR, emit, LOCAL_USER, subscribe, user } from "../store/db.ts";
import { todaySummary } from "../today/store.ts";
import { APP_VERSION } from "../version.ts";
import { optionalJsonObject, parseJsonObject } from "./validation.ts";

const uid = LOCAL_USER;

// Mirror only the current card for a newly paired or reconnecting tab. Decisions always
// go back to the broker. The runtime cannot restore an old card or read a saved grant token.
let pendingPermission: DispatchPermission | null = null;
export function announcePermission(permission: DispatchPermission | null, live?: LivePermission) {
  if (permission?.chatId && !permission.hidden && permission.id !== pendingPermission?.id) alertForChat(uid, permission.chatId);
  pendingPermission = permission;
  emit(uid, { type: "permissions.changed", pendingPermission });
  // A review for a task that Live delegated goes to the tab that started Live, over that tab's own stream.
  if (live?.permission.chatId) {
    liveOwner(live.browserId, live.owner)?.send({ kind: "permission", chatId: live.permission.chatId, sessionId: live.sessionId, permission: live.permission });
  }
}

/** `vaultLocked`: the encrypted vault could not be opened, so nothing can be saved to it until a restart unlocks it. */
export function runtimeStatus(): RuntimeStatus {
  const sandbox = sandboxStatus();
  const kr = keyringStatus();
  return {
    version: APP_VERSION,
    piVersion: PI_AI_VERSION,
    location: "This computer",
    runtime: "running",
    sandbox: sandbox.level,
    sandboxEngine: sandbox.engine,
    sandboxDetail: sandbox.detail,
    sandboxRemediation: sandbox.remediation,
    isolation: processIsolation(),
    keyring: kr.backend,
    vaultLocked: credentials.locked,
    launchSecretWarning: process.platform === "darwin" && process.env[envName("LAUNCH_SECRET_WARNING")] === "1",
    composioConnected: connectSignedIn(),
    composioAttention: signInAttention("composio"),
    dataDir: DATA_DIR,
    fileMenus: fileMenusKept(),
  };
}

export async function bootstrap(): Promise<Bootstrap> {
  expireStaleMemories(uid);
  ensureMemoryGraphBackfilled(uid);
  const state = user(uid);
  return {
    setup: state.setup,
    settings: state.settings,
    personality: state.personality,
    providers: await listProviders(),
    chats: state.chats,
    projects: state.projects,
    connections: state.connections,
    otherApps: state.otherApps,
    otherAppStatuses: getObservedOtherAppStatuses(uid),
    mcpServers: state.mcpServers,
    installId: state.installId,
    resetWarnings: state.resetWarnings,
    plugins: listExtensions(uid),
    memories: state.memories,
    memorySuggestions: state.memorySuggestions,
    graph: state.graph,
    memorySearch: memorySearchStatus(uid),
    artifacts: state.artifacts,
    folders: state.folders,
    schedules: state.schedules,
    tiles: listTiles(state),
    pages: shownPages(state),
    today: todaySummary(state),
    jobs: computeJobInboxSummary(state),
    savedSkills: shownSkills(uid),
    runtime: runtimeStatus(),
  };
}

export const sessionRoutes = new Hono<{ Variables: { permissionUpdated?: boolean; readReceipt?: ReadReceipt; pairingInvitation?: string; pairingOrigin?: string } }>();

sessionRoutes.get("/permissions/dispatch", async c => {
  const { pending, saved } = await getBrokerClient().call<DispatchPermissions>("permissions.list", {});
  return c.json({ pending, saved: saved.map(row => {
    const name = permissionAccountName(uid, row);
    return name ? { ...row, accountName: name } : row;
  }), unconfirmed: unconfirmedReads(uid, saved) } satisfies DispatchPermissions);
});
sessionRoutes.post("/permissions/dispatch", async c => {
  await commitSignedBrokerAction(c, true);
  if (!c.get("permissionUpdated")) return c.json({ error: "The permission changed. Check the current request." }, 409);
  const body = await parseJsonObject(c);
  const receipt = c.get("readReceipt");
  if (receipt && (body?.action === "always" || body?.action === "revoke")) {
    await applyPermissionReceipt(uid, receipt, body.action === "always");
  }
  if (body?.action === "revoke" && isRecord(body.permission) && body.permission.reach === "pages") {
    // What the page read with this permission is deleted with it.
    const { saved } = await getBrokerClient().call<DispatchPermissions>("permissions.list", {});
    forgetAccounts(uid, (page, source) => saved.some(row => isPagePermission(page, row) && row.app === source.app && rowAccount(row).id === shortId(source.accountId)));
  }
  return c.json({ ok: true });
});

sessionRoutes.post("/session/prove", proveSession);
sessionRoutes.post("/session", (c) => openSession(c));
sessionRoutes.post("/session/recover/start", (c) => startSessionRecovery(c));
sessionRoutes.post("/session/recover/complete", (c) => completeSessionRecovery(c));
sessionRoutes.get("/session", async (c) => {
  const ok = await hasSessionAsync(c);
  if (!ok) {
    const reason = authFailureReason(c);
    if (reason === "challenge-expired") {
      return c.json({ error: "The request challenge expired. Retry the request.", code: "challenge-expired" }, 401);
    }
    if (reason === "vault-locked") {
      return c.json(
        {
          error: `${brandCopy().name} could not unlock its encrypted vault, so this session cannot be verified right now.`,
          code: "vault-locked",
        },
        503,
      );
    }
  }
  return c.json({ ok });
});
sessionRoutes.post("/session/logout", async (c) => {
  await closeSessionAsync(c);
  return c.json({ ok: true });
});
sessionRoutes.post("/session/revoke-others", async (c) => {
  const revoked = await revokeOtherSessionsAsync(c);
  return c.json({ ok: true, revoked });
});
sessionRoutes.post("/session/browser-storage", async (c) => {
  c.header("Cache-Control", "no-store");
  const sessionId = verifiedSessionId(c);
  if (!sessionId) return c.json({ error: "A paired session is required." }, 401);
  const input = await parseJsonObject(c);
  if (!input || typeof input.device !== "string" || !/^[a-f0-9]{64}$/.test(input.device) ||
      typeof input.nonce !== "string" || !/^[a-f0-9]{64}$/.test(input.nonce)) {
    return c.json({ error: "Invalid browser storage request." }, 400);
  }
  const wrapped = await getBrokerClient().call<string | null>("sessions.wrapBrowserStorageKey", {
    sessionId, install: user(uid).installId, device: input.device, nonce: input.nonce,
  });
  if (!wrapped) return c.json({ error: "Browser storage is locked." }, 503);
  return c.json({ wrapped });
});
sessionRoutes.get("/session/tailscale", async (c) => {
  return c.json(await getBrokerClient().call<TailscaleStatusSummary>("tailscale.status"));
});

sessionRoutes.post("/session/pair", async (c) => {
  let pairTarget: "tailscale" | "local" = "tailscale";
  const rec = await optionalJsonObject(c);
  if (!rec) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Expected a JSON object body." }, 400);
  }
  if (
    Object.keys(rec).some((k) => k !== "target") ||
    (rec.target !== undefined && rec.target !== "tailscale" && rec.target !== "local")
  ) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Choose tailscale or local for pairing target." }, 400);
  }
  if (rec.target === "local") pairTarget = "local";

  if (pairTarget === "tailscale") {
    const ts = await getBrokerClient().call<TailscalePrepareResult>("tailscale.prepare");
    if (!ts.ready) {
      await discardSignedBrokerAction(c);
      return c.json(
        {
          error: ts.error,
          code: ts.code,
          ...(ts.actionUrl ? { actionUrl: ts.actionUrl } : {}),
          ...(ts.command ? { command: ts.command } : {}),
          ...(ts.dnsName ? { dnsName: ts.dnsName } : {}),
        },
        409,
      );
    }
    configureLanHttpsProxy(ts.proxyConfig);
  }

  try {
    await commitSignedBrokerAction(c, true);
  } catch (err) {
    await discardSignedBrokerAction(c);
    if (err instanceof SignedActionExpired) {
      return c.json({ error: err.message, code: "approval_expired" }, 409);
    }
    throw err;
  }
  const webErr = c.get("webPolicyError");
  if (webErr) return c.json({ error: webErr }, 409);
  const invitation: unknown = c.get("pairingInvitation");
  if (typeof invitation !== "string") return c.json({ error: "A signed pairing request is required." }, 403);
  const origin = pairTarget === "local" ? appOrigin() : c.get("pairingOrigin");
  if (typeof origin !== "string" || !origin) return c.json({ error: "Tailscale is not ready yet." }, 409);
  return c.json({
    url: origin + "/#k=" + invitation,
    expiresInSeconds: 60,
    ...(pairTarget === "tailscale" ? { hostname: new URL(origin).hostname } : {}),
  });
});

export const launcherRoutes = new Hono();
launcherRoutes.post("/launcher-pair", (c) => handleLauncherPair(c));

// The page calls this with a signed v2 proof header, then opens the event stream with the ticket.
sessionRoutes.post("/events/ticket", (c) => c.json({ ticket: mintStreamTicket(cookieOf(c), resolveRequestOrigin(c).isHttps, verifiedSessionId(c)) }));

sessionRoutes.get("/bootstrap", async (c) => {
  warmSignIns();
  return c.json(await bootstrap());
});

const MAX_SSE_STREAMS = 16;
const MAX_SSE_PER_SESSION = 8;
const MAX_SSE_QUEUE = 500;
const SSE_VALID_CHECK_MS = 15_000;

sessionRoutes.get("/events", (c) => {
  const counts = activeStreamCount(c);
  if (counts.total >= MAX_SSE_STREAMS || counts.forSession >= MAX_SSE_PER_SESSION) {
    return c.json({ error: "Too many open event streams. Close an extra tab and try again." }, 429);
  }
  return streamSSE(c, async (stream) => {
    warmSignIns();
    let open = true;
    const queue: ServerEvent[] = [];
    let wake: (() => void) | null = null;
    const enqueue = (event: ServerEvent) => {
      if (!open) return;
      // A dropped event would leave this tab stale. Reconnect with a new ticket and resync.
      if (queue.length >= MAX_SSE_QUEUE) return close();
      queue.push(event);
      wake?.();
    };
    // Live media and approval cards have exactly one recipient and never use the shared chat bus.
    const browserId = verifiedSessionId(c);
    const owner = browserId && !resolveRequestOrigin(c).isHttps
      ? attachLiveOwner(browserId, event => enqueue({ type: "live.desktop", event }))
      : undefined;
    queue.push({ type: "hello", liveOwner: owner?.token, pendingPermission });
    const unsubscribe = subscribe(uid, (event) => {
      if (event.type !== "live.desktop" && event.type !== "hello") enqueue(event);
    });
    const close = () => {
      if (!open) return;
      open = false;
      owner?.close();
      queue.length = 0;
      unsubscribe();
      wake?.();
      // Ends a write that waits for a tab that no longer reads, so its place is free at once.
      stream.abort();
    };
    const unregister = registerStream(c, close);
    stream.onAbort(close);
    try {
      if (!(await streamSessionValid(c)) || !open) return;
      let lastChecked = Date.now();
      while (open) {
        const now = Date.now();
        if (now - lastChecked >= SSE_VALID_CHECK_MS) {
          lastChecked = now;
          if (!(await streamSessionValid(c)) || !open) break;
        }
        const event = queue.shift();
        if (event) {
          await stream.writeSSE({ data: JSON.stringify(event) });
          continue;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, SSE_VALID_CHECK_MS);
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = null;
        if (open && !queue.length) {
          lastChecked = Date.now();
          if (!(await streamSessionValid(c)) || !open) break;
          await stream.writeSSE({ event: "ping", data: "" });
        }
      }
    } finally {
      unregister();
      close();
    }
  });
});
