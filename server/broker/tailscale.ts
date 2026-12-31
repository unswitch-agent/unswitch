import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isValidTailscaleHostname } from "../security/lan-address.ts";
import { brokerDirectory, privateDir, scrubLogMessage } from "../store/private.ts";
import { readBrokerRecord, writeBrokerRecord } from "../store/broker-records.ts";
import { startLanHttpsProxy, type LanHttpsProxy } from "./lan-https.ts";
import { SignInReturn } from "./sign-in-return.ts";
import {
  buildTailscaleCliEnv,
  extractTailscaleAuthUrl,
  findTailscaleBinary,
  findTrustedMacApp,
  MAC_TAILSCALE_APP_PATHS,
  parseAndValidateTailscalePem,
  parseTailscaleStatus,
  type TailscaleCertBundle,
  type TailscaleCliResult,
  type TailscaleParsedStatus,
} from "./tailscale-cli.ts";
import type { WinHostBridge } from "./win-host-bridge.ts";

export {
  buildTailscaleCliEnv,
  findTailscaleBinary,
  findTrustedMacApp,
  parseAndValidateTailscalePem,
  parseTailscaleStatus,
  type TailscaleCertBundle,
  type TailscaleCliResult,
  type TailscaleParsedStatus,
};

export type TailscaleSetupCode =
  | "not_installed"
  | "needs_login"
  | "https_disabled"
  | "operator_required"
  | "not_connected"
  | "cert_failed"
  | "proxy_failed";

export interface TailscaleProxyConfig {
  httpsPort: number;
  proxySecret: string;
  hostname: string;
}

export type TailscalePrepareResult =
  | {
      ready: true;
      origin: string;
      hostname: string;
      httpsPort: number;
      proxyConfig: TailscaleProxyConfig;
    }
  | {
      ready: false;
      code: TailscaleSetupCode;
      error: string;
      actionUrl?: string;
      command?: string;
      dnsName?: string;
    };

export interface TailscaleStatusSummary {
  ready: boolean;
  origin?: string;
  hostname?: string;
  code?: TailscaleSetupCode;
  error?: string;
  actionUrl?: string;
  command?: string;
  dnsName?: string;
}

export interface TailscaleHttpsManagerOptions {
  dataDir: string;
  runtimePort: number;
  webPort?: number;
  httpsPort?: number;
  proxySecret: string;
  /** Tailscale runs on Windows when this process runs in WSL. The launcher there reaches it. */
  windows?: Pick<WinHostBridge, "hasTailscale" | "runTailscale" | "forwardTailscale">;
  allowLoopbackForTest?: boolean;
  findBinary?: () => string | null;
  runCli?: (binary: string, args: string[], timeoutMs: number) => Promise<TailscaleCliResult>;
  openMacApp?: (appPath: string) => Promise<boolean>;
  now?: () => number;
  onConfigChange?: (config: TailscaleProxyConfig | null) => void;
  hasPairedRemoteSessions?: () => boolean;
  bootRetryDelaysMs?: readonly number[];
  retryPreferredPortMs?: number;
}

const TAILSCALE_CACHE_FILE = "tailscale-tls.json";
const RENEW_THRESHOLD_MS = 7 * 86_400_000;
const RENEW_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_BOOT_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;
const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download";
const TAILSCALE_DNS_SETTINGS_URL = "https://login.tailscale.com/admin/dns";
const OPERATOR_COMMAND = "sudo tailscale set --operator=$USER";

function defaultRunTailscaleCli(binary: string, args: string[], timeoutMs: number): Promise<TailscaleCliResult> {
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      { encoding: "utf8", timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env: buildTailscaleCliEnv() },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { code?: number | string | null };
        const numericCode = typeof execErr.code === "number" ? execErr.code : null;
        resolve({
          code: numericCode,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          errorMessage: execErr.message,
        });
      },
    );
  });
}

function defaultOpenMacTailscaleApp(appPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/open",
      ["-g", "-a", appPath],
      { env: { PATH: "/usr/bin:/bin" }, timeout: 5000 },
      (err) => resolve(!err),
    );
  });
}

