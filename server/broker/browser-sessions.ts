import { LauncherNonces } from "../security/launcher-nonce.ts";
import { parseTailscaleHttpsOrigin } from "../security/lan-address.ts";
import { sameSecret } from "./protocol.ts";
import type { PhonePush } from "../../shared/alerts.ts";
import { brandCopy, browserRequestText, browserWrapText, listenerProofText, ownPorts } from "../../shared/brand.ts";
import { createCipheriv, createHash, createHmac, randomBytes, randomInt } from "node:crypto";
import { BROWSER_SESSIONS_KEY, EncryptedVaultStore } from "../store/credentials.ts";
import { confirmOnHostPrompt, HostPromptError } from "./host-permissions.ts";

// Browser cookies are capped at 400 days by RFC 6265bis / modern browsers (and refreshed on active use).
// Paired sessions remain valid on the server until explicitly signed out, revoked, or reset.
const SESSION_COOKIE_TTL_MS = 400 * 24 * 60 * 60 * 1000;
export const SESSION_MAX_AGE_SECONDS = Math.floor(SESSION_COOKIE_TTL_MS / 1000);
const MAX_ACTIVE_SESSIONS = 24;
const LAST_SEEN_TOUCH_MS = 15 * 60 * 1000;
const CHALLENGE_TTL_MS = 30_000;
const DEFAULT_PAIR_TTL_MS = 60_000;
const MAX_PENDING_PAIR_TOKENS = 32;

export interface StoredBrowserSession {
  id: string;
  tokenHash: string;
  /** Hash of the request key this browser was handed when it paired. A session without one is from before request keys and no longer opens anything. */
  keyHash?: string;
  /** Loopback origin the browser paired on (`http://127.0.0.1:<port>` / `http://localhost:<port>`), pinned to prevent cross-port replay (`F28`). */
  origin?: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  label: string;
  /** Set while this phone shows notifications. `gone` once its push service said that the address is no longer valid. */
  push?: PhonePush & { gone?: true };
}

const HEX_TOKEN = /^[a-f0-9]{64}$/;
const HEX_NONCE = /^[a-f0-9]{60}$/;
const LOOPBACK_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9][0-9]{0,4})$/;

const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");
const hmacHex = (secret: string, message: string) => createHmac("sha256", secret).update(message).digest("hex");

function defaultAllowedPorts(): ReadonlySet<number> {
  return new Set(ownPorts(process.env, { includeDevInProd: false }));
}

export interface BrowserSessionsOptions {
  getHttpsOrigin?: () => string | null;
}

export class BrowserSessions {
  private readonly launcherSecret: string | null;
  private readonly allowedPorts: ReadonlySet<number>;
  private readonly getHttpsOrigin?: () => string | null;
  // Session state (kept exclusively in broker memory + encrypted vault)
  private cachedSessions: StoredBrowserSession[] | null = null;
  private pendingPairTokens = new Map<string, { expires: number; mintedBySessionId?: string }>();
  private challenges = new Map<string, { origin: string; cookies: Set<string>; expires: number }>();
  private seenLauncherNonces = new LauncherNonces();
  private pendingRecoveries = new Map<string, { code: string; origin: string; label: string; expires: number }>();
  private recoveryDialogOpen = false;
  private recentRecoveryStarts: number[] = [];
  private lastRecoveryCancelAt = 0;

  constructor(
    private readonly vault: EncryptedVaultStore,
    launcherSecret?: string | null,
    allowedPorts?: Iterable<number>,
    private readonly confirmHost: (message: string, title?: string) => Promise<void> = confirmOnHostPrompt,
    private readonly recoveryCancelCooldownMs = process.env.NODE_ENV === "test" ? 0 : 10_000,
    options?: BrowserSessionsOptions,
  ) {
    this.launcherSecret = launcherSecret && HEX_TOKEN.test(launcherSecret) ? launcherSecret : null;
    this.allowedPorts = allowedPorts ? new Set(allowedPorts) : defaultAllowedPorts();
    this.getHttpsOrigin = options?.getHttpsOrigin;
  }

  /** The installed launcher or command line started this app, not `npm start`, a service or a container. */
  get launched() {
    return this.launcherSecret !== null;
  }

