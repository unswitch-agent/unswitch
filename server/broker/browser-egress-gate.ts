// Shared types, strict HTTP/TLS authority validator, redirect checker, and VM boot helpers for BrowserAuthority.
import { type ChildProcess } from "node:child_process";
import type { Duplex } from "node:stream";
import { httpTarget } from "../../shared/http-target.ts";
import browserGuestPins from "../../shared/browser-guest-pins.json" with { type: "json" };
import { scrubCardNumbers, scrubSensitiveText } from "../desktop/guardrails.ts";
import { browserEgressPoolStats, type BrowserReply } from "../egress/dispatch.ts";
import type { CheckedWebRequest } from "../egress/request.ts";
import type { BrowserGuestHandle, BrowserImageStatus } from "../guest/browser-launch.ts";
import { assertPublicHostLiteral } from "../security/ssrf.ts";
import { attachJsonLineReader, encodeJsonLine } from "../workers/framing.mjs";
import type { BrowserPermissions } from "./browser-permissions.ts";
import type { BrowserInstallerTestHooks } from "./browser-guest-installer.ts";
import type { BrokerWebPolicyOwner } from "./web-policy-owner.ts";

export const MAX_BROWSER_SESSIONS = 1;
export const BROWSER_PRESENCE_TTL_MS = 20_000;
export const BROWSER_IDLE_TIMEOUT_MS = 30 * 60_000;
export const BROWSER_STALE_FRAME_MS = 15_000;
export const BROWSER_MAX_STEPS_PER_TURN = 80;
export const BROWSER_MAX_BANDWIDTH_BPS = 1_500_000;
export const BROWSER_MAX_BLOCKED_ORIGINS = 32;
export const BROWSER_MAX_APPROVED_ORIGINS = 16;

export type BrowserMode = "agent" | "takeover" | "paused";
export type BrowserPauseReason =
  | "user-paused"
  | "visibility-lost"
  | "presence-expired"
  | "stale-frames"
  | "disconnected"
  | "takeover-requested"
  | null;

export interface BrowserElementRef {
  ref: string;
  inDialog?: true;
  tag: string;
  role: string;
  name: string;
  inputType: string;
  isPassword: boolean;
  isSubmit: boolean;
  isFileInput: boolean;
  isDownloadLink: boolean;
  formActionOrigin: string;
  disabled: boolean;
  readonly: boolean;
  href: string;
  bounds?: { x: number; y: number; w: number; h: number };
}

export interface BrowserBlockedOrigin {
  origin: string;
  navigation?: true;
  resourceParent?: string;
  reason: string;
  hardDenied: boolean;
  resources: Array<"style" | "script" | "font" | "image">;
  count: number;
  lastSeenAt: number;
}

export interface BrowserFramePayload {
  seq: number;
  docEpoch: number;
  modeEpoch: number;
  capturedAt: number;
  width: number;
  height: number;
  quality: number;
  jpegBase64: string;
}

export interface BrowserMetrics {
  coldStartMs: number;
  sandboxVerified: boolean;
  chromiumVersion: string;
  requestsAllowed: number;
  requestsDenied: number;
  requestsFailed: number;
  peakActiveWorkers: number;
  framesReceived: number;
  framesDropped: number;
  lastFrameAgeMs: number;
  lastInputLatencyMs: number;
  stopDurationMs: number | null;
}

export interface BrowserSessionSnapshot {
  scopeId: string;
  chatId: string;
  controllerSessionId: string | null;
  mode: BrowserMode;
  modeEpoch: number;
  docEpoch: number;
  navigationEpoch: number;
  pauseReason: BrowserPauseReason;
  resumeTakeover?: boolean;
  cookieSyncFailed?: boolean;
  turnActive: boolean;
  currentUrl: string;
  currentTitle: string;
  filePicker?: import("../../shared/browser-navigation.ts").BrowserFilePicker;
  sessionActions?: boolean;
  resourceOrigins?: string[];
  permissionRevision?: number;
  approvedOrigins: string[];
  blockedOrigins: BrowserBlockedOrigin[];
  viewport: { width: number; height: number };
  metrics: BrowserMetrics;
}