/**
 * Broker-owned manager for Tailscale HTTPS (`*.ts.net`) certificate provisioning, caching, renewal,
 * and Tailscale-interface-only HTTPS proxy termination.
 */
export class TailscaleHttpsManager {
  private readonly dataDir: string;
  private readonly runtimePort: number;
  private readonly webPort?: number;
  private readonly httpsPort?: number;
  private readonly proxySecret: string;
  private readonly allowLoopbackForTest: boolean;
  private readonly windows?: TailscaleHttpsManagerOptions["windows"];
  private readonly findBinary: () => string | null | Promise<string | null>;
  private readonly runCli: (binary: string, args: string[], timeoutMs: number) => Promise<TailscaleCliResult>;
  private readonly openMacApp: (appPath: string) => Promise<boolean>;
  private readonly now: () => number;
  private readonly bootRetryDelaysMs: readonly number[];
  private readonly retryPreferredPortMs?: number;
  readonly signInReturn = new SignInReturn();

  private onConfigChange?: (config: TailscaleProxyConfig | null) => void;
  private hasPairedRemoteSessions?: () => boolean;
  private proxy: LanHttpsProxy | null = null;
  private lastNotifiedKey: string | null = null;
  private renewTimer: NodeJS.Timeout | null = null;
  private bootRetryTimer: NodeJS.Timeout | null = null;
  private bootRetryAttempt = 0;
  private inFlightBoot: Promise<void> | null = null;
  private inFlightPrepare: Promise<TailscalePrepareResult> | null = null;
  private closing = false;
  /** Starting, renewing and closing the listener wait for each other, so there is never a second one. */
  private proxyWork: Promise<unknown> = Promise.resolve();

  constructor(opts: TailscaleHttpsManagerOptions) {
    this.dataDir = opts.dataDir;
    this.runtimePort = opts.runtimePort;
    this.webPort = opts.webPort;
    this.httpsPort = opts.httpsPort;
    this.proxySecret = opts.proxySecret;
    this.allowLoopbackForTest = opts.allowLoopbackForTest === true && process.env.NODE_ENV === "test";
    const windows = this.windows = opts.windows;
    // Without an answer from the launcher, Tailscale may still be installed. Only its own "no" asks to install it.
    this.findBinary = windows
      ? async () => (await windows.hasTailscale().catch(() => true)) ? "tailscale.exe" : null
      : opts.findBinary ?? (() => findTailscaleBinary());
    this.runCli = windows
      ? (_binary, args, timeoutMs) => windows.runTailscale(args, timeoutMs)
        .catch((err: unknown) => ({ code: null, stdout: "", stderr: "", errorMessage: String(err) }))
      : opts.runCli ?? defaultRunTailscaleCli;
    this.openMacApp = opts.openMacApp ?? defaultOpenMacTailscaleApp;
    this.now = opts.now ?? (() => Date.now());
    this.onConfigChange = opts.onConfigChange;
    this.hasPairedRemoteSessions = opts.hasPairedRemoteSessions;
    this.bootRetryDelaysMs = opts.bootRetryDelaysMs ?? DEFAULT_BOOT_RETRY_DELAYS_MS;
    this.retryPreferredPortMs = opts.retryPreferredPortMs;
  }

  setOnConfigChange(listener?: (config: TailscaleProxyConfig | null) => void): void {
    this.onConfigChange = listener;
  }

  setHasPairedRemoteSessions(checker?: () => boolean): void {
    this.hasPairedRemoteSessions = checker;
  }

  private notifyConfigChange(force = false): void {
    const cfg = this.activeProxyConfig();
    const key = cfg ? `${cfg.hostname}:${cfg.httpsPort}:${cfg.proxySecret}` : "";
    if (!force && key === this.lastNotifiedKey) return;
    this.lastNotifiedKey = key;
    this.onConfigChange?.(cfg);
  }

  private clearBootRetry(): void {
    if (this.bootRetryTimer) {
      clearTimeout(this.bootRetryTimer);
      this.bootRetryTimer = null;
    }
    this.bootRetryAttempt = 0;
  }