  /** True when `origin` matches this machine's active Tailscale HTTPS origin. */
  isAllowedHttpsOrigin(origin: string): boolean {
    const active = this.getHttpsOrigin?.()?.trim();
    if (!active || !parseTailscaleHttpsOrigin(active)) return false;
    return origin.trim() === active;
  }

  /** True when `origin` is either an allowed host loopback origin or the active Tailscale HTTPS origin. */
  isAllowedOrigin(origin: string): boolean {
    const trimmed = origin.trim();
    const match = LOOPBACK_ORIGIN.exec(trimmed);
    if (match && this.allowedPorts.has(Number(match[2]))) return true;
    return this.isAllowedHttpsOrigin(trimmed);
  }

  private loadSessions(): StoredBrowserSession[] {
    if (this.vault.locked) return [];
    if (!this.cachedSessions) {
      const saved = this.vault.readBlob<StoredBrowserSession[]>(BROWSER_SESSIONS_KEY);
      this.cachedSessions = Array.isArray(saved)
        ? saved.filter(
            (s) =>
              s &&
              typeof s.id === "string" &&
              HEX_TOKEN.test(s.tokenHash) &&
              typeof s.label === "string" &&
              Number.isFinite(s.lastSeenAt) &&
              Number.isFinite(s.createdAt),
          )
        : [];
    }
    return this.cachedSessions;
  }

  private saveSessions(sessions: StoredBrowserSession[]): void {
    // Partition local (loopback) and remote (Tailscale HTTPS) session caps independently so
    // routine desktop browser launches or re-pairings can never evict paired phones/tablets.
    const remote = sessions
      .filter((s) => Boolean(s.origin?.startsWith("https://")))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
      .slice(0, MAX_ACTIVE_SESSIONS);
    const local = sessions
      .filter((s) => !s.origin?.startsWith("https://"))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
      .slice(0, MAX_ACTIVE_SESSIONS);
    const trimmed = [...remote, ...local].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    this.vault.writeBlob(BROWSER_SESSIONS_KEY, trimmed);
    this.cachedSessions = trimmed;
  }

  /** True when at least one paired Tailscale HTTPS session is stored in the vault. */
  hasRemoteSessions(): boolean {
    if (this.vault.locked) return false;
    return this.loadSessions().some((s) => Boolean(s.keyHash && s.origin?.startsWith("https://")));
  }

  /** True when the encrypted vault is currently locked and stored sessions cannot be read. */
  isVaultLocked(): boolean {
    return this.vault.locked;
  }

  clearPairingTokens() { this.pendingPairTokens.clear(); }

  /** `origin` is the page origin the listener received the challenge on; the listener checks it is its own. */
  listenerProof(cookieToken: string, nonce: string, origin: string) {
    if (!HEX_TOKEN.test(nonce) || !this.isAllowedOrigin(origin)) return null;
    const session = this.findSession(cookieToken);
    if (!session?.keyHash || !session.origin) return null;
    if (session.origin !== origin.trim()) return null;
    return hmacHex(session.keyHash, listenerProofText(nonce, origin.trim()));
  }

  issueChallenge(tokens: unknown, nonce: string, origin: string) {
    if (!Array.isArray(tokens) || tokens.length > 32 || !HEX_TOKEN.test(nonce)) return null;
    const challenge = randomBytes(32).toString("hex");
    const proofs: { index: number; proof: string }[] = [];
    const cookies = new Set<string>();
    for (const [index, token] of tokens.entries()) {
      if (typeof token !== "string" || !HEX_TOKEN.test(token)) continue;
      const proof = this.listenerProof(token, sha256Hex(nonce + challenge), origin);
      if (proof) { proofs.push({ index, proof }); cookies.add(sha256Hex(token)); }
    }
    if (!proofs.length) return null;
    const now = Date.now();
    for (const [id, ticket] of this.challenges) if (ticket.expires <= now) this.challenges.delete(id);
    for (const cookie of cookies) {
      const owned = [...this.challenges].filter(([, ticket]) => ticket.cookies.has(cookie));
      for (const [id] of owned.slice(0, Math.max(0, owned.length - 63))) this.challenges.delete(id);
    }
    if (this.challenges.size >= 4096) this.challenges.delete(this.challenges.keys().next().value!);
    this.challenges.set(challenge, { cookies, origin, expires: now + CHALLENGE_TTL_MS });
    return { challenge, proofs };
  }

