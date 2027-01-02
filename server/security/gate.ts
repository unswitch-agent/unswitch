import type { WebPolicyCommit } from "./web-policy-ops.ts";
import { applyWebCommit } from "../store/web-permissions.ts";
import { LOCAL_USER } from "../store/db.ts";
import { SESSION_MAX_AGE_SECONDS } from "../broker/browser-sessions.ts";
/**
 * Who may talk to the local runtime.
 *
 *  1. Exact local host + same-origin browser checks (blocks DNS rebinding & cross-site requests).
 *  2. JSON-only mutating requests (except explicit binary and voice uploads), blocking HTML form posts.
 *  3. Per-browser random HttpOnly SameSite=Strict session cookies (persistent until signed out or
 *     revoked, with a 400-day sliding cookie Max-Age, individually revocable, port-scoped cookie name)
 *     issued exclusively by redeeming a single-use, short-lived pairing token through the outside
 *     Vault Broker (`sessions.*`).
 *  4. Authenticated launcher pairing channel (HMAC-SHA256 challenge-response over loopback
 *     verified inside the Vault Broker using the per-launch secret handed over on stdin).
 */
import { createHash, randomBytes } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { BRAND, brandCopy, REQUEST_KEY_HEADER } from "../../shared/brand.ts";
export { REQUEST_KEY_HEADER };
import { getBrokerClient } from "../broker/client.ts";
import { isPageChange } from "../broker/page-changes.ts";
import { isPermissionAnswer, MAX_PERMISSION_ANSWER_BYTES } from "../../shared/dispatch-permissions.ts";
import { sameSecret } from "../broker/protocol.ts";
import { readBoundedStream } from "../connectors/bounded-http.ts";
import { MAX_STANDARD_BODY_BYTES } from "./http-gateway.ts";
import { parseTailscaleHttpsOrigin } from "./lan-address.ts";

declare module "hono" {
  interface ContextVariableMap {
    deferBrokerCommit?: boolean;
    webPolicyError?: string;
    webPolicyCommitted?: boolean;
    driveUninstallToken?: string;
    mcpEnrollToken?: string;
    pairingInvitation?: string;
    pairingOrigin?: string;
  }
}

import {
  PORT,
  WEB_PORT,
  PROD,
  appOrigin,
  isCanonicalApiPath,
} from "./gate-helpers.ts";
export {
  PORT,
  WEB_PORT,
  PROD,
  appOrigin,
  isCanonicalApiPath,
};

const COOKIE_PORT = PROD ? PORT : WEB_PORT;
export const COOKIE_NAME = `${BRAND.cookieName}_${COOKIE_PORT}`;

const HEX_TOKEN = /^[a-f0-9]{64}$/;

const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

function summarizeUserAgent(ua: string | undefined): string {
  if (!ua) return "Browser";
  // On iPhone and iPad every browser also says Safari, and names itself in its own way.
  const browser = /Edg(?:iOS|A)?\//.test(ua)
    ? "Edge"
    : /(?:Chrome|CriOS)\//.test(ua) && !/Chromium\//.test(ua)
      ? "Chrome"
      : /(?:Firefox|FxiOS)\//.test(ua)
        ? "Firefox"
        : /Safari\//.test(ua) && !/Chrome\//.test(ua)
          ? "Safari"
          : "Browser";
  // Phones come first: an iPhone also says Mac OS X, and Android also says Linux.
  const os = /iPhone|iPod/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Mac OS X|Macintosh/.test(ua)
          ? "macOS"
          : /Windows/.test(ua)
            ? "Windows"
            : /Linux/.test(ua)
              ? "Linux"
              : "";
  return os ? `${browser} on ${os}` : browser;
}

const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`, ...(PROD ? [] : [`localhost:${WEB_PORT}`, `127.0.0.1:${WEB_PORT}`, `[::1]:${WEB_PORT}`])]);
const ORIGINS = new Set([...HOSTS].map((h) => `http://${h}`));

export interface LanHttpsProxyConfig {
  httpsPort: number;
  proxySecret: string;
  hostname: string;
}

export interface RequestOriginInfo {
  allowed: boolean;
  isHttps: boolean;
  host: string;
  expectedOrigin: string;
}

let lanProxyConfig: LanHttpsProxyConfig | null = null;

/** Registers the broker's Tailscale HTTPS proxy config so the runtime accepts authenticated proxied HTTPS traffic. */
export function configureLanHttpsProxy(config: LanHttpsProxyConfig | null): void {
  if (!config) {
    lanProxyConfig = null;
    return;
  }
  const cleanHost = config.hostname.trim().toLowerCase();
  if (!parseTailscaleHttpsOrigin(`https://${cleanHost}:${config.httpsPort}`)) {
    lanProxyConfig = null;
    return;
  }
  lanProxyConfig = {
    httpsPort: config.httpsPort,
    proxySecret: config.proxySecret,
    hostname: cleanHost,
  };
}

/** Classifies whether a request arrived via direct loopback HTTP or authenticated broker-terminated Tailscale HTTPS. */
export function resolveRequestOrigin(c: Context): RequestOriginInfo {
  const host = (c.req.header("host") ?? "").trim().toLowerCase();
  const proxyAuth = c.req.header("x-unswitch-proxy-auth");
  const proxyHost = c.req.header("x-unswitch-https-host")?.trim().toLowerCase();
  if (proxyAuth !== undefined || proxyHost !== undefined) {
    if (
      !lanProxyConfig ||
      typeof proxyAuth !== "string" ||
      !HEX_TOKEN.test(proxyAuth) ||
      !sameSecret(proxyAuth, lanProxyConfig.proxySecret) ||
      !proxyHost ||
      proxyHost !== host ||
      host !== `${lanProxyConfig.hostname}:${lanProxyConfig.httpsPort}`
    ) {
      return { allowed: false, isHttps: false, host, expectedOrigin: "" };
    }
    const origin = `https://${host}`;
    if (!parseTailscaleHttpsOrigin(origin)) {
      return { allowed: false, isHttps: false, host, expectedOrigin: "" };
    }
    return { allowed: true, isHttps: true, host, expectedOrigin: origin };
  }
  const allowed = HOSTS.has(host);
  return {
    allowed,
    isHttps: false,
    host,
    expectedOrigin: allowed ? `http://${host}` : "",
  };
}