export interface ProxyParsedRequest {
  id: number;
  scheme: "http" | "https";
  tunnelHost: string;
  tunnelPort: number;
  tlsServerName: string | null;
  authorityHost: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  bodyBase64?: string;
}

export type BrowserDispatchFn = (
  dataDir: string,
  request: CheckedWebRequest,
  signal: AbortSignal,
  authorize: () => void | Promise<void>,
) => Promise<BrowserReply>;

export interface BrowserAuthorityTestHooks {
  launchGuest?: (dataDir: string) => BrowserGuestHandle;
  spawnProxyWorker?: (dataDir: string) => ChildProcess;
  dispatchBrowser?: BrowserDispatchFn;
  getImageStatus?: (dataDir: string) => BrowserImageStatus;
  installer?: BrowserInstallerTestHooks;
  presenceTtlMs?: number;
  maxBandwidthBps?: number;
}

const DNS_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function normalizeOrigin(raw: string): string {
  const url = httpTarget(raw);
  if (!url) throw new Error("Expected a valid HTTP or HTTPS URL without embedded credentials.");
  assertPublicHostLiteral(url);
  return url.origin;
}

export function scrubText(text: unknown, maxLen: number): string {
  const raw = typeof text === "string" ? text : "";
  return scrubSensitiveText(scrubCardNumbers(raw)).slice(0, maxLen);
}

/**
 * Verifies strict agreement across CONNECT tunnel destination, TLS SNI, HTTP Host authority,
 * and policy URL before the Vault Broker authorizes or dispatches any upstream request.
 */
export function validateParsedProxyRequest(raw: unknown): ProxyParsedRequest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!Number.isSafeInteger(r.id) || (r.id as number) <= 0) return null;
  if (r.scheme !== "https" && r.scheme !== "http") return null;
  if (typeof r.tunnelHost !== "string" || !DNS_HOST_RE.test(r.tunnelHost)) return null;
  if (typeof r.authorityHost !== "string" || !DNS_HOST_RE.test(r.authorityHost)) return null;
  const expectedPort = r.scheme === "https" ? 443 : 80;
  if (r.tunnelPort !== expectedPort) return null;
  if (r.tlsServerName !== (r.scheme === "https" ? r.tunnelHost : null)) return null;
  if (r.authorityHost !== r.tunnelHost) return null;
  if (typeof r.method !== "string" || !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(r.method)) {
    return null;
  }
  if (typeof r.url !== "string" || r.url.length > 8192) return null;
  let parsed: URL;
  try {
    parsed = new URL(r.url);
  } catch {
    return null;
  }
  const urlPort = parsed.port ? Number(parsed.port) : expectedPort;
  if (
    parsed.protocol !== `${r.scheme}:` ||
    parsed.username ||
    parsed.password ||
    parsed.hostname.toLowerCase() !== r.tunnelHost ||
    urlPort !== expectedPort
  ) {
    return null;
  }
  const headers: Record<string, string> = {};
  if (r.headers && typeof r.headers === "object" && !Array.isArray(r.headers)) {
    for (const [k, v] of Object.entries(r.headers as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (typeof v !== "string" || /[\r\n\0]/.test(lower) || /[\r\n\0]/.test(v)) continue;
      if (lower === "upgrade" || lower === "connection" || lower === "proxy-authorization") continue;
      // A Cookie header combines multiple accepted cookies. Never send a
      // truncated session or credential, even if it spans several chunks.
      if (v.length > (lower === "cookie" || lower === "authorization" ? 16_384 : 8192)) return null;
      headers[lower] = v;
    }
  }
  const bodyBase64 = typeof r.bodyBase64 === "string" ? r.bodyBase64 : undefined;
  return {
    id: r.id as number,
    scheme: r.scheme,
    tunnelHost: r.tunnelHost,
    tunnelPort: expectedPort,
    tlsServerName: r.scheme === "https" ? (r.tlsServerName as string) : null,
    authorityHost: r.authorityHost,
    method: r.method,
    url: parsed.href,
    headers,
    ...(bodyBase64 ? { bodyBase64 } : {}),
  };
}