  verifyRequest(
    cookieToken: string,
    challenge: string,
    origin: string,
    method: string,
    target: string,
    digest: string,
    mac: string,
    transport?: "http" | "https",
  ): { valid: boolean; extended: boolean; sessionId?: string; reason?: "challenge-expired" | "invalid" | "vault-locked" } {
    if (this.vault.locked) {
      return { valid: false, extended: false, reason: "vault-locked" };
    }
    const session = this.findSession(cookieToken);
    if (!session?.keyHash || !session.origin || !HEX_TOKEN.test(challenge) || !HEX_TOKEN.test(digest) || !HEX_TOKEN.test(mac)) {
      return { valid: false, extended: false, reason: "invalid" };
    }
    const effectiveTransport = transport ?? (origin.startsWith("https://") ? "https" : "http");
    if (session.origin.startsWith("https://") !== (effectiveTransport === "https")) {
      return { valid: false, extended: false, reason: "invalid" };
    }
    if (origin && session.origin !== origin) {
      return { valid: false, extended: false, reason: "invalid" };
    }
    const ticket = this.challenges.get(challenge);
    if (!ticket || ticket.expires <= Date.now()) {
      return { valid: false, extended: false, reason: "challenge-expired" };
    }
    if (
      ticket.origin.startsWith("https://") !== (effectiveTransport === "https") ||
      (origin && ticket.origin !== origin) ||
      ticket.origin !== session.origin ||
      !ticket.cookies.has(session.tokenHash)
    ) {
      return { valid: false, extended: false, reason: "invalid" };
    }
    if (!sameSecret(mac, hmacHex(session.keyHash, browserRequestText(challenge, ticket.origin, method, target, digest)))) {
      return { valid: false, extended: false, reason: "invalid" };
    }
    this.challenges.delete(challenge);
    return { valid: true, extended: this.touch(session), sessionId: session.id };
  }

  /** True while the given session id is still live (not expired or revoked). */
  hasLiveSession(sessionId: string): boolean {
    return this.loadSessions().some((s) => s.id === sessionId);
  }

  /** The paired phones that show notifications. */
  phones(): { id: string; push: PhonePush & { gone?: true } }[] {
    return this.loadSessions().flatMap(({ id, push }) => push ? [{ id, push }] : []);
  }

  /** Turns them on for one phone, or off. A phone that paired anew keeps its address, so an older pairing with it lets go. */
  setPhone(sessionId: string, push: PhonePush | null): void {
    if (this.vault.locked || !this.hasLiveSession(sessionId)) throw new Error("This device is not paired.");
    this.saveSessions(this.loadSessions().map(({ push: old, ...session }) =>
      session.id === sessionId ? { ...session, ...(push ? { push } : {}) } : { ...session, ...(old && old.endpoint !== push?.endpoint ? { push: old } : {}) }));
  }

  phoneGone(sessionId: string, endpoint: string): void {
    if (this.vault.locked || !this.phones().some(({ id, push }) => id === sessionId && push.endpoint === endpoint)) return;
    this.saveSessions(this.loadSessions().map(session => session.id === sessionId && session.push ? { ...session, push: { ...session.push, gone: true } } : session));
  }

  /** Browser data survives re-pairing. The transport key belongs to just this proof and challenge. */
  wrapBrowserStorageKey({ sessionId, install, device, nonce }: Record<string, unknown>) {
    const session = this.loadSessions().find(s => s.id === sessionId);
    if (!session?.keyHash || !session.origin || typeof install !== "string" || !/^[\w-]{1,128}$/.test(install) ||
        typeof device !== "string" || !HEX_TOKEN.test(device) || typeof nonce !== "string" || !HEX_TOKEN.test(nonce)) return null;
    const material = this.vault.hmacForPurpose("browser-local-v1", JSON.stringify([session.origin, install, device]));
    if (!material) return null;
    const binding = browserWrapText(session.origin, install, device, nonce);
    const wrapping = createHmac("sha256", session.keyHash).update(binding).digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", wrapping, iv);
    cipher.setAAD(Buffer.from(binding));
    return Buffer.concat([iv, cipher.update(Buffer.from(material, "hex")), cipher.final(), cipher.getAuthTag()]).toString("base64");
  }