  private readCacheRecord(): Record<string, unknown> | null {
    const filePath = this.cachePath();
    if (!fs.existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(readBrokerRecord(filePath)) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  private persistedHttpsPort(): number | undefined {
    const rec = this.readCacheRecord();
    const raw = rec?.httpsPort;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1024 || raw > 65535) return undefined;
    if (raw === this.runtimePort || raw === this.webPort) return undefined;
    return raw;
  }

  private hasCachedConfig(): boolean {
    return this.readCacheRecord() !== null;
  }

  private cachePath(): string {
    return path.join(this.dataDir, "broker-private", TAILSCALE_CACHE_FILE);
  }

  activeOrigin(): string | null {
    return this.proxy ? this.proxy.origin() : null;
  }

  activeProxyConfig(): TailscaleProxyConfig | null {
    return this.proxy
      ? {
          httpsPort: this.proxy.port,
          proxySecret: this.proxySecret,
          hostname: this.proxy.hostname(),
        }
      : null;
  }

  private loadCachedCert(hostname: string, minRemainingMs = RENEW_THRESHOLD_MS): TailscaleCertBundle | null {
    const filePath = this.cachePath();
    if (!fs.existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(readBrokerRecord(filePath)) as Record<string, unknown>;
      if (parsed.hostname !== hostname || typeof parsed.certPem !== "string" || typeof parsed.keyPem !== "string") {
        return null;
      }
      const bundle = parseAndValidateTailscalePem(`${parsed.certPem}\n${parsed.keyPem}`, hostname, this.now());
      if (bundle.notAfter <= this.now() + minRemainingMs) return null;
      return bundle;
    } catch {
      return null;
    }
  }

  private saveCachedCert(hostname: string, bundle: TailscaleCertBundle, httpsPort?: number): void {
    const existingPort = httpsPort ?? this.persistedHttpsPort();
    brokerDirectory(path.join(privateDir(this.dataDir), "broker-private"));
    writeBrokerRecord(
      this.cachePath(),
      JSON.stringify({
        hostname,
        certPem: bundle.certPem,
        keyPem: bundle.keyPem,
        notAfter: bundle.notAfter,
        ...(existingPort !== undefined ? { httpsPort: existingPort } : {}),
      }),
    );
  }

  private persistActiveHttpsPort(hostname: string, bundle: TailscaleCertBundle, port: number): void {
    if (this.httpsPort === 0 || !Number.isInteger(port) || port < 1024 || port > 65535) return;
    const rec = this.readCacheRecord();
    if (rec?.hostname === hostname && rec?.httpsPort === port) return;
    this.saveCachedCert(hostname, bundle, port);
  }

  private async queryStatus(binary: string, timeoutMs = 4000, logErrors = false): Promise<TailscaleParsedStatus | null> {
    const res = await this.runCli(binary, ["status", "--json"], timeoutMs);
    if (res.code !== 0 || !res.stdout.trim()) {
      if (logErrors) {
        const detail = res.stderr.trim() || res.stdout.trim() || res.errorMessage || `exit code ${res.code ?? "unknown"}`;
        console.warn(`[tailscale-https] status check failed: ${scrubLogMessage(detail)}`);
      }
      return null;
    }
    try {
      return parseTailscaleStatus(res.stdout);
    } catch (err) {
      if (logErrors) {
        console.warn(`[tailscale-https] invalid status output: ${scrubLogMessage(err)}`);
      }
      return null;
    }
  }

  private async ensureCert(
    binary: string,
    hostname: string,
    timeoutMs: number,
  ): Promise<{ ok: true; bundle: TailscaleCertBundle } | { ok: false; code: TailscaleSetupCode; error: string; actionUrl?: string; command?: string }> {
    const cached = this.loadCachedCert(hostname, RENEW_THRESHOLD_MS);
    if (cached) return { ok: true, bundle: cached };

    const cli = await this.runCli(
      binary,
      ["cert", "--cert-file=-", "--key-file=-", "--min-validity=168h", hostname],
      timeoutMs,
    );
    if (cli.code === 0) {
      try {
        const bundle = parseAndValidateTailscalePem(cli.stdout, hostname, this.now());
        this.saveCachedCert(hostname, bundle);
        return { ok: true, bundle };
      } catch (err) {
        return {
          ok: false,
          code: "cert_failed",
          error: scrubLogMessage(err),
        };
      }
    }

    const detail = `${cli.stderr}\n${cli.stdout}\n${cli.errorMessage ?? ""}`.trim();
    if (!this.windows && /access denied|check prefs|operator/i.test(detail)) {
      return {
        ok: false,
        code: "operator_required",
        command: OPERATOR_COMMAND,
        error: "Grant your user permission to fetch Tailscale certificates once by running the command below, then try again.",
      };
    }
    if (/does not have https enabled|https is not enabled|enable https|magicdns/i.test(detail)) {
      return {
        ok: false,
        code: "https_disabled",
        actionUrl: TAILSCALE_DNS_SETTINGS_URL,
        error: "Enable MagicDNS and HTTPS Certificates once in your Tailscale DNS settings, then try again.",
      };
    }

    // Fall back to a still-valid cached cert (>60s remaining) if temporary renewal fails offline.
    const fallbackCached = this.loadCachedCert(hostname, 60_000);
    if (fallbackCached) return { ok: true, bundle: fallbackCached };

    return {
      ok: false,
      code: "cert_failed",
      actionUrl: TAILSCALE_DNS_SETTINGS_URL,
      error: "Could not obtain a Tailscale HTTPS certificate. Make sure MagicDNS and HTTPS Certificates are enabled in Tailscale DNS settings, then try again.",
    };
  }

  private inTurn(work: () => Promise<void>): Promise<void> {
    const done = this.proxyWork.then(work);
    this.proxyWork = done.catch(() => undefined);
    return done;
  }

  private ensureProxyStarted(hostname: string, bundle: TailscaleCertBundle, tailscaleIps: string[]): Promise<void> {
    return this.inTurn(() => this.startProxy(hostname, bundle, tailscaleIps));
  }

  private async startProxy(hostname: string, bundle: TailscaleCertBundle, tailscaleIps: string[]): Promise<void> {
    if (this.closing) return;
    const { windows } = this;
    const bindAddresses = windows || this.allowLoopbackForTest ? ["127.0.0.1"] : tailscaleIps;
    if (!bindAddresses.length) {
      throw new Error("No active Tailscale IP address found on this machine.");
    }
    const desiredKey = bindAddresses.join(",");
    const openOnWindows = windows && ((port: number) =>
      windows.forwardTailscale(port, hostname, createHash("sha256").update(new X509Certificate(bundle.certPem).raw).digest("hex")));
    const running = this.proxy?.bindAddressesKey === desiredKey ? this.proxy : null;
    running?.updateCert(hostname, bundle.certPem, bundle.keyPem);
    if (running && (!openOnWindows || await openOnWindows(running.port).catch(() => false))) {
      this.persistActiveHttpsPort(hostname, bundle, running.port);
      this.clearBootRetry();
      this.notifyConfigChange();
      return;
    }
    const prevPort = this.proxy ? this.proxy.port : undefined;
    if (this.proxy) {
      await this.proxy.close().catch(() => undefined);
      this.proxy = null;
    }
    // Another program on Windows may have taken the port meanwhile. The next free one is then better than none.
    const explicitPort = windows ? this.httpsPort : prevPort ?? this.httpsPort;
    const preferredPort = explicitPort === undefined ? prevPort ?? this.persistedHttpsPort() : undefined;
    const proxy = await startLanHttpsProxy({
      runtimePort: this.runtimePort,
      webPort: this.webPort,
      ...(explicitPort !== undefined ? { httpsPort: explicitPort } : {}),
      ...(preferredPort !== undefined ? { preferredPort } : {}),
      ...(this.retryPreferredPortMs !== undefined ? { retryPreferredPortMs: this.retryPreferredPortMs } : {}),
      proxySecret: this.proxySecret,
      hostname,
      certPem: bundle.certPem,
      keyPem: bundle.keyPem,
      bindAddresses,
      ...(openOnWindows ? { openOnWindows } : {}),
      signInReturn: this.signInReturn,
      ...(this.allowLoopbackForTest ? { allowLoopbackForTest: true } : {}),
    }).catch((err: unknown) => {
      if (windows && prevPort !== undefined) {
        // Tailscale may only be restarting. Paired phones need the listener back.
        this.notifyConfigChange();
        this.scheduleBootRetry();
      }
      throw err;
    });
    if (this.closing) return proxy.close();
    this.proxy = proxy;
    this.persistActiveHttpsPort(hostname, bundle, proxy.port);
    this.clearBootRetry();
    this.notifyConfigChange();
    if (!this.renewTimer) {
      this.renewTimer = setInterval(() => {
        void this.refreshIfNeeded().catch(() => undefined);
      }, RENEW_INTERVAL_MS);
      this.renewTimer.unref();
    }
  }

  private async refreshIfNeeded(): Promise<void> {
    if (this.closing || !this.proxy) return;
    const binary = await this.findBinary();
    if (!binary) return;
    const parsed = await this.queryStatus(binary, 4000);
    if (
      !parsed ||
      parsed.backendState !== "Running" ||
      !parsed.dnsName ||
      !isValidTailscaleHostname(parsed.dnsName) ||
      !parsed.certDomains.includes(parsed.dnsName) ||
      (!this.allowLoopbackForTest && !parsed.tailscaleIps.length)
    ) {
      return;
    }
    const cert = await this.ensureCert(binary, parsed.dnsName, 20_000);
    if (cert.ok && !this.closing) {
      await this.ensureProxyStarted(parsed.dnsName, cert.bundle, parsed.tailscaleIps);
    }
  }

  private scheduleBootRetry(): void {
    if (this.closing || this.proxy || this.bootRetryTimer || !this.bootRetryDelaysMs.length) return;
    const idx = Math.min(this.bootRetryAttempt, this.bootRetryDelaysMs.length - 1);
    const delay = this.bootRetryDelaysMs[idx]!;
    this.bootRetryAttempt += 1;
    this.bootRetryTimer = setTimeout(() => {
      this.bootRetryTimer = null;
      void this.tryStartOnBoot();
    }, delay);
    this.bootRetryTimer.unref();
  }

  /** Waits briefly for an in-flight boot startup attempt so the runtime gets the active HTTPS proxy config immediately. */
  async waitForInitialBoot(timeoutMs = 1_500): Promise<void> {
    if (!this.inFlightBoot || this.proxy || this.closing) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.inFlightBoot,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs));
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Non-blocking boot-time check: if Tailscale is already installed, running, and has a cached
   * (or immediately fetchable) HTTPS certificate, starts the Tailscale HTTPS proxy immediately so
   * already-paired remote devices keep working across restarts. If Tailscale was previously used
   * or paired remote sessions exist, retries in the background until Tailscale finishes connecting.
   */
  async tryStartOnBoot(): Promise<void> {
    if (this.closing || this.proxy) return;
    if (this.inFlightBoot) return this.inFlightBoot;
    const run = this.runBootAttempt().finally(() => {
      if (this.inFlightBoot === run) this.inFlightBoot = null;
    });
    this.inFlightBoot = run;
    return run;
  }