export interface ProxyDispatchContext {
  dataDir: string;
  webPolicy: BrokerWebPolicyOwner;
  dispatchBrowserImpl: BrowserDispatchFn;
  proxyWorker: ChildProcess;
  abortSignal: AbortSignal;
  isStopped: () => boolean;
  page: ActiveScope;
  metrics: BrowserMetrics;
  assertLiveSendGrant: (url: URL, method: string, destination?: string, dependency?: boolean) => void;
  recordBlockedOrigin: (origin: string, reason: string, hardDenied: boolean, destination?: string) => void;
}

// Plain HTTP navigations can lack Fetch Metadata. Use the fallback only for
// notices and error pages. A declared subresource wins even if it wants HTML.
function destinationHint(req: ProxyParsedRequest) {
  const dest = req.headers["sec-fetch-dest"];
  if (dest) return dest;
  const mode = req.headers["sec-fetch-mode"];
  if (mode === "navigate" || (!mode && /\btext\/html\b/i.test(req.headers.accept ?? ""))) return "document";
}

// The proxy serves this response at the requested origin. Keep errors, URL
// paths and tokens out of the page, including responses readable by scripts.
function browserFailureResponse(req: ProxyParsedRequest, url: URL) {
  const isDocument = destinationHint(req) === "document";
  const headers = [
    "content-type", isDocument ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
    "cache-control", "no-store", "referrer-policy", "no-referrer", "x-content-type-options", "nosniff",
    "content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  ];
  const guidance = req.method === "GET" && !req.bodyBase64
    ? "<p>To try again, select <strong>Take control</strong>, then <strong>Reload page</strong> in the toolbar.</p>" +
      "<p>If this was a one-time link, you may need a new one.</p>"
    : "<p>The site may have received your request. Check whether it went through before submitting it again.</p>";
  // Only the scheme and validated DNS authority can appear in url.origin.
  const body = isDocument
    ? `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>Could not load page</title><style>body{margin:0;background:#f8fafc;color:#172033;font:clamp(1rem,3vw,2.5rem)/1.35 system-ui,sans-serif}` +
      `main{width:88%;max-width:70rem;margin:6vh auto;overflow-wrap:anywhere}h1{font-size:1.4em;margin:0}p{margin:.75em 0}` +
      `bdi{font-size:.85em;color:#475569}</style></head><body><main><h1>Could not load this page</h1>` +
      `<bdi>${url.origin}</bdi>${guidance}</main></body></html>`
    : "The browser could not load this resource.";
  return { op: "http_response", id: req.id, status: 502, headers, bodyBase64: Buffer.from(body).toString("base64") };
}

// A grant can also be revoked during DNS, TCP or TLS setup. Treat that as
// the same policy denial as the initial check, without suggesting a retry.
class BrowserSendDenied extends Error {}

export async function dispatchBrowserProxyRequest(ctx: ProxyDispatchContext, raw: unknown): Promise<void> {
  const req = validateParsedProxyRequest(raw);
  const rawId = raw && typeof raw === "object" ? (raw as { id?: unknown }).id : undefined;
  const reply = (payload: Record<string, unknown>) => {
    if (ctx.isStopped() || ctx.proxyWorker.stdin?.destroyed) return;
    try {
      ctx.proxyWorker.stdin?.write(encodeJsonLine(payload));
    } catch {
      // Proxy worker closed.
    }
  };
  if (!req) {
    ctx.metrics.requestsDenied++;
    if (Number.isSafeInteger(rawId)) {
      reply({
        op: "http_response",
        id: rawId,
        status: 403,
        headers: ["content-type", "text/plain; charset=utf-8"],
        bodyBase64: Buffer.from("Malformed or mismatched browser proxy authority.").toString("base64"),
      });
    }
    return;
  }

  const url = new URL(req.url);
  const noticeDestination = destinationHint(req);
  const epoch = ctx.page.permissions.requestEpoch;
  const resource = await ctx.page.permissions.match(ctx.page, req);
  const authorize = () => {
    try {
      if (req.headers["sec-fetch-dest"] !== "document" && epoch !== ctx.page.permissions.requestEpoch && !ctx.page.approvedOrigins.has(url.origin))
        throw new Error("Browser page changed.");
      const dependency = resource?.live() && ctx.webPolicy.evaluateBrowserPolicy(ctx.page.currentUrl, "GET").decision !== "deny";
      ctx.assertLiveSendGrant(url, req.method, noticeDestination, dependency);
    } catch (err) {
      throw new BrowserSendDenied(err instanceof Error ? err.message : "Request blocked by browser policy.");
    }
  };
  const checked: CheckedWebRequest = {
    url: req.url,
    method: req.method,
    headers: req.headers,
    ...(req.bodyBase64 ? { bodyBase64: req.bodyBase64 } : {}),
  };

  try {
    authorize();
    const poolStatsBefore = browserEgressPoolStats();
    ctx.metrics.peakActiveWorkers = Math.max(ctx.metrics.peakActiveWorkers, poolStatsBefore.active + 1);
    const response = await ctx.dispatchBrowserImpl(ctx.dataDir, checked, ctx.abortSignal, authorize);
    if (ctx.isStopped()) return;

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.findIndex((header, i) => i % 2 === 0 && header.toLowerCase() === "location");
      const loc = location >= 0 ? response.headers[location + 1] : undefined;
      if (loc) {
        let resolved: URL | null = null;
        try {
          const candidate = new URL(loc, url);
          resolved = httpTarget(candidate.href) ?? null;
          if (resolved) assertPublicHostLiteral(resolved);
        } catch {
          resolved = null;
        }
        if (!resolved) {
          ctx.metrics.requestsDenied++;
          reply({
            op: "http_response",
            id: req.id,
            status: 403,
            headers: ["content-type", "text/plain; charset=utf-8"],
            bodyBase64: Buffer.from("Redirect to non-public or invalid address blocked.").toString("base64"),
          });
          return;
        }
        const redirPolicy = ctx.webPolicy.evaluateBrowserPolicy(resolved.href, "GET");
        if (redirPolicy.decision === "deny") {
          ctx.metrics.requestsDenied++;
          ctx.recordBlockedOrigin(resolved.origin, redirPolicy.reason, true, noticeDestination);
          reply({
            op: "http_response",
            id: req.id,
            status: 403,
            headers: ["content-type", "text/plain; charset=utf-8"],
            bodyBase64: Buffer.from(redirPolicy.reason).toString("base64"),
          });
          return;
        }
        if (!ctx.page.approvedOrigins.has(resolved.origin) && !resource?.live()) {
          // The approved site may already have exchanged a one-use link for
          // a session. Keep its cookies, without following the unapproved hop.
          authorize();
          const headers = ["content-type", "text/plain; charset=utf-8", "x-unswitch-blocked", "redirect-unapproved", "cache-control", "no-store"];
          for (let i = 0; i + 1 < response.headers.length; i += 2) {
            if (response.headers[i]?.toLowerCase() === "set-cookie") headers.push("set-cookie", response.headers[i + 1]!);
          }
          ctx.metrics.requestsDenied++;
          ctx.recordBlockedOrigin(resolved.origin, "Redirect requires explicit approval.", false, noticeDestination);
          reply({
            op: "http_response",
            id: req.id,
            status: 403,
            headers,
            bodyBase64: Buffer.from(`Redirect to unapproved origin ${resolved.origin} blocked.`).toString("base64"),
          });
          return;
        }
      }
    }

    ctx.metrics.requestsAllowed++;
    if (response.status >= 200 && response.status < 300) resource?.preflightSucceeded?.();
    reply({
      op: "http_response",
      id: req.id,
      status: response.status,
      headers: response.headers,
      bodyBase64: response.bodyBase64,
    });
  } catch (err) {
    if (err instanceof BrowserSendDenied) {
      ctx.metrics.requestsDenied++;
      reply({
        op: "http_response",
        id: req.id,
        status: 403,
        headers: ["content-type", "text/plain; charset=utf-8", "x-unswitch-blocked", "1", "cache-control", "no-store"],
        bodyBase64: Buffer.from(err.message).toString("base64"),
      });
      return;
    }
    ctx.metrics.requestsFailed++;
    reply(browserFailureResponse(req, url));
  }
}