/**
 * Keep the cookie which authenticated this request, even when the browser sent a narrower shadow cookie.
 */
const MAX_COOKIE_CANDIDATES = 16;
const MAX_COOKIE_SCAN = 128;
const selectedCookie = new WeakMap<Context, string>();
const authFailureCode = new WeakMap<Context, "challenge-expired" | "body-invalid" | "vault-locked">();
export function authFailureReason(c: Context): "challenge-expired" | "body-invalid" | "vault-locked" | undefined {
  return authFailureCode.get(c);
}
function cookieValues(c: Context) {
  const ordered: string[] = [];
  const seen = new Set<string>();
  let scanned = 0;
  for (const item of (c.req.header("cookie") ?? "").split(";")) {
    if (++scanned > MAX_COOKIE_SCAN) break;
    const [name, value] = item.trim().split("=");
    if (name === COOKIE_NAME && value && HEX_TOKEN.test(value) && !seen.has(value)) {
      seen.add(value);
      ordered.push(value);
    }
  }
  if (ordered.length <= MAX_COOKIE_CANDIDATES) return ordered;
  // RFC 6265 orders narrower path-shadow cookies first and `Path=/` last; always keep the tail (`F239`).
  const head = ordered.slice(0, 4);
  const tail = ordered.slice(-(MAX_COOKIE_CANDIDATES - head.length));
  return [...tail, ...head];
}
export function cookieOf(c: Context): string { return selectedCookie.get(c) ?? cookieValues(c)[0] ?? ""; }

function clearShadowCookies(c: Context, secure = false): boolean {
  const header = c.req.header("cookie") ?? "";
  if (header.split(";").filter(item => item.trim().startsWith(COOKIE_NAME + "=")).length < 2) return false;
  // Cookie headers omit Path. Clear the shadow at every narrower matching URL prefix.
  const path = new URL(c.req.url).pathname.split("/").filter(Boolean);
  for (let i = 1; i <= path.length; i++) {
    const prefix = "/" + path.slice(0, i).join("/");
    for (const candidate of [prefix, prefix + "/"]) {
      if (/^[/a-zA-Z0-9._%-]+$/.test(candidate)) {
        c.header("Set-Cookie", `${COOKIE_NAME}=; Path=${candidate}; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`, { append: true });
      }
    }
  }
  return true;
}

function selectCookie(c: Context, token: string, secure = false): boolean {
  selectedCookie.set(c, token);
  if (!clearShadowCookies(c, secure)) return false;
  c.header("Set-Cookie", sessionCookie(token, secure), { append: true });
  return true;
}

const sessionCookie = (value: string, secure = false) =>
  `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MAX_AGE_SECONDS}${secure ? "; Secure" : ""}`;

const requestProofOf = (c: Context): string => (c.req.header(REQUEST_KEY_HEADER) ?? "").trim();

/** `cookieOnly` is for the few requests a browser cannot attach a header to; each is guarded another way. */
export async function hasSessionAsync(c: Context, cookieOnly = false): Promise<boolean> {
  if (!cookieOnly) return verifyBrowserRequest(c);
  const reqOrigin = resolveRequestOrigin(c);
  if (!reqOrigin.allowed) return false;
  const transport = reqOrigin.isHttps ? "https" : "http";
  for (const token of selectedCookie.has(c) ? [cookieOf(c)] : cookieValues(c)) {
    const res = await getBrokerClient()
      .call<{ valid: boolean; locked?: true }>("sessions.verifyCookie", { cookieToken: token, transport })
      .catch(() => ({ valid: false as const }));
    if ("locked" in res && res.locked) {
      authFailureCode.set(c, "vault-locked");
      return false;
    }
    if (!res.valid) continue;
    selectCookie(c, token, reqOrigin.isHttps);
    return true;
  }
  return false;
}

const verifiedRequests = new WeakMap<Context, string>();
const verifiedSessionIds = new WeakMap<Context, string>();
const verifiedBodyAlreadyChecked = new WeakSet<Context>();

/** Returns the opaque broker-verified paired session ID for an authenticated request, if available. */
export function verifiedSessionId(c: Context): string | undefined {
  return verifiedSessionIds.get(c);
}
const pendingSignedCommits = new WeakMap<Context, string>();

type SignedActionOutcome = {
  permissionUpdated?: boolean;
  readReceipt?: import("../../shared/dispatch-permissions.ts").ReadReceipt;
  liveSessionId?: string;
  webCommit?: WebPolicyCommit;
  webError?: string;
  driveUninstallToken?: string;
  mcpEnrollToken?: string;
  invitation?: string;
  invitationOrigin?: string;
};

function applySignedActionOutcome(c: Context, outcome: SignedActionOutcome): void {
  if (outcome.readReceipt) c.set("readReceipt", outcome.readReceipt);
  if (outcome.permissionUpdated) c.set("permissionUpdated", true);
  if (outcome.liveSessionId) c.set("liveSessionId", outcome.liveSessionId);
  if (outcome.webCommit) {
    applyWebCommit(LOCAL_USER, outcome.webCommit);
    c.set("webPolicyCommitted", true);
  }
  if (outcome.webError) c.set("webPolicyError", outcome.webError);
  if (outcome.driveUninstallToken) c.set("driveUninstallToken", outcome.driveUninstallToken);
  if (outcome.mcpEnrollToken) c.set("mcpEnrollToken", outcome.mcpEnrollToken);
  if (outcome.invitation) c.set("pairingInvitation", outcome.invitation);
  if (outcome.invitationOrigin) c.set("pairingOrigin", outcome.invitationOrigin);
}

export class SignedActionExpired extends Error {
  constructor() { super("This browser approval expired or was withdrawn. Review the request again."); }
}

export function hasPendingSignedBrokerAction(c: Context): boolean {
  return pendingSignedCommits.has(c);
}