  private async runBootAttempt(): Promise<void> {
    if (this.closing || this.proxy) return;
    const binary = await this.findBinary();
    if (!binary) return;
    const shouldRetryIfUnavailable = this.hasCachedConfig() || Boolean(this.hasPairedRemoteSessions?.());
    try {
      const parsed = await this.queryStatus(binary, 4000);
      if (
        !parsed ||
        parsed.backendState !== "Running" ||
        !parsed.dnsName ||
        !isValidTailscaleHostname(parsed.dnsName) ||
        !parsed.certDomains.includes(parsed.dnsName) ||
        (!this.allowLoopbackForTest && !parsed.tailscaleIps.length)
      ) {
        if (shouldRetryIfUnavailable) this.scheduleBootRetry();
        return;
      }
      const cert = await this.ensureCert(binary, parsed.dnsName, 8000);
      if (!cert.ok) {
        if (shouldRetryIfUnavailable) this.scheduleBootRetry();
        return;
      }
      await this.ensureProxyStarted(parsed.dnsName, cert.bundle, parsed.tailscaleIps);
      const origin = this.activeOrigin();
      if (origin) console.log(`[tailscale-https] listening on ${origin}`);
    } catch {
      // Never delay or block local startup if Tailscale is offline or still coming up.
      if (shouldRetryIfUnavailable) this.scheduleBootRetry();
    }
  }