export interface PendingGuestCommand {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  isAgent: boolean;
}

export interface FrameSubscriber {
  sessionId: string;
  send: (event: Record<string, unknown>) => void;
  close: () => void;
  signal: AbortSignal;
}

export interface ActiveScope {
  scopeId: string;
  chatId: string;
  controllerSessionId: string | null;
  mode: BrowserMode;
  modeEpoch: number;
  docEpoch: number;
  navigationEpoch: number;
  pauseReason: BrowserPauseReason;
  resumeTakeover?: boolean;
  cookieSyncFailed?: boolean;
  turnActive: boolean;
  supervisorVisible: boolean;
  presenceExpiresAt: number;
  lastActivityAt: number;
  lastAckedFrameSeq: number;
  lastAckedAt: number;
  lastInputSeq: number;
  reloading: boolean;
  stepsThisTurn: number;
  currentUrl: string;
  currentTitle: string;
  viewport: { width: number; height: number };
  filePicker?: import("../../shared/browser-navigation.ts").BrowserFilePicker;
  permissions: BrowserPermissions;
  approvedOrigins: Set<string>;
  savedOrigins: Set<string>;
  blockedOrigins: Map<string, BrowserBlockedOrigin>;
  refs: Map<string, BrowserElementRef>;
  abort: AbortController;
  agentAbort: AbortController | null;
  inFlightAgent: Promise<void> | null;
  stopped: boolean;
  closing: boolean;
  guest: BrowserGuestHandle;
  proxyWorker: ChildProcess;
  nextCmdId: number;
  pendingCommands: Map<number, PendingGuestCommand>;
  latestFrame: BrowserFramePayload | null;
  capturingFrame?: boolean;
  frameSeq: number;
  frameRetry?: NodeJS.Timeout;
  subscribers: Set<FrameSubscriber>;
  bandwidthSamples: Array<{ at: number; bytes: number }>;
  qualityLowSince: number | null;
  currentQuality: number;
  metrics: BrowserMetrics;
  watchdog: NodeJS.Timeout;
}

