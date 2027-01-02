import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Duplex } from "node:stream";
import { detectHostPlatform } from "../../shared/host-platform.ts";
import type { Exposure } from "../../shared/disclosure.ts";
import type { ProcessIsolation } from "../../shared/types.ts";
import { isBlockedAppName, isBlockedBundleId, scrubSensitiveText } from "../desktop/guardrails.ts";
import { DisclosureReviewer } from "../disclosure/service.ts";
import { isolatedFetch } from "../egress/dispatch.ts";
import { LocalLlmService, type LocalLlmTestServerFactory } from "../local-llm/service.ts";
import { createBrokerModels } from "./openrouter-sign-in.ts";
import { PINNED_ORIGINS, assertPinnedOrigin } from "../security/http-gateway.ts";
import { buildTailscaleOrigin } from "../security/lan-address.ts";
import { EncryptedVaultStore } from "../store/credentials.ts";
import { DATA_DIR } from "../store/data-dir.ts";
import { brokerDirectory, privateDir, sweepStaleChildDirs } from "../store/private.ts";
import { attachJsonLineReader, encodeJsonLine } from "../workers/framing.mjs";
import { BrowserAuthority, type BrowserAuthorityTestHooks } from "./browser-authority.ts";
import { browserLoginList } from "./browser-logins.ts";
import { BrowserSessions } from "./browser-sessions.ts";
import { CLAUDE_SESSION_UUID_RE } from "./claude-invocation.ts";
import { BrokerComposio } from "./composio.ts";
import { askPerson, type PendingAnswers } from "./pending-answers.ts";
import { BrokerTelegram } from "./telegram.ts";
import { BrokerOpenBudget } from "./openbudget.ts";
import { BrokerShop } from "./shop.ts";
import { BrokerTelebee } from "./telebee.ts";
import { isConnectorRequest } from "./connector-requests.ts";
import { TransactionReview } from "./transaction.ts";
import { DesktopAuthority } from "./desktop-authority.ts";
import { DirectAccounts } from "./direct-accounts.ts";
import { requiresDirectAuthorization } from "./direct-effect.ts";
import { assertSafeICloudUrl } from "./direct-caldav-transport.ts";
import { GeminiLiveManager, type GeminiLiveTimingOptions, type GeminiLiveWsFactory } from "./gemini-live.ts";
import {
  HOST_POLICY_META_KEY,
  HostPermissions,
  setHostConfirmBridge,
  type HostPolicyMeta,
} from "./host-permissions.ts";
import { BrokerHttpMcpPool } from "./http-mcp.ts";
import { publicPicture } from "./mail-pictures.ts";
import { ModelDownloads } from "./model-downloads.ts";
import { type BrokerFrame, MAX_BROKER_FRAME_BYTES, TaskPermissionRequired } from "./protocol.ts";
import { authorizeProviderSend, ProviderCheckChannel } from "./provider-authority.ts";
import { ProviderProxies } from "./provider-proxies.ts";
import { dispatchBrowserRpc } from "./rpc/browser.ts";
import { dispatchDesktopAndPermissionsRpc } from "./rpc/desktop.ts";
import { dispatchGeminiLiveRpc } from "./rpc/gemini-live.ts";
import { BrokerHandedFiles } from "./rpc/handed.ts";
import { BrokerLlmHandlers } from "./rpc/llm.ts";
import { BrokerSignedActionGate } from "./rpc/signed-actions.ts";
import { dispatchVaultAndConnectorsRpc } from "./rpc/vault-and-connectors.ts";
import { type SpawnPolicyContext } from "./spawn-policy.ts";
import { BrokerSpawner } from "./spawner.ts";
import type { TailscaleHttpsManager, TailscaleProxyConfig } from "./tailscale.ts";
import { checkForAppUpdate, updateRpc } from "./update-check.ts";
import { BrokerWebPolicyOwner } from "./web-policy-owner.ts";
import { LinuxWindowOpacityController } from "./linux-window-opacity.ts";
import type { WinHostBridge } from "./win-host-bridge.ts";
import { WindowsFolders } from "./windows-folders.ts";

// Vault Broker & Sandbox Supervisor RPC server (runs outside OS sandbox; owns vault & sibling spawns).
// Invariants: zero RPCs export raw secrets; provider proxies pin origins; RPC runs only on private socketpair.
const MAX_GLOBAL_INFLIGHT_RPCS = 64;