  /** Read-only status summary without launching apps or initiating Tailscale sign-in. */
  async status(): Promise<TailscaleStatusSummary> {
    if (this.proxy) {
      return {
        ready: true,
        origin: this.proxy.origin(),
        hostname: this.proxy.hostname(),
      };
    }
    const binary = await this.findBinary();
    if (!binary) {
      return {
        ready: false,
        code: "not_installed",
        actionUrl: TAILSCALE_DOWNLOAD_URL,
        error: "Install Tailscale on this computer and sign in to generate remote pairing links.",
      };
    }
    const parsed = await this.queryStatus(binary, 3000);
    if (!parsed) {
      return {
        ready: false,
        code: "not_connected",
        error: "Open the Tailscale app on this computer and connect, then try again.",
      };
    }
    if (parsed.backendState === "NeedsLogin" || parsed.backendState === "NoState" || parsed.backendState === "Stopped") {
      return {
        ready: false,
        code: "needs_login",
        ...(parsed.authUrl ? { actionUrl: parsed.authUrl } : {}),
        error: parsed.authUrl
          ? "Sign in to Tailscale on this computer, then try generating the pairing link again."
          : "Open the Tailscale app on this computer and sign in, then try again.",
      };
    }
    if (parsed.backendState !== "Running" || (!this.allowLoopbackForTest && !parsed.tailscaleIps.length)) {
      return {
        ready: false,
        code: "not_connected",
        error: "Open the Tailscale app on this computer and connect, then try again.",
      };
    }
    if (!parsed.dnsName || !isValidTailscaleHostname(parsed.dnsName) || !parsed.certDomains.includes(parsed.dnsName)) {
      return {
        ready: false,
        code: "https_disabled",
        dnsName: parsed.dnsName || undefined,
        actionUrl: TAILSCALE_DNS_SETTINGS_URL,
        error: "Enable MagicDNS and HTTPS Certificates once in your Tailscale DNS settings, then try again.",
      };
    }
    return {
      ready: false,
      hostname: parsed.dnsName,
      dnsName: parsed.dnsName,
    };
  }