export async function commitSignedBrokerAction(c: Context, required = false): Promise<void> {
  const token = pendingSignedCommits.get(c);
  if (!token) {
    if (required) throw new SignedActionExpired();
    return;
  }
  pendingSignedCommits.delete(c);
  const outcome = await getBrokerClient().call<SignedActionOutcome & { committed: boolean }>("sessions.commitSignedAction", { token });
  if (!outcome?.committed) throw new SignedActionExpired();
  applySignedActionOutcome(c, outcome);
}

export async function discardSignedBrokerAction(c: Context): Promise<void> {
  const token = pendingSignedCommits.get(c);
  if (!token) return;
  pendingSignedCommits.delete(c);
  await getBrokerClient().call("sessions.discardSignedAction", { token }).catch(() => undefined);
}

export function verifiedBody(c: Context, bytes: Uint8Array) {
  const digest = verifiedRequests.get(c);
  return !digest || createHash("sha256").update(bytes).digest("hex") === digest;
}

/** The few addresses that take something other than JSON, and what each one takes. */
function uploadType(method: string, pathname: string): string | undefined {
  if (method.toUpperCase() !== "POST") return;
  if (pathname === "/api/voice/transcribe") return "audio/wav";
  if (pathname === "/api/import") return "application/zip";
  if (pathname === "/api/pages/inbox/files" || /^\/api\/chats\/[^/]+\/files$/.test(pathname)) return "application/octet-stream";
}

export const isStreamingBinaryUploadRoute = (method: string, pathname: string): boolean => uploadType(method, pathname) !== undefined;

export function isRouteOwnedSignedCommit(method: string, pathname: string): boolean {
  const upper = method.toUpperCase();
  if (upper === "GET") return pathname === "/api/plugins/telebee/preferences" || pathname === "/api/plugins/telebee/groups";
  if ((upper === "PUT" || upper === "DELETE") && pathname === "/api/connections/model-context") return true;
  if (upper === "PUT") return /^\/api\/pages\/[a-z]+\/accounts$/.test(pathname);
  if (upper === "PATCH") return pathname === "/api/plugins/openbudget/permissions" ||
    pathname === "/api/plugins/telebee/preferences" ||
    /^\/api\/plugins\/telebee\/groups\/[^/]+$/.test(pathname) ||
    pathname === "/api/settings/scheduled-connectors" ||
    pathname === "/api/settings/browser-sites" || pathname === "/api/settings/browser-chat-typing" ||
    /^\/api\/connections\/(?:[\w-]+|[\w-]+\/sensitive-changes|health\/(?:garmin|oura)\/policy)$/.test(pathname);
  if (upper === "POST") {
    return isPageChange(upper, pathname) || (
      /^\/api\/providers\/[\w-]+\/(?:verify|server-models)$/.test(pathname) ||
      /^\/api\/chats\/[\w-]+\/messages$/.test(pathname) ||
      pathname === "/api/reset" ||
      pathname === "/api/alerts/phone" ||
      pathname === "/api/permissions/dispatch" ||
      pathname === "/api/plugins/telebee/groups" ||
      pathname === "/api/settings/browser-logins" ||
      pathname === "/api/settings/browser-cookies" ||
      pathname === "/api/plugins/browser/fill-login" ||
      pathname === "/api/plugins/browser/session-permission" ||
      pathname === "/api/session/pair" ||
      /^\/api\/chats\/[a-zA-Z0-9_-]+\/live-desktop\/(start|heartbeat)$/.test(pathname) ||
      /^\/api\/schedules\/[\w-]+\/permission$/.test(pathname) ||
      /^\/api\/chats\/[a-zA-Z0-9_-]+\/decisions$/.test(pathname)
    );
  }
  if (upper === "DELETE") {
    return /^\/api\/connections\/[a-z-]+\/installation$/.test(pathname) ||
      /^\/api\/connections\/health\/(?:garmin|oura)\/(?:policy|permissions\/[\w-]+)$/.test(pathname) ||
      pathname === "/api/connections/chat-reads" ||
      /^\/api\/plugins\/telebee\/groups\/[^/]+$/.test(pathname);
  }
  return false;
}