  mintPairingToken(ttlMs = DEFAULT_PAIR_TTL_MS, mintedBySessionId?: string): string {
    const now = Date.now();
    for (const [h, entry] of this.pendingPairTokens) {
      if (entry.expires <= now) this.pendingPairTokens.delete(h);
    }
    if (this.pendingPairTokens.size >= MAX_PENDING_PAIR_TOKENS) {
      const oldest = this.pendingPairTokens.keys().next().value;
      if (oldest) this.pendingPairTokens.delete(oldest);
    }
    const token = randomBytes(32).toString("hex");
    this.pendingPairTokens.set(sha256Hex(token), {
      expires: now + Math.max(10_000, Math.min(ttlMs, 10 * 60_000)),
      ...(mintedBySessionId ? { mintedBySessionId } : {}),
    });
    return token;
  }

  exchangePairingToken(key: string, label: string, rawOrigin: string): { ok: true; rawToken: string; requestKey: string; maxAgeSeconds: number } | { ok: false; locked?: true } {
    const trimmed = key.trim();
    if (!HEX_TOKEN.test(trimmed)) return { ok: false };
    if (this.vault.locked) return { ok: false, locked: true };
    const trimmedOrigin = typeof rawOrigin === "string" ? rawOrigin.trim() : "";
    if (!trimmedOrigin || !this.isAllowedOrigin(trimmedOrigin)) {
      return { ok: false };
    }
    const hash = sha256Hex(trimmed);
    const entry = this.pendingPairTokens.get(hash);
    if (!entry || entry.expires <= Date.now() || (entry.mintedBySessionId && !this.hasLiveSession(entry.mintedBySessionId))) {
      this.pendingPairTokens.delete(hash);
      return { ok: false };
    }
    this.pendingPairTokens.delete(hash);
    const now = Date.now();
    const rawToken = randomBytes(32).toString("hex");
    // The cookie is one half. A cookie is sent to every port on this host name, so another local
    // server can be handed it. The request key is the other half: the page keeps it in storage the
    // browser ties to this exact origin and sends a one-use v2 HMAC proof (`challenge.digest.mac`)
    // derived from sha256(requestKey) — never the raw request key itself.
    const requestKey = randomBytes(32).toString("hex");
    const session: StoredBrowserSession = {
      id: randomBytes(8).toString("hex"),
      tokenHash: sha256Hex(rawToken),
      keyHash: sha256Hex(requestKey),
      origin: trimmedOrigin,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + SESSION_COOKIE_TTL_MS,
      label: label.slice(0, 80) || "Browser",
    };
    this.saveSessions([session, ...this.loadSessions()]);
    return { ok: true, rawToken, requestKey, maxAgeSeconds: SESSION_MAX_AGE_SECONDS };
  }

  /**
   * Finds the session for a cookie token WITHOUT extending its last-seen timestamp.
   * Sliding cookie refresh happens only in `verifyRequest` after full v2 challenge-response verification succeeds.
   */
  private findSession(cookieToken: string): StoredBrowserSession | undefined {
    if (!HEX_TOKEN.test(cookieToken)) return undefined;
    const hash = sha256Hex(cookieToken);
    return this.loadSessions().find((s) => sameSecret(s.tokenHash, hash));
  }

  /**
   * Verifies that a session cookie belongs to a live session (used only for cookie-only endpoints
   * guarded by single-use or artifact-bound tickets such as SSE and `<audio>` range requests).
   * Never accepts a raw `requestKey` and never extends session expiry.
   */
  verifyCookie(cookieToken: string, transport?: "http" | "https"): { valid: boolean; locked?: true } {
    if (this.vault.locked) return { valid: false, locked: true };
    const s = this.findSession(cookieToken);
    if (!s || !s.keyHash || !s.origin) return { valid: false };
    if (transport && s.origin.startsWith("https://") !== (transport === "https")) {
      return { valid: false };
    }
    return { valid: true };
  }

  private touch(session: StoredBrowserSession) {
    const now = Date.now();
    if (now - session.lastSeenAt <= LAST_SEEN_TOUCH_MS) return false;
    this.saveSessions(this.loadSessions().map(s => s.id === session.id ? { ...s, lastSeenAt: now, expiresAt: now + SESSION_COOKIE_TTL_MS } : s));
    return true;
  }

