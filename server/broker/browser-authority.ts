// Vault Broker authority for Gate 1 Hosted Chromium (supervised).
//
// Security invariants enforced outside the runtime sandbox:
// - Strictly 1 disposable Gondolin Browser VM globally (`MAX_BROWSER_SESSIONS = 1`); never shared across chats/tasks.
// - Raw guest HTTP/TLS parsing runs in a separate `(deny default)` + offline worker (`browser-proxy-worker.mjs`).
// - Explicit broker-owned live send grant required on EVERY request (pre-DNS and post-TLS-handshake).
// - Web Policy for every request, plus exact site approval or a verified resource request under an opted-in site.
// - Single controlling paired session (`controllerSessionId`) with renewable presence heartbeat; priority Stop for any session.
// - `modeEpoch` fencing: drains/cancels in-flight agent work before takeover, drops stale input, clears frames & refs on change.
import { type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import { BrowserCookieSession, browserCookieSites, clearBrowserCookies } from "./browser-cookies.ts";
import { BrowserPermissions } from "./browser-permissions.ts";
import {
  beginBrowserNavigation, clearResourceNotices, executePointerAction, noteBlockedOrigin, pauseBrowserScope, requestBrowserFrame, resumeAgentScope, subscribeToFrames,
  initialBrowserMetrics, sendGuestCommand, revokeBrowserScope, uploadCommand, closeCrashedBrowser, handleGuestFrame, sanitizeSelectResult, scrollCommand, snapshotCommand, snapshotResult,
  reviewBrowserAction, type BrowserAgentAction, type BrowserUpload,
} from "./browser-actions.ts";
import { browserAddress, browserToolPolicy, isBrowserPageAction, type BrowserNavigation, type BrowserSessionGrant } from "../../shared/browser-navigation.ts";
import { browserEgressPoolStats, dispatchBrowser } from "../egress/dispatch.ts";
import { browserPace, launchBrowserGuest, type BrowserGuestHandle, type BrowserImageStatus } from "../guest/browser-launch.ts";
import { spawnWrapped, wrapEgressWorkerCommand } from "../security/process-sandbox.ts";
import { assertPublicHostLiteral } from "../security/ssrf.ts";
import { attachJsonLineReader } from "../workers/framing.mjs";
import {
  applyPageResult, bootBrowserVmSession,
  BROWSER_IDLE_TIMEOUT_MS, BROWSER_PRESENCE_TTL_MS, BROWSER_STALE_FRAME_MS,
  BROWSER_MAX_APPROVED_ORIGINS, BROWSER_MAX_BANDWIDTH_BPS, BROWSER_MAX_STEPS_PER_TURN,
  dispatchBrowserProxyRequest,
  MAX_BROWSER_SESSIONS,
  normalizeOrigin, snapshotOfScope,
  type ActiveScope as GuestScope,
  type BrowserAuthorityTestHooks,
  type BrowserDispatchFn,
  type BrowserMode, type BrowserPauseReason, type BrowserSessionSnapshot,
} from "./browser-egress-gate.ts";
import type { BrowserElementRef } from "../security/browser-use.ts";
import { BrowserGuestInstaller, type BrowserInstallStatus } from "./browser-guest-installer.ts";
import type { BrokerWebPolicyOwner } from "./web-policy-owner.ts";

export {
  MAX_BROWSER_SESSIONS, BROWSER_PRESENCE_TTL_MS, BROWSER_IDLE_TIMEOUT_MS,
  BROWSER_STALE_FRAME_MS, BROWSER_MAX_STEPS_PER_TURN, BROWSER_MAX_BANDWIDTH_BPS,
  type BrowserAuthorityTestHooks, type BrowserDispatchFn, type BrowserElementRef, type BrowserInstallStatus,
  type BrowserMode, type BrowserPauseReason, type BrowserSessionSnapshot,
};

const BROWSER_PROXY_WORKER_PATH = fileURLToPath(new URL("../egress/browser-proxy-worker.mjs", import.meta.url));
const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

type ActiveScope = GuestScope & { cookies: BrowserCookieSession; image: BrowserImageStatus };

export class BrowserAuthority {
  private active: ActiveScope | null = null;
  private startingOrigins?: Set<string>;
  private startingPermissions?: BrowserPermissions;
  private startingImage?: BrowserImageStatus;
  private lastStopDurationMs: number | null = null;
  private readonly launchGuestImpl: (dataDir: string) => BrowserGuestHandle | Promise<BrowserGuestHandle>;
  private readonly hasCustomLauncher: boolean;
  private readonly spawnProxyWorkerImpl: (dataDir: string) => ChildProcess;
  private readonly dispatchBrowserImpl: BrowserDispatchFn;
  private readonly installer: BrowserGuestInstaller;
  private readonly presenceTtlMs: number;
  private readonly maxBandwidthBps: number;

  constructor(
    private readonly dataDir: string,
    private readonly webPolicy: BrokerWebPolicyOwner,
    private readonly vault: EncryptedVaultStore,
    hooks: BrowserAuthorityTestHooks = {},
    private readonly transactions?: import("./transaction.ts").TransactionReview,
  ) {
    this.launchGuestImpl = hooks.launchGuest ?? launchBrowserGuest;
    this.hasCustomLauncher = Boolean(hooks.launchGuest);
    this.spawnProxyWorkerImpl =
      hooks.spawnProxyWorker ??
      ((dir) => {
        const wrapped = wrapEgressWorkerCommand(BROWSER_PROXY_WORKER_PATH, {
          dataDir: dir,
          nodeArgs: ["--max-old-space-size=256"],
        });
        return spawnWrapped(wrapped, { cwd: "/", stdio: ["pipe", "pipe", "pipe", "pipe"] });
      });
    this.dispatchBrowserImpl = hooks.dispatchBrowser ?? dispatchBrowser;
    this.installer = new BrowserGuestInstaller(this.dataDir, this.webPolicy, {
      ...(hooks.getImageStatus ? { getImageStatus: hooks.getImageStatus } : {}),
      ...hooks.installer,
    });
    this.presenceTtlMs = hooks.presenceTtlMs ?? BROWSER_PRESENCE_TTL_MS;
    this.maxBandwidthBps = hooks.maxBandwidthBps ?? BROWSER_MAX_BANDWIDTH_BPS;
  }

  status() {
    // Display the running VM's verified image. Rehashing it during a focus
    // refresh can block the broker past its own heartbeat deadline.
    const image = this.active?.image ?? this.startingImage ?? this.installer.imageStatus();
    return {
      image,
      install: this.installer.getStatus(image),
      active: this.active && !this.active.stopped ? snapshotOfScope(this.active) : null,
      egressPool: browserEgressPoolStats(),
      lastStopDurationMs: this.lastStopDurationMs,
      maxSessions: MAX_BROWSER_SESSIONS,
    };
  }

  cookieSettings() {
    return { sites: browserCookieSites(this.vault), scopeId: this.active?.scopeId ?? null };
  }

  clearCookies(site: unknown) {
    if (this.active || this.startingImage) throw new Error("Stop Hosted Browser before clearing cookies.");
    clearBrowserCookies(this.vault, site);
  }

  installImage(): BrowserInstallStatus {
    return this.installer.startInstall();
  }

  cancelInstall(): BrowserInstallStatus {
    return this.installer.cancel();
  }

  async removeImage(): Promise<BrowserInstallStatus> {
    await this.stop();
    return this.installer.remove();
  }

  getActiveForChat(chatId: string): BrowserSessionSnapshot | null {
    if (!this.active || this.active.stopped || this.active.chatId !== chatId) return null;
    return snapshotOfScope(this.active);
  }

  private broadcastState(scope: ActiveScope) {
    const state = snapshotOfScope(scope);
    for (const sub of scope.subscribers) {
      try { sub.send({ type: "state", state }); } catch { /* Cleaned up on close. */ }
    }
  }

  private assertScope(scopeId: unknown): ActiveScope {
    if (typeof scopeId !== "string" || !this.active || this.active.scopeId !== scopeId || this.active.stopped) {
      throw new Error("Hosted browser session is not active.");
    }
    return this.active;
  }

  private assertController(scope: ActiveScope, sessionId: unknown): void {
    if (typeof sessionId !== "string" || !sessionId) {
      throw new Error("A paired supervising browser session is required.");
    }
    if (scope.controllerSessionId === null) {
      scope.controllerSessionId = sessionId;
      return;
    }
    if (scope.controllerSessionId !== sessionId) {
      throw new Error("Another paired browser session is supervising this hosted browser.");
    }
  }

  private pauseScope(scope: ActiveScope, reason: BrowserPauseReason) {
    pauseBrowserScope(scope, reason, () => this.broadcastState(scope));
  }

  private recordBlockedOrigin(scope: ActiveScope, origin: string, reason: string, hardDenied: boolean, destination?: string) {
    noteBlockedOrigin(scope, origin, reason, hardDenied, destination);
    this.broadcastState(scope);
  }

  private assertLiveScope(scope: ActiveScope): void {
    if (scope.stopped || scope.closing || scope.abort.signal.aborted) {
      throw new Error("Hosted browser session is closed.");
    }
    if (scope.mode === "paused") throw new Error("Hosted browser is paused.");
    if (scope.mode === "takeover") {
      if (!scope.supervisorVisible || Date.now() > scope.presenceExpiresAt) {
        this.pauseScope(scope, !scope.supervisorVisible ? "visibility-lost" : "presence-expired");
        throw new Error("Supervisor presence expired; hosted browser paused.");
      }
      return;
    }
    if (!scope.turnActive) {
      throw new Error("No active browser turn or supervision takeover authorizes network traffic.");
    }
  }

  assertLiveSendGrant(scope: ActiveScope, url: URL, method: string, destination?: string, dependency = false): void {
    this.assertLiveScope(scope);
    assertPublicHostLiteral(url);
    const policy = this.webPolicy.evaluateBrowserPolicy(url.href, method);
    if (policy.decision === "deny") {
      this.recordBlockedOrigin(scope, url.origin, policy.reason, true, destination);
      throw new Error(policy.reason);
    }
    if (!dependency && !scope.approvedOrigins.has(url.origin)) {
      this.recordBlockedOrigin(scope, url.origin, "Origin not approved for this browser session.", false, destination);
      throw new Error(`Destination origin ${url.origin} requires explicit approval.`);
    }
  }

  private allowOrigin(scope: ActiveScope, origin: string) {
    if (scope.approvedOrigins.has(origin)) return;
    scope.approvedOrigins.add(origin);
    void scope.cookies.include(scope).catch(() => this.stop(scope.scopeId));
  }

  setSessionPermission(params: { scopeId: string; controllerSessionId: string; kind: "actions" | "resources";
    origin: string; enabled: boolean; revision: number }) {
    const scope = this.assertScope(params.scopeId);
    this.assertController(scope, params.controllerSessionId);
    if (scope.permissions.revision !== params.revision) throw new Error("Browser permissions changed.");
    if (params.kind === "resources" && (normalizeOrigin(scope.currentUrl) !== params.origin ||
        !scope.approvedOrigins.has(params.origin))) throw new Error("The approved page changed.");
    scope.permissions.update(params.kind, params.origin, params.enabled);
    if (params.kind === "resources" && params.enabled) clearResourceNotices(scope, params.origin);
    this.broadcastState(scope);
    return snapshotOfScope(scope);
  }

  updateSavedResources(origin: string, enabled: boolean) {
    if (normalizeOrigin(origin) !== origin ||
        (enabled && this.webPolicy.evaluateBrowserPolicy(origin + "/", "GET").decision === "deny")) throw new Error("Invalid resource permission.");
    const scope = this.active;
    const permissions = scope?.permissions ?? this.startingPermissions;
    if (enabled && permissions?.resources.has(origin)) return;
    permissions?.update("resources", origin, enabled);
    if (scope && enabled) clearResourceNotices(scope, origin);
    if (scope) this.broadcastState(scope);
  }

  updateSavedOrigin(origin: string, enabled: boolean) {
    if (normalizeOrigin(origin) !== origin) throw new Error("Invalid origin.");
    const scope = this.active;
    if (enabled) {
      const policy = this.webPolicy.evaluateBrowserPolicy(origin + "/", "GET");
      if (policy.decision === "deny") throw new Error(policy.reason);
      this.startingOrigins?.add(origin);
      if (!scope) return;
      scope.savedOrigins.add(origin);
      this.allowOrigin(scope, origin);
      if (!scope.blockedOrigins.get(origin)?.hardDenied) scope.blockedOrigins.delete(origin);
    } else {
      this.startingOrigins?.delete(origin);
      if (!scope) return;
      scope.savedOrigins.delete(origin);
      scope.approvedOrigins.delete(origin);
      scope.permissions.resetRequests();
    }
    this.broadcastState(scope);
  }

  async begin(params: {
    chatId: string;
    initialOrigin: string;
    savedOrigins?: string[];
    savedResources?: string[];
    expectedScope?: string | null;
    expectedRevision?: number;
    grant?: BrowserSessionGrant;
    controllerSessionId?: string | null;
    signal?: AbortSignal;
  }): Promise<BrowserSessionSnapshot> {
    if (!VALID_ID_RE.test(params.chatId)) throw new Error("Invalid chat identifier.");
    const origin = normalizeOrigin(params.initialOrigin);
    const initialPolicy = this.webPolicy.evaluateBrowserPolicy(origin + "/", "GET");
    if (initialPolicy.decision === "deny") throw new Error(initialPolicy.reason);
    if (params.expectedScope !== undefined && (this.active?.scopeId ?? null) !== params.expectedScope) throw new Error("Browser session changed.");
    if (this.active?.stopped) throw new Error("Hosted browser is stopping.");
    if (this.active) {
      if (this.active.chatId === params.chatId) {
        if (this.active.approvedOrigins.size - this.active.savedOrigins.size >= BROWSER_MAX_APPROVED_ORIGINS && !this.active.approvedOrigins.has(origin)) {
          throw new Error("Too many approved origins in one browser session.");
        }
        if (params.expectedRevision !== undefined && params.expectedRevision !== this.active.permissions.revision) throw new Error("Permissions changed.");
        this.active.permissions.grant(this.active.scopeId, origin, params.grant);
        this.allowOrigin(this.active, origin);
        this.active.blockedOrigins.delete(origin);
        const scope = this.active;
        scope.turnActive = true;
        scope.lastActivityAt = Date.now();
        if (!resumeAgentScope(scope, this.presenceTtlMs, () => this.broadcastState(scope), scope.lastActivityAt)) {
          this.broadcastState(scope);
        }
        return snapshotOfScope(scope);
      }
      throw new Error("Another hosted browser session is already active. Stop it before starting a new one.");
    }
    if (this.startingImage) throw new Error("Hosted browser VM is already starting.");
    const image = this.hasCustomLauncher ? this.installer.imageStatus() : this.installer.requireReady();
    const savedOrigins = new Set((params.savedOrigins ?? []).slice(0, 256).filter(site => {
      try { return normalizeOrigin(site) === site && this.webPolicy.evaluateBrowserPolicy(site + "/", "GET").decision !== "deny"; }
      catch { return false; }
    }));
    const permissions = new BrowserPermissions(params.savedResources);
    permissions.grant(null, origin, params.grant);
    this.startingPermissions = permissions;
    this.startingOrigins = savedOrigins;
    this.startingImage = image;
    const startedAt = Date.now(), pace = browserPace(image.hardwareAccel.engine);
    try {
      const cookies = new BrowserCookieSession(this.vault);
      const { proxyWorker, guest, readyInfo } = await bootBrowserVmSession({
        dataDir: this.dataDir,
        signal: params.signal,
        pace,
        spawnProxyWorkerImpl: this.spawnProxyWorkerImpl,
        launchGuestImpl: this.launchGuestImpl,
        onPostBootGuestLine: (g, line) => {
          if (this.active && this.active.guest === g) {
            const current = this.active;
            try {
              handleGuestFrame(current, JSON.parse(line) as Record<string, unknown>, this.maxBandwidthBps,
                () => this.broadcastState(current), () => void this.stop(current.scopeId));
            } catch {
              void this.stop(current.scopeId);
            }
          }
        },
      });
      const now = Date.now();
      const scope: ActiveScope = {
        cookies, permissions, image, pace,
        scopeId: randomUUID(), chatId: params.chatId,
        controllerSessionId: params.controllerSessionId ?? null,
        mode: "agent",
        modeEpoch: 1,
        docEpoch: readyInfo.docEpoch,
        navigationEpoch: 0,
        pauseReason: null,
        turnActive: true,
        supervisorVisible: true,
        presenceExpiresAt: now + this.presenceTtlMs,
        lastActivityAt: now,
        lastAckedFrameSeq: 0,
        lastAckedAt: now,
        lastInputSeq: 0,
        reloading: false,
        stepsThisTurn: 0,
        currentUrl: "about:blank",
        currentTitle: "",
        viewport: readyInfo.viewport,
        savedOrigins,
        approvedOrigins: new Set([origin, ...savedOrigins]),
        blockedOrigins: new Map(),
        refs: new Map(),
        abort: new AbortController(),
        agentAbort: null,
        inFlightAgent: null,
        stopped: false, closing: false,
        guest, proxyWorker,
        nextCmdId: 1,
        pendingCommands: new Map(),
        latestFrame: null,
        frameSeq: 0,
        subscribers: new Set(),
        bandwidthSamples: [],
        qualityLowSince: null,
        currentQuality: 60,
        metrics: initialBrowserMetrics(now - startedAt, readyInfo),
        watchdog: setInterval(() => this.tickWatchdog(scope), 2_500),
      };
      scope.watchdog.unref();

      attachJsonLineReader(
        proxyWorker.stdout!,
        (line) => {
          try {
            const parsed = JSON.parse(line) as { op?: unknown };
            if (parsed.op === "http_request") {
              void dispatchBrowserProxyRequest(
                {
                  dataDir: this.dataDir,
                  webPolicy: this.webPolicy,
                  dispatchBrowserImpl: this.dispatchBrowserImpl,
                  proxyWorker: scope.proxyWorker,
                  abortSignal: scope.abort.signal,
                  isStopped: () => scope.stopped,
                  page: scope,
                  metrics: scope.metrics,
                  assertLiveSendGrant: (u, m, dest, resource) => this.assertLiveSendGrant(scope, u, m, dest, resource),
                  recordBlockedOrigin: (o, r, hd, dest) => this.recordBlockedOrigin(scope, o, r, hd, dest),
                },
                parsed,
              );
            }
          } catch {
            void this.stop(scope.scopeId);
          }
        },
        { maxFrameBytes: 18 * 1024 * 1024, onOverflow: () => void this.stop(scope.scopeId) },
      );

      proxyWorker.once("close", () => { if (!scope.stopped) void this.stop(scope.scopeId); });
      guest.child.once("close", () => { if (!scope.stopped) void this.stop(scope.scopeId); });

      this.active = scope;
      try {
        await cookies.include(scope);
        if (scope.stopped || params.signal?.aborted) throw new Error();
      } catch {
        await this.stop(scope.scopeId);
        throw new Error("Could not start Hosted Browser with saved cookies.");
      }
      return snapshotOfScope(scope);
    } finally {
      this.startingOrigins = undefined;
      this.startingPermissions = undefined;
      this.startingImage = undefined;
    }
  }

  private async saveCookies(scope: ActiveScope) {
    const failed = await scope.cookies.checkpoint(scope).then(() => false, () => true);
    if (scope.stopped || !!scope.cookieSyncFailed === failed) return;
    scope.cookieSyncFailed = failed;
    this.broadcastState(scope);
  }

  private tickWatchdog(scope: ActiveScope) {
    if (scope.stopped) return;
    const now = Date.now();
    if (now - scope.lastActivityAt > BROWSER_IDLE_TIMEOUT_MS) {
      void this.stop(scope.scopeId);
      return;
    }
    void this.saveCookies(scope);
    if (scope.mode === "takeover") {
      if (!scope.supervisorVisible) this.pauseScope(scope, "visibility-lost");
      else if (now > scope.presenceExpiresAt) this.pauseScope(scope, "presence-expired");
      else if (scope.subscribers.size > 0 && scope.frameSeq > scope.lastAckedFrameSeq + 15 && now - scope.lastAckedAt > BROWSER_STALE_FRAME_MS) {
        this.pauseScope(scope, "stale-frames");
      }
    }
  }

  setTurnActive(chatId: string, active: boolean): void {
    if (!this.active || this.active.stopped || this.active.chatId !== chatId) return;
    this.active.turnActive = active;
    if (active) this.active.stepsThisTurn = 0;
    else if (this.active.mode === "agent") this.active.agentAbort?.abort();
    this.broadcastState(this.active);
  }

  heartbeat(params: {
    scopeId: string; controllerSessionId: string;
    visible: boolean; lastFrameSeq?: number; requestFrame?: boolean;
  }): BrowserSessionSnapshot {
    const scope = this.assertScope(params.scopeId);
    this.assertController(scope, params.controllerSessionId);
    const now = Date.now();
    scope.supervisorVisible = params.visible === true;
    scope.lastActivityAt = now;
    if (Number.isInteger(params.lastFrameSeq) && (params.lastFrameSeq as number) >= scope.lastAckedFrameSeq) {
      scope.lastAckedFrameSeq = params.lastFrameSeq as number;
      scope.lastAckedAt = now;
    }
    if (scope.supervisorVisible) {
      scope.presenceExpiresAt = now + this.presenceTtlMs;
      resumeAgentScope(scope, this.presenceTtlMs, () => this.broadcastState(scope), now);
    } else if (scope.mode === "takeover") {
      this.pauseScope(scope, "visibility-lost");
    }
    if (params.requestFrame) requestBrowserFrame(scope);
    return snapshotOfScope(scope);
  }

  approveOrigin(params: {
    scopeId: string;
    origin: string;
    controllerSessionId?: string | null;
  }): BrowserSessionSnapshot {
    const scope = this.assertScope(params.scopeId);
    if (params.controllerSessionId !== undefined && params.controllerSessionId !== null) {
      this.assertController(scope, params.controllerSessionId);
    }
    const origin = normalizeOrigin(params.origin);
    const policy = this.webPolicy.evaluateBrowserPolicy(origin + "/", "GET");
    if (policy.decision === "deny") {
      this.recordBlockedOrigin(scope, origin, policy.reason, true);
      throw new Error(policy.reason);
    }
    if (!scope.approvedOrigins.has(origin) && scope.approvedOrigins.size - scope.savedOrigins.size >= BROWSER_MAX_APPROVED_ORIGINS) {
      throw new Error("Maximum approved origins reached for this browser session.");
    }
    this.allowOrigin(scope, origin);
    scope.blockedOrigins.delete(origin);
    scope.lastActivityAt = Date.now();
    this.broadcastState(scope);
    return snapshotOfScope(scope);
  }

  async setMode(params: {
    scopeId: string;
    controllerSessionId: string;
    mode: BrowserMode;
    reason?: BrowserPauseReason;
  }): Promise<BrowserSessionSnapshot> {
    const scope = this.assertScope(params.scopeId);
    this.assertController(scope, params.controllerSessionId);
    const next = params.mode;
    if (next !== "agent" && next !== "takeover" && next !== "paused") {
      throw new Error("Invalid browser supervision mode.");
    }
    const prev = scope.mode;
    if (prev !== "paused") scope.resumeTakeover = prev === "takeover";
    scope.modeEpoch++;
    scope.lastInputSeq = 0;
    scope.refs.clear();
    scope.latestFrame = null;
    scope.lastActivityAt = Date.now();

    if (next === "takeover" || next === "paused") {
      scope.agentAbort?.abort();
      if (scope.inFlightAgent) {
        await Promise.race([scope.inFlightAgent.catch(() => {}), new Promise<void>((r) => setTimeout(r, 2_000))]);
      }
      scope.mode = next;
      scope.pauseReason = next === "paused" ? (params.reason ?? "user-paused") : null;
      if (next === "paused") scope.permissions.resetRequests();
      if (next === "takeover") {
        scope.supervisorVisible = true;
        scope.presenceExpiresAt = Date.now() + this.presenceTtlMs;
      }
    } else {
      scope.supervisorVisible = true;
      scope.presenceExpiresAt = Date.now() + this.presenceTtlMs;
      scope.mode = "agent";
      scope.pauseReason = null;
      scope.resumeTakeover = false;
    }
    this.broadcastState(scope);
    if (prev === "takeover") void this.saveCookies(scope);
    // Mode changes intentionally invalidate cached frames. Static pages won't emit a new one on their own.
    if (next !== "paused" && !scope.stopped) {
      await sendGuestCommand(scope, { op: "capture_frame" }, { timeoutMs: 5_000 }).catch(() => {});
    }
    return snapshotOfScope(scope);
  }

  private historyCommand(scope: ActiveScope, direction: "back" | "forward" | "reload") {
    if (direction === "back" || direction === "forward") return { op: "navigate", direction };
    if (direction !== "reload") throw new Error("Invalid browser navigation.");
    // A native Chromium reload can resubmit a sign-in POST. Both controllers
    // may only reopen the broker's current, still-approved address as a GET.
    const target = browserAddress(scope.currentUrl);
    if (!target || target.href !== scope.currentUrl) throw new Error("Invalid browser address.");
    this.assertLiveSendGrant(scope, target, "GET");
    return { op: "open", url: target.href, reload: true };
  }

  async navigatePage(params: {
    scopeId: string; controllerSessionId: string; modeEpoch: number; docEpoch: number;
    navigation: BrowserNavigation;
  }) {
    const scope = this.assertScope(params.scopeId);
    this.assertController(scope, params.controllerSessionId);
    if (scope.mode !== "takeover" || scope.modeEpoch !== params.modeEpoch || scope.docEpoch !== params.docEpoch || scope.reloading) {
      throw new Error("Take control of the current page before navigating.");
    }
    this.assertLiveScope(scope);
    const nav = params.navigation;
    let command: Record<string, unknown>;
    if (nav.direction !== "open") {
      command = this.historyCommand(scope, nav.direction);
    } else {
      const target = browserAddress(nav.url);
      if (!target) throw new Error("Invalid browser address.");
      normalizeOrigin(target.href);
      if (nav.approvedOrigin === target.origin && !scope.approvedOrigins.has(target.origin)) {
        const policy = this.webPolicy.evaluateBrowserPolicy(target.href, "GET");
        if (policy.decision === "deny") throw new Error(policy.reason);
        this.approveOrigin({ scopeId: scope.scopeId, controllerSessionId: params.controllerSessionId, origin: target.origin });
      }
      this.assertLiveSendGrant(scope, target, "GET");
      command = { op: "open", url: target.href };
    }
    beginBrowserNavigation(scope);
    scope.lastActivityAt = Date.now();
    scope.reloading = true;
    try {
      const result = await sendGuestCommand(scope, command).catch(error => closeCrashedBrowser(error, () => this.stop(scope.scopeId)));
      applyPageResult(scope, result);
      this.broadcastState(scope);
      return snapshotOfScope(scope);
    } finally {
      scope.reloading = false;
    }
  }

  async sendTakeoverInput(params: {
    scopeId: string;
    controllerSessionId: string;
    modeEpoch: number;
    docEpoch?: number;
    seq: number;
    events: unknown[];
  }): Promise<{ accepted: boolean; droppedReason?: string; modeEpoch: number }> {
    const scope = this.assertScope(params.scopeId);
    this.assertController(scope, params.controllerSessionId);
    if (scope.mode !== "takeover") return { accepted: false, droppedReason: "not-in-takeover", modeEpoch: scope.modeEpoch };
    if (!Number.isInteger(params.modeEpoch) || params.modeEpoch !== scope.modeEpoch) {
      return { accepted: false, droppedReason: "stale-mode-epoch", modeEpoch: scope.modeEpoch };
    }
    if (scope.reloading || (params.docEpoch !== undefined && params.docEpoch !== scope.docEpoch)) {
      return { accepted: false, droppedReason: "page-changed", modeEpoch: scope.modeEpoch };
    }
    if (!Number.isInteger(params.seq) || params.seq <= scope.lastInputSeq) {
      return { accepted: false, droppedReason: "out-of-order-seq", modeEpoch: scope.modeEpoch };
    }
    if (!Array.isArray(params.events) || params.events.length === 0 || params.events.length > 64) {
      throw new Error("Invalid browser input batch.");
    }
    scope.lastInputSeq = params.seq;
    scope.lastActivityAt = Date.now();
    scope.presenceExpiresAt = Date.now() + this.presenceTtlMs;
    const t0 = Date.now();
    await sendGuestCommand(scope, { op: "takeover_input", events: params.events }, { timeoutMs: 10_000 });
    scope.metrics.lastInputLatencyMs = Math.max(0, Date.now() - t0);
    return { accepted: true, modeEpoch: scope.modeEpoch };
  }

  async sendPrivateInput(params: {
    scopeId: string; controllerSessionId: string; modeEpoch: number; docEpoch: number; origin: string;
  } & ({ field: "username" | "password"; value: string } | { pickerId: number; files: BrowserUpload["files"] })) {
    const scope = this.assertScope(params.scopeId);
    this.assertController(scope, params.controllerSessionId);
    if (scope.mode !== "takeover" || scope.modeEpoch !== params.modeEpoch || scope.docEpoch !== params.docEpoch ||
        scope.reloading || normalizeOrigin(scope.currentUrl) !== params.origin) throw new Error("Take control of this page first.");
    this.assertLiveSendGrant(scope, new URL(scope.currentUrl), "GET");
    scope.lastActivityAt = Date.now();
    const cmd = "field" in params
      ? { op: "fill_login", expectedDocEpoch: scope.docEpoch, origin: params.origin, field: params.field, value: params.value }
      : uploadCommand(scope, params);
    if ("files" in params && this.transactions) {
      await this.transactions.browser(scope.currentUrl, cmd, scope.abort.signal, { scopeId: scope.scopeId, sessionActions: false, refs: scope.refs });
      this.assertController(scope, params.controllerSessionId);
      if (scope.mode !== "takeover" || scope.modeEpoch !== params.modeEpoch || scope.docEpoch !== params.docEpoch ||
          scope.reloading || normalizeOrigin(scope.currentUrl) !== params.origin) throw new Error("The upload destination changed.");
      this.assertLiveSendGrant(scope, new URL(scope.currentUrl), "GET");
    }
    await sendGuestCommand(scope, cmd);
    return { ok: true };
  }

  getRef(scopeId: string, ref: string): BrowserElementRef | undefined {
    return this.assertScope(scopeId).refs.get(ref);
  }

  async runAgentAction(params: {
    scopeId: string;
    grant?: BrowserSessionGrant;
    sessionRevision?: number;
    action: BrowserAgentAction;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>> {
    const scope = this.assertScope(params.scopeId);
    resumeAgentScope(scope, this.presenceTtlMs, () => this.broadcastState(scope));
    if (scope.mode !== "agent") {
      throw new Error(
        scope.mode === "takeover"
          ? "The user is currently controlling the browser. Wait until control is handed back."
          : scope.resumeTakeover
            ? "The user was controlling the browser when it paused. Wait until they resume and hand control back."
            : `Hosted browser is paused (${scope.pauseReason ?? "inactive"}).`,
      );
    }
    if (scope.inFlightAgent) throw new Error("Another browser action is already running.");
    const action = params.action.op === "snapshot" ? snapshotCommand(params.action) : params.action;
    if (++scope.stepsThisTurn > BROWSER_MAX_STEPS_PER_TURN) {
      throw new Error("Hosted browser reached its step limit for this turn.");
    }
    scope.lastActivityAt = Date.now();
    scope.turnActive = true;

    if (!["open", "navigate", "snapshot", "click", "pointer", "type", "upload", "select", "press", "scroll"].includes(action.op)) {
      throw new Error("Unknown browser action.");
    }
    if (action.op === "upload" || action.op === "pointer" || ("origin" in action && action.origin)) {
      if (action.origin !== normalizeOrigin(scope.currentUrl) || scope.docEpoch !== action.docEpoch) throw new Error("The page changed before this action.");
      this.assertLiveSendGrant(scope, new URL(scope.currentUrl), "GET");
    }
    if (action.op === "open") {
      const origin = normalizeOrigin(action.url);
      const policy = this.webPolicy.evaluateBrowserPolicy(action.url, "GET");
      if (policy.decision === "deny") {
        this.recordBlockedOrigin(scope, origin, policy.reason, true);
        throw new Error(policy.reason);
      }
      if (!scope.approvedOrigins.has(origin)) throw new Error(`Destination origin ${origin} has not been approved.`);
    } else if (action.op === "click" || action.op === "type" || action.op === "select") {
      const meta = scope.refs.get(action.ref);
      if (!meta) throw new Error("Element reference is missing or invalidated. Take a fresh browser_snapshot first.");
      if (action.op === "select" && meta.tag && meta.tag !== "select") {
        throw new Error("Target is not a native <select>. Click it with browser_click, then inspect options with browser_snapshot.");
      }
      if (action.op === "type") {
        if (meta.isPassword) throw new Error("Typing into password fields is disabled. Ask the user to take control instead.");
        if (meta.readonly || meta.disabled) throw new Error("Target field is read-only or disabled.");
      }
    }

    if (params.sessionRevision !== undefined && (!scope.permissions.actions || scope.permissions.revision !== params.sessionRevision)) {
      throw new Error("Session permission changed. Review the action again.");
    }
    if (params.grant) {
      const origin = normalizeOrigin(scope.currentUrl);
      const policy = browserToolPolicy("browser_" + action.op);
      if (params.grant.choice.resources || !isBrowserPageAction(policy) || !scope.approvedOrigins.has(origin)) throw new Error("Page changed.");
      scope.permissions.grant(scope.scopeId, origin, params.grant);
      this.broadcastState(scope);
    }
    const history = action.op === "navigate" ? this.historyCommand(scope, action.direction) : undefined;
    const scrollCmd = action.op === "scroll" ? scrollCommand(scope, action) : undefined;
    if (action.op === "open" || action.op === "navigate") beginBrowserNavigation(scope);
    // The guest replaces the page's markers even if the snapshot later fails.
    if (action.op === "snapshot") scope.refs.clear();
    const agentAbort = new AbortController();
    scope.agentAbort = agentAbort;
    const combinedSignal = params.signal
      ? AbortSignal.any([scope.abort.signal, agentAbort.signal, params.signal])
      : AbortSignal.any([scope.abort.signal, agentAbort.signal]);
    const expectedDocEpoch = scope.docEpoch;

    const work = (async () => {
      if (this.transactions) await reviewBrowserAction(scope, action, this.transactions, combinedSignal);
      const result = action.op === "pointer"
        ? await executePointerAction(scope, action, expectedDocEpoch, combinedSignal)
        : await sendGuestCommand<Record<string, unknown>>(scope, action.op === "upload" ? uploadCommand(scope, action) :
            action.op === "click" || action.op === "type" || action.op === "select" || action.op === "press"
              ? { ...action, expectedDocEpoch }
              : scrollCmd ?? history ?? { ...action }, { timeoutMs: 30_000, isAgent: true, signal: combinedSignal });
      applyPageResult(scope, result);
      if (action.op === "snapshot") return snapshotResult(scope, action, result);
      this.broadcastState(scope);
      return { ...result, ...(action.op === "select" ? sanitizeSelectResult(result) : {}), url: scope.currentUrl, title: scope.currentTitle, docEpoch: scope.docEpoch };
    })();

    scope.inFlightAgent = work.then(() => undefined, () => undefined);
    try {
      return await work.catch(error => closeCrashedBrowser(error, () => this.stop(scope.scopeId)));
    } finally {
      if (scope.agentAbort === agentAbort) scope.agentAbort = null;
      scope.inFlightAgent = null;
    }
  }

  subscribe(params: {
    scopeId: string;
    controllerSessionId: string;
    signal: AbortSignal;
    send: (event: Record<string, unknown>) => void;
  }): Promise<void> {
    const scope = this.assertScope(params.scopeId);
    this.assertController(scope, params.controllerSessionId);
    scope.supervisorVisible = true;
    scope.presenceExpiresAt = Date.now() + this.presenceTtlMs;
    resumeAgentScope(scope, this.presenceTtlMs, () => this.broadcastState(scope));

    return subscribeToFrames(scope, params, () => {
      if (scope.mode === "takeover") this.pauseScope(scope, "disconnected");
    });
  }

  async stop(scopeId?: string): Promise<{ stopped: boolean; stopDurationMs: number | null }> {
    const scope = this.active;
    if (!scope || (scopeId && scope.scopeId !== scopeId)) {
      return { stopped: false, stopDurationMs: this.lastStopDurationMs };
    }
    if (scope.stopped) return { stopped: true, stopDurationMs: scope.metrics.stopDurationMs };
    const t0 = Date.now();
    revokeBrowserScope(scope);
    await scope.cookies.checkpoint(scope, true).catch(() => { /* Keep the last good snapshot on VM failure. */ });
    try { scope.proxyWorker.kill("SIGKILL"); } catch { /* Already exited. */ }
    try { scope.guest.kill(); } catch { /* Already exited. */ }
    if (this.active === scope) this.active = null;

    await Promise.race([scope.guest.shutdownComplete.catch(() => {}), new Promise<void>((r) => setTimeout(r, 5_000))]);
    const duration = Math.max(0, Date.now() - t0);
    scope.metrics.stopDurationMs = duration;
    this.lastStopDurationMs = duration;
    return { stopped: true, stopDurationMs: duration };
  }

  async stopForChat(chatId: string): Promise<void> {
    if (this.active && this.active.chatId === chatId) await this.stop(this.active.scopeId);
  }

  async stopAll(): Promise<void> {
    await this.stop();
  }

  async shutdown(): Promise<void> {
    this.installer.cancel();
    await this.stop();
  }
}