async function verifyBrowserRequest(c: Context) {
  if (verifiedRequests.has(c)) return true;
  if (!isCanonicalApiPath(c.req.url)) return false;
  const reqOrigin = resolveRequestOrigin(c);
  if (!reqOrigin.allowed) return false;
  const tokens = cookieValues(c);
  if (!tokens.length) return false;
  const [challenge, digest, mac, extra] = requestProofOf(c).split(".");
  if (extra !== undefined || !challenge || !digest || !mac || ![challenge, digest, mac].every(value => HEX_TOKEN.test(value))) return false;
  const url = new URL(c.req.url);
  const target = url.pathname + url.search;
  const pathname = url.pathname;
  const routeCommits = isRouteOwnedSignedCommit(c.req.method, pathname);
  let signedBody: string | undefined;
  let checkedBody = false;
  const isMcpEnroll =
    (c.req.method === "POST" && pathname === "/api/mcp/servers") ||
    (c.req.method === "PATCH" && /^\/api\/mcp\/servers\/[A-Za-z0-9_-]{1,80}$/.test(pathname));
  const isTelebeeGroupWrite =
    (c.req.method === "POST" && pathname === "/api/plugins/telebee/groups") ||
    (c.req.method === "PATCH" && /^\/api\/plugins\/telebee\/groups\/[^/]+$/.test(pathname));
  if (
    isMcpEnroll ||
    (routeCommits && c.req.method !== "GET" && (c.req.method !== "DELETE" || pathname === "/api/connections/chat-reads")) ||
    (c.req.method === "PATCH" && /^\/api\/connections\/built-in\/web_(fetch|search)\/(policies|permissions)$/.test(pathname))
  ) {
    const maxBytes = pathname.endsWith("/messages") || isPageChange(c.req.method, pathname) ? MAX_STANDARD_BODY_BYTES : isPermissionAnswer(c.req.method, pathname) ? MAX_PERMISSION_ANSWER_BYTES : isMcpEnroll || isTelebeeGroupWrite ? 65_536 : 16_384;
    const bytes = c.req.raw.body ? await readBoundedStream(c.req.raw.body, maxBytes, { idleTimeoutMs: 5000, totalTimeoutMs: 10_000 }) : Buffer.alloc(0);
    if (!bytes || sha256Hex(bytes.toString("utf8")) !== digest) {
      authFailureCode.set(c, "body-invalid");
      return false;
    }
    signedBody = bytes.toString("utf8");
    checkedBody = true;
    if (c.req.raw.body) {
      c.req.raw = new Request(c.req.raw.url, { method: c.req.method, headers: c.req.raw.headers, body: signedBody, signal: c.req.raw.signal });
    }
  }
  const requestOrigin = c.req.header("origin") ?? (reqOrigin.isHttps ? reqOrigin.expectedOrigin : "");
  const transport = reqOrigin.isHttps ? "https" : "http";
  let sawExpiredChallenge = false;
  let sawVaultLocked = false;
  for (const token of tokens) {
    const verified = await getBrokerClient().call<{
      valid: boolean;
      extended: boolean;
      sessionId?: string;
      reason?: "challenge-expired" | "invalid" | "vault-locked";
      signedCommitToken?: string;
      invitation?: string;
      invitationOrigin?: string;
      webCommit?: WebPolicyCommit;
      webError?: string;
      driveUninstallToken?: string;
      mcpEnrollToken?: string;
    }>("sessions.verifyRequest", {
      cookieToken: token,
      challenge,
      origin: requestOrigin,
      transport,
      method: c.req.method,
      target, signedBody,
      digest,
      mac,
      ...(routeCommits || c.get("deferBrokerCommit") === true ? { deferCommit: true } : {}),
    });
    if (!verified.valid) {
      if (verified.reason === "vault-locked") {
        sawVaultLocked = true;
        break;
      }
      if (verified.reason === "challenge-expired") sawExpiredChallenge = true;
      continue;
    }
    if (verified.signedCommitToken) {
      pendingSignedCommits.set(c, verified.signedCommitToken);
    } else {
      applySignedActionOutcome(c, verified);
    }
    const rewroteRoot = selectCookie(c, token ?? "", reqOrigin.isHttps);
    if (verified.extended && !rewroteRoot && token) c.header("Set-Cookie", sessionCookie(token, reqOrigin.isHttps), { append: true });
    verifiedRequests.set(c, digest);
    if (verified.sessionId) verifiedSessionIds.set(c, verified.sessionId);
    if (checkedBody) verifiedBodyAlreadyChecked.add(c);
    return true;
  }
  if (sawVaultLocked) authFailureCode.set(c, "vault-locked");
  else if (sawExpiredChallenge) authFailureCode.set(c, "challenge-expired");
  return false;
}

const knownValidCookieHashes = new Set<string>();

function rememberValidCookie(token: string) {
  const hash = sha256Hex(token);
  knownValidCookieHashes.delete(hash);
  if (knownValidCookieHashes.size >= 512) {
    knownValidCookieHashes.delete(knownValidCookieHashes.values().next().value as string);
  }
  knownValidCookieHashes.add(hash);
}

function forgetKnownCookies(currentHash: string, others: boolean) {
  for (const hash of Array.from(knownValidCookieHashes)) {
    if ((hash !== currentHash) === others) knownValidCookieHashes.delete(hash);
  }
}

let verifyingProofs = 0;
let proofMisses: number[] = [];
function hasHostOrProxyHeader(c: Context): boolean {
  return (
    c.req.header("host") !== undefined ||
    c.req.header("x-unswitch-proxy-auth") !== undefined ||
    c.req.header("x-unswitch-https-host") !== undefined
  );
}

export async function proveSession(c: Context) {
  c.header("Cache-Control", "no-store");
  const reqOrigin = resolveRequestOrigin(c);
  if (hasHostOrProxyHeader(c) && !reqOrigin.allowed) return refuse(c, 403, "Not allowed.");
  const raw = await readSmallJson(c, 16 * 1024);
  const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { nonce?: unknown; version?: unknown }) : null;
  const nonce = body?.nonce;
  // The proof names the page origin it answers, and this listener only answers for its own. A
  // program on another port that forwards a page's challenge here gets a proof for this origin,
  // which the page it serves will not accept.
  const origin = c.req.header("origin");
  const originOk = origin !== undefined && (reqOrigin.isHttps ? origin === reqOrigin.expectedOrigin : ORIGINS.has(origin));
  if (typeof nonce !== "string" || !HEX_TOKEN.test(nonce) || body?.version !== 2 || !originOk) {
    return refuse(c, 400, "Invalid challenge.");
  }
  const tokens = cookieValues(c);
  // Cookieless probes never touch broker IPC and never increment the shared miss limiter.
  if (!tokens.length) return refuse(c, 401, "Pair this browser again.", "no-session");

  const now = Date.now();
  if (verifyingProofs >= 30) return refuse(c, 429, "Too many tries.");
  // Check the cookie against the broker before applying the miss penalty so junk-cookie probes
  // cannot lock out a real paired browser on its first proof after restart (`F241`).
  verifyingProofs++;
  try {
    const issued = await getBrokerClient().call<
      { challenge: string; proofs: { index: number; proof: string }[] } | { locked: true } | null
    >("sessions.challenge", { tokens, nonce, origin });
    if (issued && "locked" in issued && issued.locked) {
      const name = brandCopy().name;
      return refuse(
        c,
        503,
        `${name} could not unlock its encrypted vault, so this session cannot be verified right now. Unlock your system keychain and try again.`,
        "vault-locked",
      );
    }
    const validIssued = issued && "proofs" in issued ? issued : null;
    const matched = new Set(validIssued?.proofs.map(p => p.index));
    for (const [index, token] of tokens.entries()) {
      if (matched.has(index)) rememberValidCookie(token);
      else knownValidCookieHashes.delete(sha256Hex(token));
    }
    if (validIssued && validIssued.proofs[0]) {
      const proofToken = tokens[validIssued.proofs[0].index];
      if (proofToken) selectCookie(c, proofToken, reqOrigin.isHttps);
      return c.json({ proofs: validIssued.proofs.map(p => p.proof), challenge: validIssued.challenge });
    }
  } finally { verifyingProofs--; }
  clearShadowCookies(c, reqOrigin.isHttps);
  proofMisses = proofMisses.filter(at => now - at < 60_000);
  if (proofMisses.length < 30) proofMisses.push(now);
  if (proofMisses.length > 10) return refuse(c, 429, "Too many tries.");
  return refuse(c, 401, "Pair this browser again.", "no-session");
}