export interface BrokerServerOptions {
  dataDir?: string;
  launcherSecret?: string | null;
  stdinMasterKey?: Buffer | null;
  profileKey?: import("../store/keyring/index.ts").ResolvedMasterKey;
  runtimeReady?: (dataDir: string, filesReady: boolean) => void;
  vault?: EncryptedVaultStore;
  /** How the runtime this broker serves was started, as the supervisor checked it. */
  isolation?: ProcessIsolation;
  /** Test-only: stand-ins for how the broker finds the programs it starts. */
  spawnPolicy?: Partial<SpawnPolicyContext>;
  reviewPermissionForTest?: import("./review-audience.ts").PermissionUI["reviewForTest"];
  confirmHostPermission?: (message: string) => Promise<void>;
  /** Test-only: loopback/mock base URL override for ElevenLabs proxy tests. */
  elevenLabsBaseUrl?: string;
  /** Test-only: fetch implementation for Garmin/Oura/ElevenLabs proxies, the Claude Code gateway and push services. */
  providerFetch?: typeof fetch;
  /** Test-only (NODE_ENV=test): fetch implementation for Telebee broker tests. */
  telebeeFetch?: typeof fetch;
  /** Test-only (NODE_ENV=test): fetch implementations for manual update checks and Composio attachment staging. */
  updateFetch?: typeof fetch;
  attachmentFetch?: typeof fetch;
  /** Test-only (NODE_ENV=test): allow mcp.saveEndpoint without a signed browser enrollment token. */
  allowUnsignedMcpForTest?: boolean;
  /** Test-only (NODE_ENV=test): inject classifier verdicts into the broker DisclosureReviewer (F91). */
  classifyDisclosureForTest?: (input: string, signal: AbortSignal) => Promise<Exposure>;
  /** Test-only (NODE_ENV=test): local HTTP/Unix-socket server factory standing in for `llama-server`. */
  localLlmTestServer?: LocalLlmTestServerFactory;
  /** Broker-owned Tailscale HTTPS certificate & reverse-proxy manager. */
  tailscale?: TailscaleHttpsManager;
  /** Test-only (NODE_ENV=test): inject mock Tailscale HTTPS proxy config. */
  lanProxyConfig?: () => TailscaleProxyConfig | null;
  /** Test-only (NODE_ENV=test): inject custom async folder verification or timeout into HostPermissions. */
  hostPinFolder?: (folder: string) => Promise<{ dev: string; ino: string }>;
  hostPinTimeoutMs?: number;
  /** Authenticated pipe bridge to the native Windows launcher (`Launcher.cs`). */
  winHostBridge?: WinHostBridge;
  /** Test-only (NODE_ENV=test): hooks for BrowserAuthority unit/E2E tests. */
  browserHooks?: BrowserAuthorityTestHooks;
  /** Test-only (NODE_ENV=test): WebSocket factory and timing overrides for GeminiLiveManager tests. */
  geminiLiveWsFactory?: GeminiLiveWsFactory;
  geminiLiveTiming?: GeminiLiveTimingOptions;
}

export class BrokerServer {
  private readonly downloads: ModelDownloads;
  private readonly allowUnsignedMcpForTest: boolean;
  private readonly reviewer: DisclosureReviewer;
  private readonly localLlm: LocalLlmService;
  private readonly desktopAuthority: DesktopAuthority;
  private readonly browserAuthority: BrowserAuthority;
  private readonly hostPermissions: HostPermissions;
  private readonly transactions: TransactionReview;
  private readonly spawner: BrokerSpawner;
  private readonly httpMcp: BrokerHttpMcpPool;
  readonly dataDir: string;
  private readonly direct: DirectAccounts;
  private readonly composio: BrokerComposio;
  private readonly telegram: BrokerTelegram;
  private readonly openBudget: BrokerOpenBudget;
  private readonly shop: BrokerShop;
  private readonly telebee: BrokerTelebee;
  private readonly proxies: ProviderProxies;
  private readonly vault: EncryptedVaultStore;
  private readonly piModels: ReturnType<typeof createBrokerModels>;
  private readonly sessions: BrowserSessions;
  private readonly isolation: ProcessIsolation;
  private readonly tailscale?: TailscaleHttpsManager;
  private readonly lanProxyConfigOverride?: () => TailscaleProxyConfig | null;
  private readonly spawnPolicy: Partial<SpawnPolicyContext>;
  private readonly winHostBridge?: WinHostBridge;
  private readonly windowsFolders?: WindowsFolders;
  private readonly handed: BrokerHandedFiles;
  private readonly linuxWindowOpacity: LinuxWindowOpacityController;
  private readonly webPolicy: BrokerWebPolicyOwner;
  private readonly signedActions: BrokerSignedActionGate;
  private readonly llmHandlers: BrokerLlmHandlers;
  private readonly geminiLive: GeminiLiveManager;

  private channels = new Set<Duplex>();
  private activeProviderRequests = 0;
  private inFlightAborts = new Map<number, AbortController>();
  private pendingAnswers: PendingAnswers = new Map();
  private readonly updateFetch?: typeof fetch;

  desktopEscapeReady(): boolean {
    return this.spawner.desktopEscapeReady();
  }
  private effectiveCapabilities() {
    const caps = this.hostPermissions.capabilities;
    if (
      detectHostPlatform() === "linux" &&
      !this.winHostBridge &&
      !this.desktopEscapeReady() &&
      caps.desktop.fullControl
    ) {
      return { ...caps, desktop: { ...caps.desktop, fullControl: false } };
    }
    return caps;
  }