export function applyPageResult(scope: ActiveScope, result: Record<string, unknown>) {
  if (typeof result.url === "string") scope.permissions.updateUrl(scope, result.url);
  if (typeof result.title === "string") scope.currentTitle = scrubText(result.title, 300);
  if (Number.isInteger(result.docEpoch) && result.docEpoch !== scope.docEpoch) {
    scope.docEpoch = Number(result.docEpoch);
    scope.filePicker = undefined;
    scope.refs.clear();
  }
}

export function snapshotOfScope(scope: ActiveScope): BrowserSessionSnapshot {
  return {
    scopeId: scope.scopeId,
    chatId: scope.chatId,
    controllerSessionId: scope.controllerSessionId,
    mode: scope.mode,
    modeEpoch: scope.modeEpoch,
    docEpoch: scope.docEpoch,
    navigationEpoch: scope.navigationEpoch,
    pauseReason: scope.pauseReason,
    ...(scope.mode === "paused" && scope.resumeTakeover ? { resumeTakeover: true } : {}),
    ...(scope.cookieSyncFailed ? { cookieSyncFailed: true } : {}),
    turnActive: scope.turnActive,
    currentUrl: scope.currentUrl,
    currentTitle: scope.currentTitle,
    ...(scope.filePicker ? { filePicker: scope.filePicker } : {}),
    sessionActions: scope.permissions.actions,
    permissionRevision: scope.permissions.revision,
    resourceOrigins: [...scope.permissions.resources].filter(origin => scope.approvedOrigins.has(origin)),
    approvedOrigins: [...scope.approvedOrigins],
    blockedOrigins: [...scope.blockedOrigins.values()],
    viewport: { ...scope.viewport },
    metrics: {
      ...scope.metrics,
      lastFrameAgeMs: scope.latestFrame ? Math.max(0, Date.now() - scope.latestFrame.capturedAt) : 0,
    },
  };
}