export async function clearPairingTokens() {
  await getBrokerClient().call("sessions.clearPairing", {});
}

// ---------- Short-lived tickets for requests that cannot carry the header ----------

const TICKET_TTL_MS = 30_000;
const MAX_TICKETS = 64;
const tickets = new Map<string, { expires: number; session: string; isHttps: boolean; browserId?: string }>();

const AUDIO_TICKET_TTL_MS = 10 * 60_000;
const MAX_AUDIO_TICKETS = 128;
const audioTickets = new Map<string, { expires: number; session: string; artifactId: string; isHttps: boolean }>();

/** A single-use ticket, valid for 30 seconds, for opening the event stream (an EventSource cannot set headers). */
export function mintStreamTicket(cookieToken: string, isHttps = false, browserId?: string): string {
  const now = Date.now();
  for (const [hash, { expires }] of tickets) if (expires <= now) tickets.delete(hash);
  while (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value as string);
  const ticket = randomBytes(32).toString("hex");
  tickets.set(sha256Hex(ticket), { expires: now + TICKET_TTL_MS, session: sha256Hex(cookieToken), isHttps, browserId });
  return ticket;
}

function matchTicketCookie(c: Context, sessionHash: string, isHttps: boolean): boolean {
  const match = cookieValues(c).find(token => sameSecret(sessionHash, sha256Hex(token)));
  if (!match) return false;
  selectedCookie.set(c, match);
  if (clearShadowCookies(c, isHttps)) c.header("Set-Cookie", sessionCookie(match, isHttps), { append: true });
  return true;
}

function redeemStreamTicket(ticket: string, c: Context, isHttps: boolean): boolean {
  if (!HEX_TOKEN.test(ticket)) return false;
  const hash = sha256Hex(ticket);
  const expires = tickets.get(hash);
  tickets.delete(hash);
  if (!expires || expires.expires <= Date.now() || expires.isHttps !== isHttps || !matchTicketCookie(c, expires.session, isHttps)) return false;
  if (expires.browserId) verifiedSessionIds.set(c, expires.browserId);
  return true;
}

/**
 * A short-lived, artifact- and session-bound ticket for `<audio>` playback (which issues multiple
 * HTTP Range requests and cannot send custom headers). Reusable within its 10-minute window only
 * for the exact `(session, artifactId)` pair, and evicted on logout or session revocation.
 */
export function mintAudioTicket(cookieToken: string, artifactId: string, isHttps = false): string {
  const now = Date.now();
  for (const [hash, entry] of audioTickets) if (entry.expires <= now) audioTickets.delete(hash);
  while (audioTickets.size >= MAX_AUDIO_TICKETS) audioTickets.delete(audioTickets.keys().next().value as string);
  const ticket = randomBytes(32).toString("hex");
  audioTickets.set(sha256Hex(ticket), {
    expires: now + AUDIO_TICKET_TTL_MS,
    session: sha256Hex(cookieToken),
    artifactId,
    isHttps,
  });
  return ticket;
}

function redeemAudioTicket(ticket: string, artifactId: string, c: Context, isHttps: boolean): boolean {
  if (!HEX_TOKEN.test(ticket)) return false;
  const hash = sha256Hex(ticket);
  const entry = audioTickets.get(hash);
  if (!entry) return false;
  if (entry.expires <= Date.now()) {
    audioTickets.delete(hash);
    return false;
  }
  return entry.isHttps === isHttps && entry.artifactId === artifactId && matchTicketCookie(c, entry.session, isHttps);
}

function clearTicketsForSession(cookieHash: string, others: boolean): void {
  for (const [hash, entry] of tickets) {
    if ((entry.session !== cookieHash) === others) tickets.delete(hash);
  }
  for (const [hash, entry] of audioTickets) {
    if ((entry.session !== cookieHash) === others) audioTickets.delete(hash);
  }
}

/** An open EventSource must never extend its own session by receiving events. */
export async function streamSessionValid(c: Context): Promise<boolean> {
  const cookieToken = cookieOf(c);
  if (!HEX_TOKEN.test(cookieToken)) return false;
  const reqOrigin = resolveRequestOrigin(c);
  if (!reqOrigin.allowed) return false;
  const res = await getBrokerClient()
    .call<{ valid: boolean }>("sessions.verifyCookie", { cookieToken, transport: reqOrigin.isHttps ? "https" : "http" })
    .catch(() => ({ valid: false }));
  return res.valid;
}

const activeStreams = new Map<() => void, string>();
export function registerStream(c: Context, close: () => void): () => void {
  activeStreams.set(close, sha256Hex(cookieOf(c)));
  return () => { activeStreams.delete(close); };
}
export function activeStreamCount(c?: Context): { total: number; forSession: number } {
  const total = activeStreams.size;
  if (!c) return { total, forSession: 0 };
  const current = sha256Hex(cookieOf(c));
  let forSession = 0;
  for (const hash of activeStreams.values()) if (hash === current) forSession++;
  return { total, forSession };
}
function closeStreams(c: Context, others: boolean): void {
  const current = sha256Hex(cookieOf(c));
  forgetKnownCookies(current, others);
  clearTicketsForSession(current, others);
  for (const [close, hash] of activeStreams) if ((hash !== current) === others) close();
}

export async function revokeOtherSessionsAsync(c: Context): Promise<number> {
  try {
    return (await getBrokerClient().call<{ revoked: number }>("sessions.revokeOthers", { cookieToken: cookieOf(c) })).revoked;
  } finally { closeStreams(c, true); }
}

const refuse = (c: Context, status: 400 | 401 | 403 | 404 | 413 | 415 | 429 | 503, error: string, code?: string) =>
  c.json({ error, ...(code ? { code } : {}) }, status);