  constructor(opts: BrokerServerOptions) {
    if (process.env.NODE_ENV !== "test") {
      const testOnly = [
        opts.vault, opts.spawnPolicy, opts.confirmHostPermission, opts.reviewPermissionForTest, opts.elevenLabsBaseUrl, opts.providerFetch,
        opts.updateFetch, opts.attachmentFetch, opts.allowUnsignedMcpForTest, opts.classifyDisclosureForTest, opts.localLlmTestServer,
        opts.lanProxyConfig, opts.browserHooks, opts.geminiLiveWsFactory, opts.geminiLiveTiming,
      ];
      if (testOnly.some((v) => v !== undefined)) {
        throw new Error("BrokerServer test-only options are available only when NODE_ENV is test.");
      }
      if (!opts.isolation) {
        throw new Error("BrokerServer requires a verified ProcessIsolation outside tests.");
      }
    }
    this.tailscale = opts.tailscale;
    this.lanProxyConfigOverride = opts.lanProxyConfig;
    this.winHostBridge = opts.winHostBridge;
    this.windowsFolders = opts.winHostBridge && new WindowsFolders(opts.winHostBridge);
    this.linuxWindowOpacity = new LinuxWindowOpacityController();
    if (this.winHostBridge && !opts.confirmHostPermission) {
      const bridge = this.winHostBridge;
      setHostConfirmBridge((msg, title) => bridge.confirm(msg, title));
    }
    // Canonicalize the trusted parent once (with native casing on APFS/NTFS). Child profile grants always use lexical paths below it.
    this.dataDir = (fs.realpathSync.native ?? fs.realpathSync)(privateDir(opts.dataDir ?? DATA_DIR));
    this.allowUnsignedMcpForTest = opts.allowUnsignedMcpForTest === true && process.env.NODE_ENV === "test";
    this.spawnPolicy = opts.spawnPolicy ?? {};
    this.isolation = opts.isolation ?? {
      engine: "none",
      state: "standalone",
      detail: "This broker was not started by the supervisor, so nothing checked a runtime sandbox.",
    };
    if (process.platform !== "win32") {
      for (const name of ["broker-private", "child-work", "browser-guest", "models", "memory-index", "notes"]) {
        brokerDirectory(path.join(this.dataDir, name));
      }
    }
    const checkModelDestination = (url: URL) => {
      if (this.webPolicy.webRule({ url: url.href, method: "GET" }) === "deny") throw new Error("Web Policies blocks this download.");
    };
    this.downloads = new ModelDownloads(checkModelDestination, this.dataDir);
    this.reviewer = new DisclosureReviewer(path.join(this.dataDir, "broker-private"), checkModelDestination, this.dataDir, undefined, opts.classifyDisclosureForTest);
    this.localLlm = new LocalLlmService(this.dataDir, checkModelDestination, undefined,
      process.env.NODE_ENV === "test" && opts.localLlmTestServer ? { testServer: opts.localLlmTestServer } : undefined);
    sweepStaleChildDirs(this.dataDir);
    this.vault = (opts.vault ?? new EncryptedVaultStore(this.dataDir, {
      stdinKey: opts.stdinMasterKey, stdinSource: this.winHostBridge ? "windows-dpapi" : "headless",
    }, opts.profileKey)).markBrokerOwned();
    if (opts.profileKey && this.vault.locked) throw new Error("The credential vault could not be authenticated.");
    this.httpMcp = new BrokerHttpMcpPool(this.vault, this.dataDir);
    this.spawner = new BrokerSpawner({
      dataDir: this.dataDir,
      vault: this.vault,
      spawnPolicy: this.spawnPolicy,
      claudeProviderFixture: opts.providerFetch,
      getHostPermissions: () => this.hostPermissions,
      getTransactions: () => this.transactions,
      getDesktopAuthority: () => this.desktopAuthority,
      winHostBridge: this.winHostBridge,
      linuxWindowOpacity: this.linuxWindowOpacity,
      onObserversStopped: () => {
        this.desktopAuthority?.eraseObservationScopes();
      },
    });
    if (this.winHostBridge) {
      const bridge = this.winHostBridge;
      bridge.setEventListener((evt) => {
        this.spawner.desktopEscape.observe(bridge, evt);
        if (evt.event === "hardware_escape") {
          this.geminiLive?.stopAll("hardware_escape");
          this.desktopAuthority.eraseObservationScopes();
          if (this.winHostBridge?.connected) {
            void this.winHostBridge.setWindowOpacity(1.0).catch(() => undefined);
            void this.winHostBridge.setObservationWatch({ active: false }).catch(() => undefined);
            void this.winHostBridge.setOverlayState({ active: false }).catch(() => undefined);
          }
          this.notifyHostEvent(evt.event);
          return;
        }
        if (evt.event === "live_indicator_lost") {
          this.geminiLive?.stopAll("indicator_lost");
          return;
        }
        if (evt.event === "fastforward_hotkey") {
          this.notifyHostEvent(evt.event);
          return;
        }
        if (evt.event === "observation_activity") {
          if (!this.hostPermissions.observerPolicy.prompt || !this.desktopAuthority.hasActiveObservationScope()) return;
          const extraBlocked = this.hostPermissions.desktopPolicy.blocked;
          const appName = typeof evt.data.app === "string" ? evt.data.app : "";
          const bundleId =
            typeof (evt.data as { bundleId?: unknown }).bundleId === "string"
              ? String((evt.data as { bundleId?: unknown }).bundleId)
              : "";
          if (
            isBlockedAppName(appName, extraBlocked) ||
            isBlockedBundleId(appName, extraBlocked) ||
            (bundleId && (isBlockedBundleId(bundleId, extraBlocked) || isBlockedAppName(bundleId, extraBlocked)))
          ) {
            return;
          }
          const payload: Record<string, unknown> = { ...evt.data };
          if (typeof payload.window === "string") payload.window = scrubSensitiveText(payload.window);
          if (typeof payload.detail === "string") payload.detail = scrubSensitiveText(payload.detail);
          if (!this.hostPermissions.observerPolicy.typed) {
            if (payload.kind === "copied") return;
            if (payload.kind === "typed") payload.detail = "typed text";
          }
          this.notifyHostEvent("observation_activity", payload);
        }
      });
    }
    this.hostPermissions = new HostPermissions(
      path.join(this.dataDir, "broker-private"),
      () => { this.geminiLive?.stopAll("permissions_changed"); return this.spawner.stopFileWorkersAndDesktop(); },
      opts.confirmHostPermission,
      () => this.spawner.stopObservers(),
      (data) => this.vault.hmacForPurpose("host-permissions", data),
      () => this.spawner.stopDesktop(),
      undefined,
      {
        read: () => (this.vault.locked ? undefined : this.vault.readBlob<HostPolicyMeta>(HOST_POLICY_META_KEY)),
        write: (meta) => this.vault.commitPolicyBlobs({ [HOST_POLICY_META_KEY]: meta }, { [HOST_POLICY_META_KEY]: meta }),
      },
      {
        onDesktopConfirmation: (pending) => this.geminiLive.setHostConfirming(pending),
        reviewAction: (message, signal, event, computer) => this.transactions.grants.reviewOnce(message, signal, event, computer),
        ...this.windowsFolders?.permissionHooks,
        ...(process.env.NODE_ENV === "test" ? { pinTimeoutMs: opts.hostPinTimeoutMs, ...(opts.hostPinFolder ? { pinFolder: opts.hostPinFolder } : {}) } : {}),
      },
    );
    this.geminiLive = new GeminiLiveManager({
      vault: this.vault,
      hostPermissions: this.hostPermissions,
      wsFactory: opts.geminiLiveWsFactory,
      timing: opts.geminiLiveTiming,
    });
    // Never adopt or erase top-level vault copies. Their ownership and
    // relationship to any encrypted profile cannot be established here.
    this.desktopAuthority = new DesktopAuthority(
      this.hostPermissions,
      this.dataDir,
      undefined,
      undefined,
      undefined,
      (fullControl) => {
        const platform = detectHostPlatform();
        if (platform === "linux" && !this.winHostBridge) {
          if (fullControl && !this.desktopEscapeReady()) {
            throw new Error("Full Control Computer Use requires a working global Escape key.");
          }
          return;
        }
        if (!this.desktopEscapeReady()) {
          throw new Error(
            this.winHostBridge || platform === "win32"
              ? "Computer Use needs a working global Escape key on Windows. Check that Unswitch is running from the tray and try again."
              : "Computer Use needs a working global Escape key. Enable Input Monitoring and try again.",
          );
        }
      },
      this.winHostBridge,
      () => this.desktopEscapeReady(),
      undefined,
      undefined,
      (chatId) => this.geminiLive.desktopScope(chatId),
      (reason) => { this.geminiLive.stopAll(reason); },
    );
    const wrapFetch = (fn?: typeof fetch): typeof fetch | undefined =>
      fn ? async (input, init) => { await authorizeProviderSend(); return fn(input, init); } : undefined;
    const fixtureFetch = wrapFetch(opts.providerFetch);
    this.updateFetch = opts.updateFetch;
    this.transactions = new TransactionReview(this.hostPermissions, this.vault, {
      changed: (permission, live) => this.notifyHostEvent("permissions_changed", { permission, live }), reviewForTest: opts.reviewPermissionForTest,
      live: chatId => this.signedActions.liveOwners.reviewer(chatId), holdLive: pending => this.geminiLive?.setHostConfirming(pending, "review") });
    this.direct = new DirectAccounts(
      this.vault, this.dataDir,
      fixtureFetch ?? isolatedFetch(this.dataDir, { caldav: true, authorize: (url) => { assertSafeICloudUrl(url.href); } }),
      fixtureFetch,
    );
    this.composio = new BrokerComposio(this.vault, this.dataDir, process.env.NODE_ENV === "test" ? wrapFetch(opts.attachmentFetch) : undefined, this.tailscale);
    this.telegram = new BrokerTelegram(this.vault, this.dataDir, fixtureFetch);
    this.openBudget = new BrokerOpenBudget(this.vault, this.dataDir);
    this.shop = new BrokerShop(this.dataDir, fixtureFetch);
    this.telebee = new BrokerTelebee(this.vault, this.dataDir, process.env.NODE_ENV === "test" ? wrapFetch(opts.telebeeFetch) : undefined);
    this.sessions = new BrowserSessions(
      this.vault, opts.launcherSecret, undefined,
      opts.confirmHostPermission,
      undefined, { getHttpsOrigin: () => this.activeHttpsOrigin() },
    );
    this.handed = new BrokerHandedFiles({ dataDir: this.dataDir, vault: this.vault, sessions: this.sessions, winHostBridge: this.winHostBridge, fetch: fixtureFetch, blocked: (url, method) => this.webPolicy.webRule({ url, method }) === "deny" });
    if (this.tailscale) {
      this.tailscale.setHasPairedRemoteSessions(() => this.sessions.hasRemoteSessions());
      this.tailscale.setOnConfigChange((cfg) => this.notifyLanProxyConfig(cfg));
    }
    const origins = Object.values(PINNED_ORIGINS).flat();
    if (opts.elevenLabsBaseUrl) origins.push(new URL(opts.elevenLabsBaseUrl).origin);
    this.proxies = new ProviderProxies(this.vault, {
      elevenLabsBaseUrl: opts.elevenLabsBaseUrl,
      fetch:
        fixtureFetch ??
        isolatedFetch(this.dataDir, {
          authorize: (url) => { assertPinnedOrigin(url.href, origins); },
          loopback: Boolean(opts.elevenLabsBaseUrl),
        }),
    });
    this.piModels = createBrokerModels(this.vault);
    this.webPolicy = new BrokerWebPolicyOwner(this.dataDir, this.vault, this.direct, this.reviewer, () => {
      this.signedActions.resetAll();
      this.transactions.reset();
      void this.browserAuthority?.stopAll();
    });
    this.browserAuthority = new BrowserAuthority(this.dataDir, this.webPolicy, this.vault, opts.browserHooks, this.transactions);
    this.signedActions = new BrokerSignedActionGate({
      transactions: this.transactions,
      liveOwnerTimeoutMs: opts.geminiLiveTiming?.ownerTimeoutMs,
      browser: this.browserAuthority,
      vault: this.vault,
      sessions: this.sessions,
      direct: this.direct,
      reviewer: this.reviewer,
      webPolicy: this.webPolicy,
      tailscale: this.tailscale,
      launcherReady: async () => {
        opts.runtimeReady?.(this.dataDir, await this.spawner.verifyFileSandbox().then(s => s.level === "os", () => false));
      },
      activeHttpsOrigin: () => this.activeHttpsOrigin(),
    });
    this.llmHandlers = new BrokerLlmHandlers({
      transactions: this.transactions,
      vault: this.vault,
      piModels: this.piModels,
      localLlm: this.localLlm,
      pendingAnswers: this.pendingAnswers,
      getDeviceId: () => this.deviceId(),
      openrouterZdrFetch: fixtureFetch,
    });
  }