export function sanitizeSnapshotElements(rawEls: unknown): BrowserElementRef[] {
  if (!Array.isArray(rawEls)) return [];
  const safeElements: BrowserElementRef[] = [];
  const seen = new Set<string>();
  for (const item of rawEls.slice(0, 120)) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    if (typeof e.ref !== "string" || !/^@e[1-9]\d{0,8}$/.test(e.ref)) continue;
    if (seen.has(e.ref)) throw new Error("Ambiguous control reference. Take a fresh browser_snapshot.");
    seen.add(e.ref);
    const b = e.bounds && typeof e.bounds === "object" ? (e.bounds as Record<string, unknown>) : null;
    const bounds = b && Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.w) && Number.isFinite(b.h) && Number(b.w) >= 1 && Number(b.h) >= 1
      ? { x: Math.round(Number(b.x)), y: Math.round(Number(b.y)), w: Math.round(Number(b.w)), h: Math.round(Number(b.h)) }
      : undefined;
    safeElements.push({
      ref: e.ref,
      ...(e.inDialog === true ? { inDialog: true } : {}),
      tag: scrubText(e.tag, 32),
      role: scrubText(e.role, 32),
      name: scrubText(e.name, 140),
      inputType: scrubText(e.inputType, 32),
      isPassword: e.isPassword === true,
      isSubmit: e.isSubmit === true,
      isFileInput: e.isFileInput === true,
      isDownloadLink: e.isDownloadLink === true,
      formActionOrigin: typeof e.formActionOrigin === "string" ? e.formActionOrigin.slice(0, 200) : "",
      disabled: e.disabled === true,
      readonly: e.readonly === true,
      href: typeof e.href === "string" ? scrubText(e.href, 300) : "",
      ...(bounds ? { bounds } : {}),
    });
  }
  return safeElements;
}

export function evaluateFrameBandwidth(state: {
  samples: Array<{ at: number; bytes: number }>;
  currentQuality: number;
  qualityLowSince: number | null;
  maxBandwidthBps: number;
  approxBytes: number;
  now: number;
}): {
  drop: boolean;
  nextSamples: Array<{ at: number; bytes: number }>;
  nextQuality: number;
  nextQualityLowSince: number | null;
  qualityChanged: boolean;
} {
  const pruned = state.samples.filter((s) => state.now - s.at <= 1_000);
  const windowBytes = pruned.reduce((acc, s) => acc + s.bytes, 0);
  if (windowBytes + state.approxBytes > state.maxBandwidthBps) {
    const lower = state.currentQuality > 35;
    return {
      drop: true,
      nextSamples: pruned,
      nextQuality: lower ? 35 : state.currentQuality,
      nextQualityLowSince: lower ? state.now : state.qualityLowSince,
      qualityChanged: lower,
    };
  }
  const nextSamples = [...pruned, { at: state.now, bytes: state.approxBytes }];
  if (windowBytes + state.approxBytes > state.maxBandwidthBps * 0.8 && state.currentQuality > 35) {
    return { drop: false, nextSamples, nextQuality: 35, nextQualityLowSince: state.now, qualityChanged: true };
  }
  if (
    state.currentQuality < 60 &&
    windowBytes < state.maxBandwidthBps * 0.4 &&
    state.qualityLowSince !== null &&
    state.now - state.qualityLowSince >= 5_000
  ) {
    return { drop: false, nextSamples, nextQuality: 60, nextQualityLowSince: null, qualityChanged: true };
  }
  return {
    drop: false,
    nextSamples,
    nextQuality: state.currentQuality,
    nextQualityLowSince: state.qualityLowSince,
    qualityChanged: false,
  };
}