export const loopbackHostOnly: MiddlewareHandler = async (c, next) => {
  if (!resolveRequestOrigin(c).allowed) return refuse(c, 403, "Not allowed.");
  await next();
};

/** Strictly direct loopback HTTP only (never broker-proxied Tailscale HTTPS, e.g. for `/oauth/*`). */
export const directLoopbackOnly: MiddlewareHandler = async (c, next) => {
  const reqOrigin = resolveRequestOrigin(c);
  if (!reqOrigin.allowed || reqOrigin.isHttps) return refuse(c, 403, "Not allowed.");
  await next();
};

/** For steps that only work in front of the computer: refuse paired phones and computers, and say why. */
export const onHostOnly = (reason: string): MiddlewareHandler => async (c, next) => {
  if (resolveRequestOrigin(c).isHttps) return refuse(c, 403, reason);
  await next();
};

/** A provider that returns to a loopback address can finish only in a browser on this computer. */
export const signInOnHostOnly = (name: string) => onHostOnly(`Sign in to ${name} on the computer running ${brandCopy().name}.`);

export const sameOriginOnly: MiddlewareHandler = async (c, next) => {
  const reqOrigin = resolveRequestOrigin(c);
  if (!reqOrigin.allowed) return refuse(c, 403, "Not allowed.");
  if (!isCanonicalApiPath(c.req.url)) return refuse(c, 400, "Invalid request path.");
  const origin = c.req.header("origin");
  if (origin !== undefined && (reqOrigin.isHttps ? origin !== reqOrigin.expectedOrigin : !ORIGINS.has(origin))) {
    return refuse(c, 403, "Not allowed.");
  }
  const method = c.req.method.toUpperCase();
  const reading = method === "GET" || method === "HEAD";
  const site = c.req.header("sec-fetch-site");
  if (site !== undefined && site !== "same-origin" && !(reading && site === "none")) return refuse(c, 403, "Not allowed.");
  if (!reading && method !== "OPTIONS") {
    if (site !== undefined && origin === undefined) return refuse(c, 403, "Not allowed.");
    // A form planted in this origin could post without a body and so skip the JSON check below.
    // Browsers mark such a submission as a navigation; the app itself only ever uses fetch.
    if (c.req.header("sec-fetch-mode")?.toLowerCase() === "navigate" || c.req.header("sec-fetch-dest")?.toLowerCase() === "document") {
      return refuse(c, 403, "Not allowed.");
    }
    const length = Number(c.req.header("content-length") ?? "0");
    const hasBody = length > 0 || c.req.header("transfer-encoding") !== undefined;
    if (hasBody) {
      const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (type !== "application/json" && type !== uploadType(method, new URL(c.req.url).pathname)) return refuse(c, 415, "Send JSON.");
    }
  }
  if (method === "OPTIONS") return refuse(c, 403, "Not allowed.");
  await next();
};

export const sessionOnly: MiddlewareHandler = async (c, next) => {
  if (!isCanonicalApiPath(c.req.url)) return refuse(c, 400, "Invalid request path.");
  const url = new URL(c.req.url);
  const path = url.pathname;
  if (
    path === "/api/session" ||
    path === "/api/session/prove" ||
    (c.req.method === "POST" && (path === "/api/session/recover/start" || path === "/api/session/recover/complete"))
  ) {
    return next();
  }
  const reqOrigin = resolveRequestOrigin(c);
  if (!reqOrigin.allowed) return refuse(c, 403, "Not allowed.");
  const reading = c.req.method === "GET" || c.req.method === "HEAD";
  let ok: boolean;
  const audioMatch = reading ? /^\/api\/artifacts\/([^/]+)\/audio$/.exec(path) : null;
  if (path === "/api/events" && c.req.method !== "GET") return c.body(null, 405, { Allow: "GET" });
  if (reading && path === "/api/events") {
    // An EventSource cannot set a header. The page first asks for a ticket (with its key), then
    // opens the stream with it. The ticket works once and for 30 seconds.
    ok = redeemStreamTicket(url.searchParams.get("ticket") ?? "", c, reqOrigin.isHttps) && (await hasSessionAsync(c, true));
  } else if (audioMatch) {
    // An <audio> element cannot set a header either. Accept either the full request-key session OR
    // a short-lived ticket minted for this exact (session, artifactId) pair.
    let artifactId: string;
    try { artifactId = decodeURIComponent(audioMatch[1] ?? ""); } catch { return refuse(c, 400, "Invalid recording address."); }
    const ticket = url.searchParams.get("ticket") ?? "";
    const hasKey = requestProofOf(c).length > 0;
    ok = (hasKey && (await hasSessionAsync(c))) || (redeemAudioTicket(ticket, artifactId, c, reqOrigin.isHttps) && (await hasSessionAsync(c, true)));
  } else {
    ok = await hasSessionAsync(c);
  }
  if (!ok) {
    const reason = authFailureCode.get(c);
    if (reason === "vault-locked") {
      const name = brandCopy().name;
      return refuse(
        c,
        503,
        `${name} could not unlock its encrypted vault, so this session cannot be verified right now. Unlock your system keychain and try again.`,
        "vault-locked",
      );
    }
    clearShadowCookies(c, reqOrigin.isHttps);
    if (reason === "challenge-expired") {
      return refuse(c, 401, "The request challenge expired. Retry the request.", "challenge-expired");
    }
    if (reason === "body-invalid") {
      return refuse(c, 401, "The authenticated request body could not be verified.", "body-invalid");
    }
    return refuse(c, 401, `Open ${brandCopy().name} with its own link to continue.`, "no-session");
  }
  if (verifiedRequests.has(c) && !verifiedBodyAlreadyChecked.has(c) && !isStreamingBinaryUploadRoute(c.req.method, path)) {
    let bytes: Buffer | null;
    try {
      const limit = path === "/api/plugins/browser/upload" && c.req.method === "POST" ? 17 * 1024 * 1024 : MAX_STANDARD_BODY_BYTES;
      bytes = await readBoundedStream(c.req.raw.body, limit, { idleTimeoutMs: 10_000 });
    } catch (err) {
      await discardSignedBrokerAction(c);
      throw err;
    }
    if (bytes === null) {
      await discardSignedBrokerAction(c);
      return refuse(c, 413, "That is too large to send.");
    }
    if (!verifiedBody(c, bytes)) {
      await discardSignedBrokerAction(c);
      return refuse(c, 401, "The authenticated request body changed.");
    }
    if (c.req.raw.body) c.req.raw = new Request(c.req.raw.url, { method: c.req.method, headers: c.req.raw.headers, body: Uint8Array.from(bytes), signal: c.req.raw.signal });
  }
  await next();
};