  private activeLanProxyConfig(): TailscaleProxyConfig | null {
    return this.tailscale?.activeProxyConfig() ?? this.lanProxyConfigOverride?.() ?? null;
  }

  private activeHttpsOrigin(): string | null {
    const fromManager = this.tailscale?.activeOrigin();
    if (fromManager) return fromManager;
    const cfg = this.activeLanProxyConfig();
    if (!cfg) return null;
    try {
      return buildTailscaleOrigin(cfg.hostname, cfg.httpsPort);
    } catch {
      return null;
    }
  }

  attach(channel: Duplex): void {
    this.handleConnection(channel);
  }

  warmVault(): void {
    void this.vault.keyring;
  }

  mintPairingToken(ttlMs?: number): string {
    return this.sessions.mintPairingToken(ttlMs);
  }

  private broadcast(frame: BrokerFrame): void {
    const encoded = encodeJsonLine(frame);
    for (const ch of this.channels) {
      if (!ch.destroyed) {
        try {
          ch.write(encoded);
        } catch {
          // Channel already closing.
        }
      }
    }
  }

  notifyShutdown(): void {
    this.broadcast({ type: "shutdown" });
  }

  notifyHostEvent(event: "fastforward_hotkey" | "hardware_escape" | "observation_activity" | "permissions_changed", payload?: Record<string, unknown>): void {
    this.broadcast({ type: "host_event", event, ...(payload ? { payload } : {}) });
  }