export function deliverBrowserFrame(scope: ActiveScope, msg: Record<string, unknown>, jpegBase64: string, maxBandwidthBps: number) {
  const now = Date.now();
  scope.metrics.framesReceived++;
  const bw = evaluateFrameBandwidth({
    samples: scope.bandwidthSamples,
    currentQuality: scope.currentQuality,
    qualityLowSince: scope.qualityLowSince,
    maxBandwidthBps,
    approxBytes: jpegBase64.length,
    now,
  });
  scope.bandwidthSamples = bw.nextSamples;
  scope.currentQuality = bw.nextQuality;
  scope.qualityLowSince = bw.nextQualityLowSince;
  if (bw.qualityChanged) {
    try { scope.guest.child.stdin.write(encodeJsonLine({ op: "set_quality", quality: bw.nextQuality })); } catch { /* Closing. */ }
  }
  clearTimeout(scope.frameRetry);
  if (bw.drop) {
    scope.metrics.framesDropped++;
    // A static page may never produce another screencast frame after a burst.
    // Ask for a fresh one once the bandwidth window clears, without replaying stale pixels.
    if (jpegBase64.length <= maxBandwidthBps) {
      const epoch = scope.modeEpoch;
      scope.frameRetry = setTimeout(() => {
        if (!scope.stopped && scope.modeEpoch === epoch && (scope.mode !== "paused" || scope.subscribers.size > 0)) {
          try { scope.guest.child.stdin.write(encodeJsonLine({ op: "capture_frame" })); } catch { /* Closing. */ }
        }
      }, 1050);
      scope.frameRetry.unref();
    }
    return;
  }
  const frame: BrowserFramePayload = {
    seq: ++scope.frameSeq,
    docEpoch: Number.isInteger(msg.docEpoch) ? (msg.docEpoch as number) : scope.docEpoch,
    modeEpoch: scope.modeEpoch,
    capturedAt: Number.isFinite(msg.capturedAt) ? Number(msg.capturedAt) : now,
    width: Number.isFinite(msg.width) ? Number(msg.width) : scope.viewport.width,
    height: Number.isFinite(msg.height) ? Number(msg.height) : scope.viewport.height,
    quality: Number.isFinite(msg.quality) ? Number(msg.quality) : scope.currentQuality,
    jpegBase64,
  };
  scope.latestFrame = frame;
  scope.metrics.lastFrameAgeMs = Math.max(0, now - frame.capturedAt);
  for (const sub of scope.subscribers) {
    try { sub.send({ type: "frame", frame }); } catch { /* Cleaned up on close. */ }
  }
}