let pairingAttempts = 0;
let misses: number[] = [];

export async function openSession(c: Context): Promise<Response> {
  const reqOrigin = resolveRequestOrigin(c);
  if (hasHostOrProxyHeader(c) && !reqOrigin.allowed) return refuse(c, 403, "Not allowed.");
  const now = Date.now();
  const raw = await readSmallJson(c, 16 * 1024);
  const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { k?: unknown }) : {};
  const key = typeof body.k === "string" ? body.k.trim() : "";

  misses = misses.filter((at) => now - at < 60_000);
  if (pairingAttempts >= 30) {
    return refuse(c, 429, "Too many tries. Wait a minute, then use a fresh link.");
  }
  if (!HEX_TOKEN.test(key)) {
    if (misses.length < 30) misses.push(now);
    if (misses.length > 10) return refuse(c, 429, "Too many tries. Wait a minute, then use a fresh link.");
    return refuse(c, 401, `That link has expired or was already used. Open a fresh link from ${brandCopy().name}.`, "bad-key");
  }
  const label = summarizeUserAgent(c.req.header("user-agent"));
  const rawOrigin = c.req.header("origin")?.trim();
  const origin = reqOrigin.isHttps
    ? (rawOrigin === undefined || rawOrigin === reqOrigin.expectedOrigin ? reqOrigin.expectedOrigin : undefined)
    : rawOrigin !== undefined
      ? (ORIGINS.has(rawOrigin) ? rawOrigin : undefined)
      : (reqOrigin.expectedOrigin || (!hasHostOrProxyHeader(c) ? appOrigin() : undefined));
  if (!origin) return refuse(c, 403, "Not allowed.");
  let exchanged: { ok: true; rawToken: string; requestKey: string } | { ok: false; locked?: true };
  // Check syntactically valid pairing tokens in the broker before applying the 10-miss 429 penalty
  // so invalid local probes cannot lock out a legitimate pairing link (`F241`).
  pairingAttempts++;
  try {
    exchanged = await getBrokerClient().call<{ ok: true; rawToken: string; requestKey: string } | { ok: false; locked?: true }>(
      "sessions.exchangePairingToken",
      { key, label, origin },
    );
  } finally { pairingAttempts--; }
  if (!exchanged.ok) {
    if (exchanged.locked) {
      const name = brandCopy().name;
      return refuse(
        c,
        503,
        `${name} could not unlock its encrypted vault, so this browser cannot be signed in. Unlock your system keychain, then restart ${name}. The vault file has not been changed.`,
        "vault-locked",
      );
    }
    misses = misses.filter((at) => now - at < 60_000);
    if (misses.length < 30) misses.push(now);
    if (misses.length > 10) return refuse(c, 429, "Too many tries. Wait a minute, then use a fresh link.");
    return refuse(c, 401, `That link has expired or was already used. Open a fresh link from ${brandCopy().name}.`, "bad-key");
  }
  rememberValidCookie(exchanged.rawToken);
  c.header("Set-Cookie", sessionCookie(exchanged.rawToken, reqOrigin.isHttps));
  // Returned once, in the body, to the page that just paired. It is never set as a cookie.
  return c.json({ ok: true, requestKey: exchanged.requestKey });
}

export async function closeSessionAsync(c: Context): Promise<void> {
  const secure = resolveRequestOrigin(c).isHttps;
  try { await getBrokerClient().call("sessions.revokeCurrent", { cookieToken: cookieOf(c) }); }
  finally { closeStreams(c, false); }
  // Replace any earlier Set-Cookie (such as a session extension header from auth middleware) before clearing shadow paths.
  c.header("Set-Cookie", `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`);
  clearShadowCookies(c, secure);
}