  /** Automatically verifies/brings up Tailscale, fetches the HTTPS certificate, and starts the proxy. */
  async prepare(): Promise<TailscalePrepareResult> {
    if (this.closing) {
      return { ready: false, code: "proxy_failed", error: "The local service is shutting down." };
    }
    if (this.inFlightPrepare) return this.inFlightPrepare;
    const run = this.runPrepare().finally(() => {
      if (this.inFlightPrepare === run) this.inFlightPrepare = null;
    });
    this.inFlightPrepare = run;
    return run;
  }

  private async runPrepare(): Promise<TailscalePrepareResult> {
    const binary = await this.findBinary();
    if (!binary) {
      return {
        ready: false,
        code: "not_installed",
        actionUrl: TAILSCALE_DOWNLOAD_URL,
        error: "Install Tailscale on this computer and sign in to generate remote pairing links.",
      };
    }

    let parsed = await this.queryStatus(binary, 4000, process.platform !== "darwin");
    if (!parsed && process.platform === "darwin") {
      const macApp = findTrustedMacApp(MAC_TAILSCALE_APP_PATHS);
      if (macApp && (await this.openMacApp(macApp))) {
        const deadline = this.now() + 4000;
        while (this.now() < deadline && !parsed) {
          await new Promise((r) => setTimeout(r, 500));
          parsed = await this.queryStatus(binary, 2000, this.now() + 500 >= deadline);
        }
      }
      if (!parsed) {
        parsed = await this.queryStatus(binary, 2000, true);
      }
    }

    if (!parsed) {
      return {
        ready: false,
        code: "not_connected",
        error: "Open the Tailscale app on this computer and connect, then try again.",
      };
    }

    if (parsed.backendState === "Stopped") {
      await this.runCli(binary, ["up", "--timeout=5s"], 6000);
      parsed = (await this.queryStatus(binary, 3000)) ?? parsed;
    }

    if (parsed.backendState === "NeedsLogin" || parsed.backendState === "NoState" || parsed.backendState === "Stopped") {
      let authUrl = parsed.authUrl;
      if (!authUrl) {
        const upRes = await this.runCli(binary, ["up", "--timeout=3s"], 4000);
        authUrl = extractTailscaleAuthUrl(`${upRes.stdout}\n${upRes.stderr}`);
        parsed = (await this.queryStatus(binary, 3000)) ?? parsed;
        authUrl ??= parsed.authUrl;
      }
      if (parsed.backendState !== "Running") {
        if (!authUrl && process.platform === "darwin") {
          const macApp = findTrustedMacApp(MAC_TAILSCALE_APP_PATHS);
          if (macApp) await this.openMacApp(macApp).catch(() => false);
        }
        return {
          ready: false,
          code: "needs_login",
          ...(authUrl ? { actionUrl: authUrl } : {}),
          error: authUrl
            ? "Sign in to Tailscale on this computer, then try generating the pairing link again."
            : "Open the Tailscale app on this computer and sign in, then try again.",
        };
      }
    }

    if (parsed.backendState !== "Running" || (!this.allowLoopbackForTest && !parsed.tailscaleIps.length)) {
      return {
        ready: false,
        code: "not_connected",
        error: "Open the Tailscale app on this computer and connect, then try again.",
      };
    }

    if (!parsed.dnsName || !isValidTailscaleHostname(parsed.dnsName) || !parsed.certDomains.includes(parsed.dnsName)) {
      return {
        ready: false,
        code: "https_disabled",
        ...(parsed.dnsName ? { dnsName: parsed.dnsName } : {}),
        actionUrl: TAILSCALE_DNS_SETTINGS_URL,
        error: "Enable MagicDNS and HTTPS Certificates once in your Tailscale DNS settings, then try again.",
      };
    }

    const cert = await this.ensureCert(binary, parsed.dnsName, 60_000);
    if (!cert.ok) {
      return {
        ready: false,
        code: cert.code,
        error: cert.error,
        dnsName: parsed.dnsName,
        ...(cert.actionUrl ? { actionUrl: cert.actionUrl } : {}),
        ...(cert.command ? { command: cert.command } : {}),
      };
    }

    try {
      await this.ensureProxyStarted(parsed.dnsName, cert.bundle, parsed.tailscaleIps);
    } catch (err) {
      return {
        ready: false,
        code: "proxy_failed",
        error: `Could not start the Tailscale HTTPS listener: ${scrubLogMessage(err)}`,
      };
    }

    const proxyConfig = this.activeProxyConfig();
    const origin = this.activeOrigin();
    if (!proxyConfig || !origin) {
      return {
        ready: false,
        code: "proxy_failed",
        error: "Could not start the Tailscale HTTPS listener.",
      };
    }

    return {
      ready: true,
      origin,
      hostname: proxyConfig.hostname,
      httpsPort: proxyConfig.httpsPort,
      proxyConfig,
    };
  }

  async close(): Promise<void> {
    this.closing = true;
    this.clearBootRetry();
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
    if (this.proxy) {
      const target = this.proxy;
      this.proxy = null;
      this.notifyConfigChange();
      await target.close().catch(() => undefined);
    }
    // One that is still starting closes itself.
    await this.proxyWork;
  }
}