export async function bootBrowserVmSession(opts: {
  dataDir: string;
  signal?: AbortSignal;
  spawnProxyWorkerImpl: (dataDir: string) => ChildProcess;
  launchGuestImpl: (dataDir: string) => BrowserGuestHandle;
  onPostBootGuestLine: (guest: BrowserGuestHandle, line: string) => void;
}) {
  let proxyWorker: ChildProcess | undefined;
  let guest: BrowserGuestHandle | undefined;
  try {
    proxyWorker = opts.spawnProxyWorkerImpl(opts.dataDir);
    const pw = proxyWorker;
    const caPem = await new Promise<string>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error("Browser proxy worker timed out during startup.")), 15_000);
      pw.once("error", (e) => fail(e));
      pw.once("close", () => fail(new Error("Browser proxy worker exited before sending its session CA.")));
      if (!pw.stdout) return fail(new Error("Browser proxy worker stdout unavailable."));
      let buf = "";
      const onData = (chunk: Buffer | string) => {
        buf += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
        const nl = buf.indexOf("\n");
        if (nl === -1) return;
        const line = buf.slice(0, nl);
        pw.stdout?.off("data", onData);
        try {
          const frame = JSON.parse(line) as { op?: unknown; pem?: unknown };
          if (frame.op === "ca" && typeof frame.pem === "string" && frame.pem.includes("BEGIN CERTIFICATE")) {
            settled = true;
            clearTimeout(timer);
            resolve(frame.pem);
          } else {
            fail(new Error("Unexpected browser proxy worker greeting."));
          }
        } catch {
          fail(new Error("Invalid browser proxy worker greeting."));
        }
      };
      pw.stdout.on("data", onData);
    });

    guest = opts.launchGuestImpl(opts.dataDir);
    const g = guest;
    g.child.stdin.on("error", () => g.kill());
    const proxyFd3 = pw.stdio[3 as number] as Duplex;
    g.proxyTunnel.on("error", () => {
      try { pw.kill("SIGKILL"); } catch { /* Already exited. */ }
    });
    proxyFd3.on("error", () => g.kill());
    g.proxyTunnel.pipe(proxyFd3);
    proxyFd3.pipe(g.proxyTunnel);

    const readyInfo = await new Promise<{
      chromiumVersion: string;
      chromiumMajor: number;
      sandboxVerified: boolean;
      docEpoch: number;
      viewport: { width: number; height: number };
    }>((resolve, reject) => {
      let settled = false;
      let greeted = false;
      let stderrTail = "";
      const fail = (msg: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        reject(new Error(msg));
      };
      const onAbort = () => fail("Hosted browser startup was cancelled.");
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => fail("Hosted browser VM timed out during boot."), 90_000);
      g.child.stderr.on("data", (chunk: Buffer | string) => {
        if (stderrTail.length < 512) {
          stderrTail += (Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk).slice(0, 512 - stderrTail.length);
        }
      });
      g.child.once("close", () => fail(`Hosted browser VM exited before ready${stderrTail ? `: ${stderrTail.trim()}` : "."}`));
      g.child.once("error", (e) => fail(e.message));
      attachJsonLineReader(
        g.child.stdout,
        (line) => {
          if (settled) {
            opts.onPostBootGuestLine(g, line);
            return;
          }
          if (!greeted) {
            if (line !== "UNSWITCH-BROWSER-GUEST/1") {
              fail("Unexpected browser guest controller greeting.");
              return;
            }
            greeted = true;
            g.child.stdin.write(encodeJsonLine({ op: "boot", caPem }));
            return;
          }
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(line) as Record<string, unknown>;
          } catch {
            fail("Malformed browser guest startup frame.");
            return;
          }
          if (frame.op === "fatal") {
            fail(typeof frame.error === "string" ? frame.error : "Browser guest reported a fatal startup error.");
            return;
          }
          if (frame.op === "ready") {
            if (frame.sandboxVerified !== true) {
              fail("Chromium internal sandbox verification failed inside the guest VM.");
              return;
            }
            const major = Number(frame.chromiumMajor ?? 0);
            if (major > 0 && major < browserGuestPins.minChromiumMajor) {
              fail(`Browser Chromium major version ${major} is below minimum safe version ${browserGuestPins.minChromiumMajor}.`);
              return;
            }
            settled = true;
            clearTimeout(timer);
            opts.signal?.removeEventListener("abort", onAbort);
            resolve({
              chromiumVersion: String(frame.chromiumVersion ?? "Chromium"),
              chromiumMajor: major,
              sandboxVerified: true,
              docEpoch: Number.isInteger(frame.docEpoch) ? (frame.docEpoch as number) : 1,
              viewport:
                frame.viewport && typeof frame.viewport === "object"
                  ? {
                      width: Number((frame.viewport as { width?: unknown }).width) || 1280,
                      height: Number((frame.viewport as { height?: unknown }).height) || 800,
                    }
                  : { width: 1280, height: 800 },
            });
          }
        },
        { maxFrameBytes: 8 * 1024 * 1024, onOverflow: () => fail("Browser guest control frame overflow.") },
      );
    });

    return { proxyWorker: pw, guest: g, readyInfo };
  } catch (err) {
    try { proxyWorker?.kill("SIGKILL"); } catch { /* Already dead. */ }
    try { guest?.kill(); } catch { /* Already dead. */ }
    throw err;
  }
}