  notifyLanProxyConfig(config: TailscaleProxyConfig | null): void {
    this.broadcast({ type: "lan_proxy_config", config });
  }

  isWebPolicyReady(): boolean {
    return this.webPolicy.isWebPolicyReady();
  }

  authorizeProvider(url: URL, method: string): void {
    this.webPolicy.authorizeProvider(url, method);
  }

  async stop(): Promise<void> {
    if (this.linuxWindowOpacity.hasTrackedDimmedWindows) {
      await this.linuxWindowOpacity.setOpacity(1.0).catch(() => undefined);
    }
    if (this.winHostBridge) {
      setHostConfirmBridge(null);
      this.winHostBridge.close();
    }
    this.direct.cancelEnrollments();
    this.downloads.stop();
    this.geminiLive.stopAll("broker_stopped");
    this.reviewer.close();
    await this.browserAuthority.shutdown();
    await this.localLlm.shutdown();
    for (const [, abort] of this.inFlightAborts) abort.abort();
    this.inFlightAborts.clear();
    this.telegram.close();
    this.shop.close();
    await Promise.all([this.composio.close(), this.openBudget.close(), this.telebee.close(), this.httpMcp.closeAll()]);
    for (const channel of this.channels) channel.destroy();
    this.channels.clear();
    await this.spawner.stopAll();
  }