  listSessions(cookieToken: string) {
    const current = this.findSession(cookieToken);
    return this.loadSessions().map((s) => ({
      id: s.id,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      expiresAt: s.expiresAt,
      label: s.label,
      current: Boolean(current && s.id === current.id),
    }));
  }

  private revoke(ids: string[]) {
    if (ids.length) {
      const revokedSet = new Set(ids);
      for (const [hash, entry] of this.pendingPairTokens) {
        if (entry.mintedBySessionId && revokedSet.has(entry.mintedBySessionId)) {
          this.pendingPairTokens.delete(hash);
        }
      }
    }
    try { this.vault.eraseRows(BROWSER_SESSIONS_KEY, ids); }
    finally { this.cachedSessions = null; }
  }

  revokeCurrentSession(cookieToken: string): { ok: true } {
    const current = this.findSession(cookieToken);
    this.revoke(current ? [current.id] : []);
    return { ok: true };
  }

  revokeOtherSessions(cookieToken: string): number {
    const current = this.findSession(cookieToken);
    if (!current) return 0;
    const all = this.loadSessions();
    const kept = all.filter((s) => s.id === current.id);
    this.revoke(all.filter(s => s.id !== current.id).map(s => s.id));
    return all.length - kept.length;
  }

  verifyLauncherChallenge(nonceRaw: string, proofRaw: string, shouldMint: boolean) {
    return this.verifyLauncherProof(nonceRaw, proofRaw, nonce => `${shouldMint ? "pair" : "check"}:${nonce}`);
  }

  /** Anything else the launcher asks or hands over. Its proof covers the whole text. */
  verifyLauncherMessage(kind: "files" | "skills" | "alerts", nonceRaw: string, proofRaw: string, body: string) {
    return this.verifyLauncherProof(nonceRaw, proofRaw, nonce => `${kind}:${nonce}:${body}`);
  }

  /** Shows the launcher that this answer comes from the app it started. */
  signLauncherAnswer(kind: "files" | "skills" | "alerts", nonce: string, answer: string): string {
    return this.launcherSecret ? hmacHex(this.launcherSecret, `${kind}-ok:${nonce}:${answer}`) : "";
  }

  private verifyLauncherProof(
    nonceRaw: string,
    proofRaw: string,
    signed: (nonce: string) => string,
  ): { ok: true; nonce: string } | { ok: false; status: 401 | 404; error: string } {
    if (!this.launcherSecret) return { ok: false, status: 404, error: "Launcher pairing is not enabled." };
    const nonce = nonceRaw.trim().toLowerCase();
    const proof = proofRaw.trim().toLowerCase();
    if (!HEX_NONCE.test(nonce) || !HEX_TOKEN.test(proof)) return { ok: false, status: 401, error: "Invalid launcher credentials." };
    const expected = hmacHex(this.launcherSecret, signed(nonce));
    if (!sameSecret(proof, expected)) return { ok: false, status: 401, error: "Invalid launcher proof." };
    if (!this.seenLauncherNonces.accept(nonce)) return { ok: false, status: 401, error: "Expired or replayed launcher proof." };
    return { ok: true, nonce };
  }

  mintLauncherReply(nonce: string, shouldMint: boolean, expectedOrigin?: string, lanOrigin?: string) {
    if (!this.launcherSecret) return { ok: false as const, status: 404 as const, error: "Launcher pairing is not enabled." };
    if (!shouldMint) {
      const match = expectedOrigin ? LOOPBACK_ORIGIN.exec(expectedOrigin.trim()) : null;
      const origin = match && this.allowedPorts.has(Number(match[2])) ? expectedOrigin!.trim() : undefined;
      return {
        ok: true as const,
        hasSessions: this.loadSessions().some(
          (s) => Boolean(s.keyHash) && (!origin || !s.origin || s.origin === origin),
        ),
        proof: hmacHex(this.launcherSecret, `ok:${nonce}`),
      };
    }
    const token = this.mintPairingToken(DEFAULT_PAIR_TTL_MS);
    const trimmedLanOrigin = lanOrigin?.trim();
    if (trimmedLanOrigin && this.isAllowedHttpsOrigin(trimmedLanOrigin)) {
      return {
        ok: true as const,
        token,
        origin: trimmedLanOrigin,
        expiresInSeconds: Math.floor(DEFAULT_PAIR_TTL_MS / 1000),
        proof: hmacHex(this.launcherSecret, `reply:${nonce}:${token}:${trimmedLanOrigin}`),
      };
    }
    return {
      ok: true as const,
      token,
      expiresInSeconds: Math.floor(DEFAULT_PAIR_TTL_MS / 1000),
      proof: hmacHex(this.launcherSecret, `reply:${nonce}:${token}`),
    };
  }