export const noBrowsers: MiddlewareHandler = async (c, next) => {
  const reqOrigin = resolveRequestOrigin(c);
  if (reqOrigin.isHttps || !reqOrigin.allowed) return refuse(c, 403, "Not allowed.");
  const host = (c.req.header("host") ?? "").toLowerCase();
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}` && host !== `[::1]:${PORT}`) return refuse(c, 403, "Not allowed.");
  if (
    c.req.header("origin") !== undefined ||
    c.req.header("sec-fetch-site") !== undefined ||
    c.req.header("cookie") !== undefined ||
    c.req.header("x-unswitch-proxy-auth") !== undefined ||
    c.req.header("x-unswitch-https-host") !== undefined
  ) {
    return refuse(c, 403, "Not allowed.");
  }
  await next();
};

/**
 * Authenticated loopback endpoint used exclusively by the packaged Mac launcher (`Launcher.swift`).
 * Verifies mutual identity with HMAC-SHA256 using the per-launch in-memory secret:
 *  - `{ nonce, proof, mint: false }` → authenticates runtime readiness (prevents localhost port hijack)
 *  - `{ nonce, proof, mint?: true }` → mints a single-use 60-second pairing token for the browser
 */
/** Reads a JSON body of at most `maxBytes`, or null when it is larger, missing or not JSON. Stops reading at the limit. */
export async function readSmallJson(c: Context, maxBytes: number): Promise<unknown> {
  const declared = Number(c.req.header("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!c.req.raw.body) return null;
  try {
    const buf = await readBoundedStream(c.req.raw.body, maxBytes);
    return buf === null ? null : JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
}

export async function handleLauncherPair(c: Context): Promise<Response> {
  c.header("Cache-Control", "no-store");
  const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (type !== "application/json") return refuse(c, 415, "Send JSON.");

  // Nothing has been authenticated yet, so the body is read only up to a small fixed size: a
  // nonce and a proof fit in a few hundred bytes.
  const body = (await readSmallJson(c, 2048)) as { nonce?: unknown; proof?: unknown; mint?: unknown; target?: unknown } | null;
  const nonce = typeof body?.nonce === "string" ? body.nonce.trim().toLowerCase() : "";
  const proof = typeof body?.proof === "string" ? body.proof.trim().toLowerCase() : "";
  const shouldMint = body?.mint !== false;
  const target = body?.target === "network" ? "network" : undefined;

  const res = await getBrokerClient().call<
    | {
        ok: true;
        hasSessions?: boolean;
        token?: string;
        origin?: string;
        expiresInSeconds?: number;
        proof: string;
        proxyConfig?: LanHttpsProxyConfig;
      }
    | {
        ok: false;
        status: 401 | 404 | 409;
        error: string;
        code?: string;
        actionUrl?: string;
        command?: string;
        dnsName?: string;
      }
  >("sessions.verifyLauncher", { nonce, proof, mint: shouldMint, origin: appOrigin(), ...(target ? { target } : {}) });
  if (!res.ok) {
    if (res.status === 409) {
      return c.json(
        {
          ok: false,
          error: res.error,
          ...(res.code ? { code: res.code } : {}),
          ...(res.actionUrl ? { actionUrl: res.actionUrl } : {}),
          ...(res.command ? { command: res.command } : {}),
          ...(res.dnsName ? { dnsName: res.dnsName } : {}),
        },
        409,
      );
    }
    return refuse(c, res.status, res.error);
  }
  if (res.proxyConfig) {
    configureLanHttpsProxy(res.proxyConfig);
  }
  return c.json({
    ok: true,
    ...(res.hasSessions !== undefined ? { hasSessions: res.hasSessions } : {}),
    ...(res.token !== undefined ? { token: res.token } : {}),
    ...(res.origin !== undefined ? { origin: res.origin } : {}),
    ...(res.expiresInSeconds !== undefined ? { expiresInSeconds: res.expiresInSeconds } : {}),
    proof: res.proof,
  });
}

export async function startSessionRecovery(c: Context): Promise<Response> {
  c.header("Cache-Control", "no-store");
  const reqOrigin = resolveRequestOrigin(c);
  const rawOrigin = c.req.header("origin")?.trim() ?? "";
  if ((hasHostOrProxyHeader(c) && !reqOrigin.allowed) || reqOrigin.isHttps || !rawOrigin || !ORIGINS.has(rawOrigin)) return refuse(c, 403, "Not allowed.");
  const label = summarizeUserAgent(c.req.header("user-agent"));
  const res = await getBrokerClient().call<
    | { ok: true; recoveryId: string; code: string; expiresInSeconds: number }
    | { ok: false; locked?: true; reason?: "invalid-origin" | "busy" | "rate-limited" }
  >("sessions.beginHostRecovery", { origin: rawOrigin, label });
  if (!res.ok) {
    if (res.locked) {
      const name = brandCopy().name;
      return refuse(
        c,
        503,
        `${name} could not unlock its encrypted vault, so this browser cannot be signed in. Unlock your system keychain, then restart ${name}. The vault file has not been changed.`,
        "vault-locked",
      );
    }
    if (res.reason === "busy") {
      return refuse(c, 429, "A sign-in confirmation dialog is already open on this computer.", "recovery-busy");
    }
    if (res.reason === "rate-limited") {
      return refuse(c, 429, "Too many sign-in attempts. Wait a moment and try again.", "recovery-rate-limited");
    }
    return refuse(c, 403, "Not allowed.");
  }
  return c.json({ ok: true, recoveryId: res.recoveryId, code: res.code, expiresInSeconds: res.expiresInSeconds });
}

export async function completeSessionRecovery(c: Context): Promise<Response> {
  c.header("Cache-Control", "no-store");
  const reqOrigin = resolveRequestOrigin(c);
  const rawOrigin = c.req.header("origin")?.trim() ?? "";
  if ((hasHostOrProxyHeader(c) && !reqOrigin.allowed) || reqOrigin.isHttps || !rawOrigin || !ORIGINS.has(rawOrigin)) return refuse(c, 403, "Not allowed.");
  const raw = await readSmallJson(c, 4096);
  const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { recoveryId?: unknown }) : {};
  const recoveryId = typeof body.recoveryId === "string" ? body.recoveryId.trim() : "";
  if (!HEX_TOKEN.test(recoveryId)) {
    return refuse(c, 401, "That sign-in request expired or was already used. Try again.", "recovery-invalid");
  }
  const label = summarizeUserAgent(c.req.header("user-agent"));
  const res = await getBrokerClient().call<
    | { ok: true; rawToken: string; requestKey: string; maxAgeSeconds: number }
    | { ok: false; locked?: true; reason?: "invalid" | "busy" | "unavailable" | "cancelled"; detail?: string }
  >("sessions.completeHostRecovery", { recoveryId, origin: rawOrigin, label });
  if (!res.ok) {
    if (res.locked) {
      const name = brandCopy().name;
      return refuse(
        c,
        503,
        `${name} could not unlock its encrypted vault, so this browser cannot be signed in. Unlock your system keychain, then restart ${name}. The vault file has not been changed.`,
        "vault-locked",
      );
    }
    if (res.reason === "unavailable") {
      return refuse(
        c,
        503,
        res.detail || "Confirmation dialog is not available on this computer. Use Pair Browser… from the menu bar or the startup link.",
        "recovery-unavailable",
      );
    }
    if (res.reason === "busy") {
      return refuse(c, 429, "A sign-in confirmation dialog is already open on this computer.", "recovery-busy");
    }
    if (res.reason === "cancelled") {
      return refuse(c, 403, "Sign-in was not confirmed on this computer.", "recovery-cancelled");
    }
    return refuse(c, 401, "That sign-in request expired or was already used. Try again.", "recovery-invalid");
  }
  rememberValidCookie(res.rawToken);
  c.header("Set-Cookie", sessionCookie(res.rawToken));
  return c.json({ ok: true, requestKey: res.requestKey });
}