  private handleConnection(sock: Duplex): void {
    this.channels.add(sock);
    const ownedChildren = new Set<string>();
    const ownedRequests = new Set<AbortController>();
    const transfers = this.composio.fileTransfers();
    sock.on("error", () => undefined);

    const send = (frame: BrokerFrame): boolean => {
      if (sock.destroyed) return false;
      return sock.write(encodeJsonLine(frame));
    };

    const permissions = new ProviderCheckChannel(send);
    attachJsonLineReader(
      sock,
      (line) => {
        try {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            return;
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
          const frame = parsed as BrokerFrame;
          if (frame.type === "authority_result") {
            permissions.answer(frame.nonce, frame.allowed === true);
            return;
          }
          if (frame.type === "abort") {
            if (typeof frame.id === "number") this.inFlightAborts.get(frame.id)?.abort();
            return;
          }
          if (frame.type === "answer") {
            if (typeof frame.id !== "number" || typeof frame.answer !== "string") return;
            const resolve = this.pendingAnswers.get(frame.id);
            if (resolve) {
              this.pendingAnswers.delete(frame.id);
              resolve(frame.answer);
            }
            return;
          }
          if (frame.type === "child_stdin") {
            if (typeof frame.childId !== "string") return;
            this.spawner.writeChildStdin(frame.childId, ownedChildren, frame.b64, frame.eof);
            return;
          }
          if (frame.type === "child_kill") {
            if (typeof frame.childId !== "string") return;
            this.spawner.killOwnedChild(frame.childId, ownedChildren, frame.signal);
            return;
          }
          if (frame.type === "req") {
            if (typeof frame.id !== "number" || typeof frame.method !== "string") return;
            if (this.inFlightAborts.has(frame.id)) {
              send({ type: "res", id: frame.id, ok: false, error: "Duplicate request id." });
              return;
            }
            if (this.inFlightAborts.size >= MAX_GLOBAL_INFLIGHT_RPCS) {
              send({ type: "res", id: frame.id, ok: false, error: "Too many active broker requests. Try again after one finishes." });
              return;
            }
            const reqParams = frame.params && typeof frame.params === "object" && !Array.isArray(frame.params) ? frame.params : {};
            const providerRequest = frame.method === "connector.dispatch" || /^(direct|http|mcpHttp|composio|openbudget|shop|telebee)\./.test(frame.method) ||
              /^telegram\.(start|pair)$/.test(frame.method);
            if (providerRequest && this.activeProviderRequests >= 8) {
              send({ type: "res", id: frame.id, ok: false, error: "Too many active provider requests. Try again after one finishes." });
              return;
            }
            if (providerRequest) this.activeProviderRequests++;
            const abort = new AbortController();
            this.inFlightAborts.set(frame.id, abort);
            ownedRequests.add(abort);
            const emitEvent = (event: unknown) => send({ type: "event", id: frame.id, event });
            void this.transactions.grants.run(frame, permissions, abort.signal, () =>
              this.dispatch(frame.id, frame.method, reqParams, { abort, emitEvent, send, ownedChildren, transfers, channel: sock, unattended: frame.unattended === true, authority: frame.authority }),
            )
              .then((result) => send({ type: "res", id: frame.id, ok: true, result }))
              .catch((err) => send({ type: "res", id: frame.id, ok: false, error: err instanceof Error ? err.message : String(err),
                ...(err instanceof TaskPermissionRequired ? { refused: err.permission } : {}) }))
              .finally(() => {
                if (providerRequest) this.activeProviderRequests--;
                ownedRequests.delete(abort);
                if (this.inFlightAborts.get(frame.id) === abort) this.inFlightAborts.delete(frame.id);
                this.pendingAnswers.delete(frame.id);
              });
          }
        } catch {
          // Malformed runtime frames must never crash the outside broker supervisor.
        }
      },
      { maxFrameBytes: MAX_BROKER_FRAME_BYTES },
    );

    sock.on("close", () => {
      permissions.close();
      this.channels.delete(sock);
      this.signedActions.cleanupChannel(sock);
      for (const request of ownedRequests) request.abort();
      void transfers.closeAll();
      this.spawner.cleanupOwned(ownedChildren);
      if (this.channels.size === 0) {
        this.geminiLive.stopAll("channel_closed");
        if (this.winHostBridge?.connected) {
          void this.winHostBridge.setWindowOpacity(1.0).catch(() => undefined);
          // The runtime that showed the Live pill is gone and cannot hide it.
          void this.desktopAuthority.setWinLivePill({ active: false }).catch(() => undefined);
        }
        if (this.linuxWindowOpacity.hasTrackedDimmedWindows) {
          void this.linuxWindowOpacity.setOpacity(1.0).catch(() => undefined);
        }
      }
    });
  }
  private async dispatch(
    reqId: number,
    method: string,
    params: Record<string, unknown>,
    ctx: {
      abort: AbortController;
      emitEvent: (event: unknown) => void;
      send: (frame: BrokerFrame) => boolean;
      ownedChildren: Set<string>;
      transfers: ReturnType<BrokerComposio["fileTransfers"]>;
      channel: Duplex;
      authority?: string;
      preparedId?: string;
      unattended: boolean;
      replyReview?: (target: unknown, text: string) => Promise<void>;
      directReview?: (effect: string, owner: string | undefined, payload: Record<string, unknown>, account?: string) => Promise<void>;
    },
  ): Promise<unknown> {
    if (method.startsWith("connector.")) {
      const request = await this.transactions.resolve(method, params, ctx);
      if ("result" in request) return request.result;
      ({ method, params } = request);
    } else if (isConnectorRequest(method, params)) {
      throw new Error("The connector requires a prepared request.");
    }

    if (ctx.authority?.startsWith("direct:") && !requiresDirectAuthorization(method, params))
      throw new Error("A direct connector authorization is valid only for its account operation.");
    if (method === "browser.logins") return browserLoginList(this.vault);
    const browserHandled = await dispatchBrowserRpc(this.browserAuthority, method, params, ctx);
    if (browserHandled.handled) return browserHandled.result;

    const desktopHandled = await dispatchDesktopAndPermissionsRpc(method, params, ctx.abort.signal, {
      dataDir: this.dataDir,
      hostPermissions: this.hostPermissions, launched: this.sessions.launched,
      desktopAuthority: this.desktopAuthority,
      spawner: this.spawner,
      winHostBridge: this.winHostBridge,
      windowsFolders: this.windowsFolders,
      linuxWindowOpacity: this.linuxWindowOpacity,
      effectiveCapabilities: () => this.effectiveCapabilities(),
    });
    if (desktopHandled.handled) return desktopHandled.result;

    const handed = await this.handed.dispatch(method, params, ctx.abort.signal);
    if (handed.handled) return handed.result;

    const llmHandled = await this.llmHandlers.dispatch(reqId, method, params, ctx.emitEvent, ctx.abort.signal);
    if (llmHandled.handled) return llmHandled.result;

    const liveHandled = await dispatchGeminiLiveRpc(this.geminiLive, this.signedActions.liveOwners, ctx.channel, method, params, ctx.emitEvent, ctx.abort.signal);
    if (liveHandled.handled) return liveHandled.result;

    const ask = (prompt: unknown, signal: AbortSignal) => askPerson(this.pendingAnswers, reqId, ctx.emitEvent, prompt, signal);
    const vcHandled = await dispatchVaultAndConnectorsRpc(method, params, { ...ctx, ask }, {
      dataDir: this.dataDir,
      vault: this.vault,
      httpMcp: this.httpMcp,
      proxies: this.proxies,
      composio: this.composio,
      telegram: this.telegram,
      openBudget: this.openBudget,
      shop: this.shop,
      telebee: this.telebee,
      direct: this.direct,
      hostPermissions: this.hostPermissions,
      webPolicy: this.webPolicy,
      signedActions: this.signedActions,
      transactions: this.transactions,
      allowUnsignedMcpForTest: this.allowUnsignedMcpForTest,
      removeDrivePermissions: (id) => this.removeDrivePermissions(id),
    });
    if (vcHandled.handled) return vcHandled.result;

    switch (method) {
      case "permissions.list": return this.transactions.grants.snapshot();
      case "runtime.isolation": return this.isolation;
      case "runtime.lanProxyConfig":
        if (this.tailscale) await this.tailscale.waitForInitialBoot(1_500);
        return this.activeLanProxyConfig();
      case "tailscale.status":
      case "tailscale.prepare":
        return this.tailscale
          ? await (method === "tailscale.status" ? this.tailscale.status() : this.tailscale.prepare())
          : {
              ready: false,
              code: "not_installed",
              actionUrl: "https://tailscale.com/download",
              error: "Install Tailscale on this computer and sign in to generate remote pairing links.",
            };

      case "sessions.exchangePairingToken":
        return this.sessions.exchangePairingToken(
          String(params.key ?? ""),
          String(params.label ?? "Browser"),
          typeof params.origin === "string" ? params.origin : "",
        );
      case "sessions.clearPairing":
        this.signedActions.clearPairing();
        this.handed.clear();
        return true;
      case "sessions.challenge":
        if (this.sessions.isVaultLocked()) return { locked: true };
        return this.sessions.issueChallenge(params.tokens, String(params.nonce), String(params.origin));
      case "sessions.verifyRequest":
        return this.signedActions.verifyRequest(params, ctx.channel);
      case "sessions.wrapBrowserStorageKey":
        return this.sessions.wrapBrowserStorageKey(params);
      case "sessions.commitSignedAction":
        return this.signedActions.commitSignedAction(typeof params.token === "string" ? params.token : "", ctx.channel);
      case "sessions.discardSignedAction":
        return this.signedActions.discardSignedAction(typeof params.token === "string" ? params.token : "", ctx.channel);
      case "sessions.verifyCookie":
        return this.sessions.verifyCookie(
          String(params.cookieToken ?? ""),
          params.transport === "https" || params.transport === "http" ? params.transport : undefined,
        );
      case "sessions.revokeCurrent": {
        const res = this.sessions.revokeCurrentSession(String(params.cookieToken ?? ""));
        this.signedActions.pruneRevokedSignedCommits();
        await this.browserAuthority.shutdown();
        return res;
      }
      case "sessions.revokeOthers": {
        const revoked = this.sessions.revokeOtherSessions(String(params.cookieToken ?? ""));
        this.signedActions.pruneRevokedSignedCommits();
        await this.browserAuthority.shutdown();
        return { revoked };
      }
      case "sessions.verifyLauncher":
        return this.signedActions.verifyLauncher(params);
      case "sessions.beginHostRecovery":
        return this.sessions.beginHostRecovery(String(params.origin ?? ""), String(params.label ?? "Browser"));
      case "sessions.completeHostRecovery":
        return this.sessions.completeHostRecovery(String(params.recoveryId ?? ""), String(params.origin ?? ""), String(params.label ?? "Browser"));

      case "web.protectConnectors":
        return this.webPolicy.handleProtectConnectors(params);
      case "web.initialize":
        return this.webPolicy.handleInitialize(params);
      case "web.stage":
        return this.webPolicy.handleStage(params, ctx.abort.signal);
      case "web.discard":
        this.webPolicy.webApprovals.discard(params.id);
        return true;
      case "web.send":
        return this.webPolicy.handleSend(params, ctx.abort.signal, this.transactions, ctx.unattended);
      case "pages.picture":
        this.transactions.picture(params.url);
        return publicPicture(this.dataDir, String(params.url), url => this.webPolicy.webRule({ url, method: "GET" }) !== "deny", ctx.abort.signal);
      case "models.openPinned":
        return this.downloads.open(params.url, ctx.abort.signal);
      case "models.readPinned":
        return this.downloads.read(params.id, ctx.abort.signal);
      case "models.closePinned":
        this.downloads.close(params.id);
        return true;
      case "disclosure.status":
        return this.reviewer.status();
      case "disclosure.assess":
        return this.reviewer.assess(params.input, ctx.abort.signal, {
          extraPrivateTokens: this.webPolicy.collectDisclosureTokens(params.privateTokens),
          trustIntent: false,
        });

      case "spawn.start":
        return this.spawner.start(params.profile, ctx.send, ctx.ownedChildren, ctx.abort.signal, ctx.channel);
      case "system.checkUpdate":
      case "system.installUpdate":
        return updateRpc(method, () => checkForAppUpdate(this.dataDir, (action) => this.webPolicy.webRule(action), ctx.abort.signal, this.updateFetch), this.hostPermissions, this.winHostBridge);

      default:
        throw new Error(`Unknown broker method: ${method}`);
    }
  }

  private async removeDrivePermissions(id?: string) {
    for (const account of this.direct.directListPublicAccounts("icloud-drive")) {
      if ((!id || id === account.id) && account.folderPath) {
        await this.hostPermissions.setFolder(account.folderPath, null, "icloud");
      }
    }
  }

  private deviceId(): string {
    const existing = this.vault.readBlob<string>("runtime:device-id");
    if (typeof existing === "string" && CLAUDE_SESSION_UUID_RE.test(existing)) return existing;
    const id = randomUUID();
    this.vault.writeBlob("runtime:device-id", id);
    return id;
  }
}