  verifyLauncherPair(nonceRaw: string, proofRaw: string, shouldMint: boolean, expectedOrigin?: string, lanOrigin?: string) {
    const auth = this.verifyLauncherChallenge(nonceRaw, proofRaw, shouldMint);
    if (!auth.ok) return auth;
    return this.mintLauncherReply(auth.nonce, shouldMint, expectedOrigin, lanOrigin);
  }

  beginHostRecovery(rawOrigin: string, label: string) {
    if (this.vault.locked) return { ok: false as const, locked: true as const };
    const trimmedOrigin = rawOrigin.trim();
    const match = LOOPBACK_ORIGIN.exec(trimmedOrigin);
    if (!match || !this.allowedPorts.has(Number(match[2]))) {
      return { ok: false as const, reason: "invalid-origin" as const };
    }
    if (this.recoveryDialogOpen) {
      return { ok: false as const, reason: "busy" as const };
    }
    const now = Date.now();
    this.recentRecoveryStarts = this.recentRecoveryStarts.filter((at) => now - at < 5 * 60_000);
    if (
      this.recentRecoveryStarts.length >= 5 ||
      (this.recoveryCancelCooldownMs > 0 && now - this.lastRecoveryCancelAt < this.recoveryCancelCooldownMs)
    ) {
      return { ok: false as const, reason: "rate-limited" as const };
    }
    for (const [id, entry] of this.pendingRecoveries) {
      if (entry.expires <= now) this.pendingRecoveries.delete(id);
    }
    while (this.pendingRecoveries.size >= 4) {
      const oldest = this.pendingRecoveries.keys().next().value;
      if (!oldest) break;
      this.pendingRecoveries.delete(oldest);
    }
    const recoveryId = randomBytes(32).toString("hex");
    const digits = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const code = `${digits.slice(0, 3)}-${digits.slice(3)}`;
    this.recentRecoveryStarts.push(now);
    this.pendingRecoveries.set(recoveryId, {
      code,
      origin: trimmedOrigin,
      label: label.slice(0, 80) || "Browser",
      expires: now + 90_000,
    });
    return { ok: true as const, recoveryId, code, expiresInSeconds: 90 };
  }

  async completeHostRecovery(recoveryIdRaw: string, rawOrigin: string, label: string) {
    if (this.vault.locked) return { ok: false as const, locked: true as const };
    const recoveryId = recoveryIdRaw.trim().toLowerCase();
    const trimmedOrigin = rawOrigin.trim();
    if (!HEX_TOKEN.test(recoveryId)) {
      return { ok: false as const, reason: "invalid" as const };
    }
    const now = Date.now();
    const entry = this.pendingRecoveries.get(recoveryId);
    if (!entry || entry.expires <= now || entry.origin !== trimmedOrigin) {
      this.pendingRecoveries.delete(recoveryId);
      return { ok: false as const, reason: "invalid" as const };
    }
    if (this.recoveryDialogOpen) {
      return { ok: false as const, reason: "busy" as const };
    }
    this.pendingRecoveries.delete(recoveryId);
    this.recoveryDialogOpen = true;
    try {
      const app = brandCopy().name;
      const message = `Allow ${entry.label} (${entry.origin}) to sign in to ${app}?\n\nVerification code: ${entry.code}\n\nOnly click Allow if this code matches the ${app} window you are looking at.`;
      try {
        await this.confirmHost(message, `${app} sign-in`);
      } catch (err) {
        if (err instanceof HostPromptError && err.kind === "unavailable") {
          return { ok: false as const, reason: "unavailable" as const, detail: err.message };
        }
        this.lastRecoveryCancelAt = Date.now();
        return { ok: false as const, reason: "cancelled" as const };
      }
    } finally {
      this.recoveryDialogOpen = false;
    }
    return this.exchangePairingToken(
      this.mintPairingToken(DEFAULT_PAIR_TTL_MS),
      label.slice(0, 80) || entry.label,
      entry.origin,
    );
  }
}
