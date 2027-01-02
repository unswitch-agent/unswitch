// Broker-side signed browser request verification, deferred signed-action commits,
// one-time MCP/iCloud-Drive enrollment tokens, and launcher HMAC pairing RPCs.

import { createHash, randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import { APP_IDS, type AppId } from "../../../shared/types/policy-primitives.ts";
import { isRecord } from "../../../shared/record.ts";
import { connectorWebTargets } from "../../../shared/web-policy.ts";
import type { DisclosureReviewer } from "../../disclosure/service.ts";
import { MAX_STANDARD_BODY_BYTES } from "../../security/http-gateway.ts";
import { isCanonicalApiPath } from "../../security/gate-helpers.ts";
import { checkedMcpUrl } from "../../security/mcp-url.ts";
import type { WebPolicyCommit } from "../../security/web-policy-ops.ts";
import type { EncryptedVaultStore } from "../../store/credentials.ts";
import type { BrowserAuthority } from "../browser-authority.ts";
import { applyBrowserLogin } from "../browser-logins.ts";
import type { BrowserSessions } from "../browser-sessions.ts";
import { isPageChange } from "../page-changes.ts";
import { readPhonePush } from "../web-push.ts";
import { isPermissionAnswer, MAX_PERMISSION_ANSWER_BYTES } from "../../../shared/dispatch-permissions.ts";
import type { TransactionReview } from "../transaction.ts";
import { LiveOwnerLeases } from "../live-owner-leases.ts";
import type { DirectAccounts } from "../direct-accounts.ts";
import { sameSecret } from "../protocol.ts";
import type { TailscaleHttpsManager } from "../tailscale.ts";
import type { BrokerWebPolicyOwner } from "../web-policy-owner.ts";

const EMPTY_BODY_HASH = createHash("sha256").update("").digest("hex");

type DeferredActionResult = {
  permissionUpdated?: boolean;
  readReceipt?: import("../../../shared/dispatch-permissions.ts").ReadReceipt;
  liveSessionId?: string;
  webCommit?: WebPolicyCommit;
  webError?: string;
  driveUninstallToken?: string;
  mcpEnrollToken?: string;
  invitation?: string;
  invitationOrigin?: string;
};

export interface SignedActionDeps {
  liveOwnerTimeoutMs?: number;
  transactions: TransactionReview;
  vault: EncryptedVaultStore;
  browser: BrowserAuthority;
  sessions: BrowserSessions;
  direct: DirectAccounts;
  reviewer: DisclosureReviewer;
  webPolicy: BrokerWebPolicyOwner;
  tailscale?: TailscaleHttpsManager;
  launcherReady?: () => Promise<void>;
  activeHttpsOrigin: () => string | null;
}

export class BrokerSignedActionGate {
  private signedCommitResetGen = 0;
  private signedCommits = new Map<
    string,
    {
      expires: number;
      sessionId?: string;
      resetGen: number;
      channel: Duplex;
      run: () => DeferredActionResult | Promise<DeferredActionResult>;
    }
  >();
  private pendingDriveUninstalls = new Map<string, number>();
  private pendingMcpEnrollments = new Map<string, { url: string; expires: number; channel: Duplex }>();

  readonly liveOwners: LiveOwnerLeases;
  constructor(private readonly deps: SignedActionDeps) {
    this.liveOwners = new LiveOwnerLeases(id => deps.sessions.hasLiveSession(id), deps.liveOwnerTimeoutMs);
  }

  resetAll(): void {
    this.liveOwners.revoke(() => true);
    this.signedCommitResetGen++;
    this.signedCommits.clear();
    this.pendingDriveUninstalls.clear();
    this.pendingMcpEnrollments.clear();
  }

  clearPairing(): void {
    this.signedCommitResetGen++;
    this.signedCommits.clear();
    this.deps.sessions.clearPairingTokens();
  }

  cleanupChannel(channel: Duplex): void {
    this.liveOwners.revoke((_id, owner) => owner === channel);
    for (const [token, entry] of this.signedCommits) {
      if (entry.channel === channel) this.signedCommits.delete(token);
    }
    for (const [token, entry] of this.pendingMcpEnrollments) {
      if (entry.channel === channel) this.pendingMcpEnrollments.delete(token);
    }
  }

  pruneRevokedSignedCommits(): void {
    this.liveOwners.revoke(id => !this.deps.sessions.hasLiveSession(id));
    const now = Date.now();
    for (const [token, entry] of this.signedCommits) {
      if (
        entry.expires <= now ||
        entry.resetGen !== this.signedCommitResetGen ||
        (entry.sessionId && !this.deps.sessions.hasLiveSession(entry.sessionId))
      ) {
        this.signedCommits.delete(token);
      }
    }
  }

  consumeMcpEnrollment(enrollToken: string, channel: Duplex, canonicalUrl: string): boolean {
    const now = Date.now();
    for (const [tok, entry] of this.pendingMcpEnrollments) {
      if (entry.expires <= now) this.pendingMcpEnrollments.delete(tok);
    }
    if (!enrollToken) return false;
    for (const [tok, entry] of this.pendingMcpEnrollments) {
      if (entry.channel === channel && entry.expires > now && sameSecret(tok, enrollToken) && entry.url === canonicalUrl) {
        this.pendingMcpEnrollments.delete(tok);
        return true;
      }
    }
    return false;
  }

  consumeDriveUninstall(uninstallToken: string): boolean {
    const now = Date.now();
    for (const [tok, exp] of this.pendingDriveUninstalls) {
      if (exp <= now) this.pendingDriveUninstalls.delete(tok);
    }
    if (!uninstallToken) return false;
    for (const [tok, exp] of this.pendingDriveUninstalls) {
      if (exp > now && sameSecret(tok, uninstallToken)) {
        this.pendingDriveUninstalls.delete(tok);
        return true;
      }
    }
    return false;
  }

  async verifyRequest(params: Record<string, unknown>, channel: Duplex) {
    const target = String(params.target);
    if (!target.startsWith("/") || target.startsWith("//") || target.includes("\\") || !isCanonicalApiPath(target)) {
      return { valid: false, extended: false };
    }
    const verified = this.deps.sessions.verifyRequest(
      String(params.cookieToken),
      String(params.challenge),
      String(params.origin),
      String(params.method),
      target,
      String(params.digest),
      String(params.mac),
      params.transport === "https" || params.transport === "http" ? params.transport : undefined,
    );
    if (!verified.valid) {
      return { valid: false, extended: false, ...(verified.reason ? { reason: verified.reason } : {}) };
    }
    const verifiedPublic = {
      valid: verified.valid,
      extended: verified.extended,
      ...(verified.sessionId ? { sessionId: verified.sessionId } : {}),
    };
    let pathname = "";
    try {
      pathname = new URL(target, "http://localhost").pathname;
    } catch {
      return { valid: false, extended: false };
    }
    // Changes to appearance, model selection and unrelated connections never erase standing permissions.
    const grants = this.deps.transactions.grants;
    if (params.method === "POST" && pathname === "/api/reset") grants.revoke();
    if (params.method === "POST" && pathname === "/api/connections/composio/signout") grants.revoke("Composio");
    const provider = /^\/api\/providers\/([\w-]+)\/(?:key|signin)$/.exec(pathname)?.[1];
    if (provider && (params.method === "DELETE" || params.method === "POST")) grants.revoke(provider);
    const isMcpEnroll =
      (params.method === "POST" && pathname === "/api/mcp/servers") ||
      (params.method === "PATCH" && /^\/api\/mcp\/servers\/[A-Za-z0-9_-]{1,80}$/.test(pathname));
    const isTelebeeGroupWrite =
      (params.method === "POST" && pathname === "/api/plugins/telebee/groups") ||
      (params.method === "PATCH" && /^\/api\/plugins\/telebee\/groups\/[^/]+$/.test(pathname));
    const chatSend = params.method === "POST" && /^\/api\/chats\/([\w-]+)\/messages$/.exec(pathname);
    const maxSignedBytes = chatSend || isPageChange(String(params.method), pathname) ? MAX_STANDARD_BODY_BYTES : isPermissionAnswer(String(params.method), pathname) ? MAX_PERMISSION_ANSWER_BYTES : isMcpEnroll || isTelebeeGroupWrite ? 65_536 : 16_384;
    const hasVerifiedBody =
      typeof params.signedBody === "string" &&
      Buffer.byteLength(params.signedBody) <= maxSignedBytes &&
      createHash("sha256").update(params.signedBody).digest("hex") === params.digest;

    const connection = APP_IDS.find(app => pathname === "/api/connections/" + app);
    const health = /^\/api\/connections\/health\/(garmin|oura)\/policy$/.exec(pathname)?.[1];
    const healthChat = /^\/api\/connections\/health\/(garmin|oura)\/permissions\/([\w-]+)$/.exec(pathname);
    const page = /^\/api\/pages\/([a-z]+)\/accounts$/.exec(pathname)?.[1];
    const generationAtVerification = this.signedCommitResetGen;
    const session = verified.sessionId;
    const liveSession = () => !!session && !channel.destroyed && generationAtVerification === this.signedCommitResetGen &&
      this.deps.sessions.hasLiveSession(session);
    const signedJson = (): unknown => {
      if (!session || !hasVerifiedBody || params.deferCommit !== true) return;
      try { return JSON.parse(String(params.signedBody)); } catch { return undefined; }
    };
    // A signed Settings edit or exact card selection is the decision. Recheck
    // the session and policy at commit without starting a second approval.
    const webRevision = this.deps.webPolicy.currentRevision();
    const checkWebDecision = () => {
      if (!liveSession() || this.deps.vault.locked || webRevision !== this.deps.webPolicy.currentRevision()) {
        throw new Error("Permission review expired.");
      }
    };
    const changeEdit = grants.changes.settings(String(params.method), pathname, signedJson(), liveSession);
    let deferredAction: (() => DeferredActionResult | Promise<DeferredActionResult>) | undefined;

    if (pathname === "/api/connections/model-context" && (params.method === "PUT" || params.method === "DELETE")) {
      const providers = new URL(target, "http://localhost").searchParams.getAll("provider");
      const body = params.method === "DELETE" && params.digest === EMPTY_BODY_HASH ? { policy: "ask" } : signedJson();
      const change = providers.length === 1 && grants.models.settings(providers[0]!, body, liveSession);
      if (change) deferredAction = () => { change(); return { permissionUpdated: true }; };
    } else if (hasVerifiedBody && isMcpEnroll) {
      try {
        const parsed = JSON.parse(params.signedBody as string) as Record<string, unknown>;
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          typeof parsed.url === "string" &&
          parsed.url.trim() &&
          (parsed.transport === undefined || parsed.transport === "http")
        ) {
          const canonicalUrl = checkedMcpUrl(parsed.url.trim()).href;
          deferredAction = () => {
            const now = Date.now();
            for (const [tok, entry] of this.pendingMcpEnrollments) {
              if (entry.expires <= now) this.pendingMcpEnrollments.delete(tok);
            }
            if (this.pendingMcpEnrollments.size >= 32) {
              const oldest = this.pendingMcpEnrollments.keys().next().value;
              if (oldest !== undefined) this.pendingMcpEnrollments.delete(oldest);
            }
            const mcpEnrollToken = randomUUID();
            this.pendingMcpEnrollments.set(mcpEnrollToken, {
              url: canonicalUrl,
              expires: now + 30_000,
              channel,
            });
            return { mcpEnrollToken };
          };
        }
      } catch {
        // Invalid JSON or URL will be rejected cleanly by the route handler.
      }
    } else if (
      pathname.startsWith("/api/connections/built-in/") &&
      (params.method === "PATCH" || params.method === "DELETE")
    ) {
      if (!hasVerifiedBody && params.digest !== EMPTY_BODY_HASH) {
        return { ...verifiedPublic, webError: "Invalid signed policy update." };
      }
      const methodStr = String(params.method);
      const rawBody = hasVerifiedBody ? String(params.signedBody) : "";
      deferredAction = () => {
        checkWebDecision();
        return this.deps.webPolicy.editWebPolicy(methodStr, pathname, rawBody) ?? {};
      };
    } else if (params.method === "PATCH" && (connection || health)) {
      const body = signedJson();
      const update = grants.readSettings(connection ?? health!, body, liveSession);
      const scheduled = health && isRecord(body) && body.scheduledReadPolicy
        ? grants.scheduledSettings(health, body.scheduledReadPolicy === "chat" ? "ask" : body.scheduledReadPolicy, undefined, liveSession) : undefined;
      if (update || scheduled || changeEdit) deferredAction = () => { update?.(); scheduled?.(); changeEdit?.(); return { permissionUpdated: true }; };
    } else if (changeEdit) {
      deferredAction = () => { changeEdit(); return { permissionUpdated: true }; };
    } else if (params.method === "PUT" && page) {
      const change = grants.pageSettings(page, signedJson(), liveSession);
      if (change) deferredAction = () => { change(); return { permissionUpdated: true }; };
    } else if (params.method === "PATCH" && pathname === "/api/settings/scheduled-connectors") {
      const body = signedJson();
      // Turning a connector off also withdraws the choice that only schedules use.
      const change = isRecord(body) && typeof body.id === "string" && (body.enabled === false || body.policy !== undefined)
        ? grants.scheduledSettings(body.id, body.enabled === false ? "inherit" : body.policy, body.readAccounts, liveSession) : undefined;
      if (change) deferredAction = () => { change(); return { permissionUpdated: true }; };
    } else if (params.method === "DELETE" && health) {
      const scope = new URL(target, "http://localhost").searchParams.get("scope");
      const chat = scope === "scheduled" ? undefined : grants.readSettings(health, { readPolicy: "chat" }, liveSession);
      const scheduled = scope === "chat" ? undefined : grants.scheduledSettings(health, "ask", undefined, liveSession);
      if (chat || scheduled) deferredAction = () => { chat?.(); scheduled?.(); return { permissionUpdated: true }; };
    } else if (params.method === "DELETE" && (healthChat || pathname === "/api/connections/chat-reads")) {
      const body = signedJson();
      const chat = healthChat?.[2] ?? (isRecord(body) && body.kind === "connector" ? body.chatId : undefined);
      if (typeof chat === "string") deferredAction = () => { grants.revokeChatRead(chat, healthChat?.[1], isRecord(body) ? body.grantKey : undefined); return {}; };
    } else if (params.method === "PATCH" && pathname === "/api/plugins/openbudget/permissions") {
      const update = grants.budgetDecision(signedJson(), undefined, liveSession);
      if (update) deferredAction = () => { update(); return { permissionUpdated: true }; };
    } else if ((params.method === "PATCH" && (pathname === "/api/settings/browser-sites" || pathname === "/api/settings/browser-chat-typing")) ||
        (params.method === "POST" && pathname === "/api/plugins/browser/session-permission")) {
      const change = grants.browserSettings(pathname, signedJson(), liveSession);
      if (change) deferredAction = () => { change(); return { permissionUpdated: true }; };
    } else if (hasVerifiedBody && params.method === "POST") {
      const live = /^\/api\/chats\/([a-zA-Z0-9_-]+)\/live-desktop\/(start|heartbeat)$/.exec(pathname);
      const verification = /^\/api\/providers\/([\w-]+)\/verify$/.exec(pathname);
      const serverStep = /^\/api\/providers\/([\w-]+)\/(verify|server-models)$/.exec(pathname);
      const ownServer = serverStep && this.deps.transactions.servers.review(serverStep[1]!, serverStep[2] === "verify" ? "test" : "list", signedJson(), liveSession);
      if (ownServer) {
        deferredAction = () => { ownServer(); return {}; };
      } else if (verification) {
        const probe = grants.verification(verification[1]!, signedJson(), liveSession);
        const azure = verification[1] === "azure" ? this.deps.transactions.azure.review(signedJson(), liveSession) : undefined;
        if (probe || azure) deferredAction = () => { probe?.(); azure?.(); return {}; };
      } else if (chatSend) {
        const chatId = chatSend[1]!;
        const message = signedJson();
        if (message) deferredAction = () => { grants.sentMessage(chatId, message, liveSession); return {}; };
      } else if (pathname === "/api/permissions/dispatch") {
        if (!verified.sessionId || params.deferCommit !== true) return verifiedPublic;
        let body: unknown;
        try { body = JSON.parse(String(params.signedBody)); } catch { return verifiedPublic; }
        const by = { browserId: verified.sessionId, local: params.transport === "http" };
        deferredAction = () => grants.decide(body, by);
      } else if (live) {
        const browserId = verified.sessionId;
        if (!browserId || params.transport !== "http" || params.deferCommit !== true) return verifiedPublic;
        const raw = params.signedBody as string;
        deferredAction = () => {
          if (!liveSession() || this.deps.vault.locked) throw new Error("Live session expired.");
          if (live[2] === "start") {
            const body = JSON.parse(raw);
            if (body?.allowCommits === true || body?.consentConfirmed !== true) throw new Error("Live submissions require manual action.");
          }
          return { liveSessionId: this.liveOwners.commit(browserId, channel, live[1]!, live[2]!, raw) };
        };
      } else if (pathname === "/api/settings/browser-cookies") {
        if (!verified.sessionId || params.deferCommit !== true) return { valid: false, extended: false };
        const raw = params.signedBody as string;
        deferredAction = async () => {
          const { action, site } = JSON.parse(raw);
          if (action !== "clear" || !(site === null || typeof site === "string")) throw new Error("Invalid cookie removal.");
          this.deps.browser.clearCookies(site);
          return {};
        };
      } else if (pathname === "/api/settings/browser-logins" || pathname === "/api/plugins/browser/fill-login") {
        const sessionId = verified.sessionId;
        if (!sessionId || params.deferCommit !== true) return { valid: false, extended: false };
        const raw = params.signedBody as string;
        deferredAction = async () => {
          await applyBrowserLogin(this.deps.vault, this.deps.browser, sessionId,
            pathname === "/api/plugins/browser/fill-login", JSON.parse(raw));
          return {};
        };
      } else if (pathname === "/api/alerts/phone") {
        // Only the phone itself says where its notifications go, for itself alone.
        const sessionId = verified.sessionId, asked = signedJson();
        if (!sessionId || !isRecord(asked)) return { valid: false, extended: false };
        const push = asked.push === null ? null : readPhonePush(asked.push);
        if (push === undefined) return verifiedPublic;
        deferredAction = () => { this.deps.sessions.setPhone(sessionId, push); return {}; };
      } else if (pathname === "/api/reset") {
        const raw = params.signedBody as string;
        let okResetBody = raw.trim() === "";
        if (!okResetBody) {
          try {
            const parsed = JSON.parse(raw);
            okResetBody = Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
          } catch {
            okResetBody = false;
          }
        }
        if (okResetBody) {
          deferredAction = () => {
            this.deps.webPolicy.resetWebPolicies();
            return {};
          };
        }
      } else if (pathname === "/api/session/pair") {
        const raw = (params.signedBody as string).trim();
        let pairTarget: "tailscale" | "local" | null = "tailscale";
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as unknown;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              pairTarget = null;
            } else {
              const rec = parsed as Record<string, unknown>;
              if (
                Object.keys(rec).some((k) => k !== "target") ||
                (rec.target !== undefined && rec.target !== "tailscale" && rec.target !== "local")
              ) {
                pairTarget = null;
              } else if (rec.target === "local") {
                pairTarget = "local";
              }
            }
          } catch {
            pairTarget = null;
          }
        }
        if (pairTarget) {
          deferredAction = () => {
            if (pairTarget === "local") {
              return { invitation: this.deps.sessions.mintPairingToken(60_000, verified.sessionId) };
            }
            const origin = this.deps.activeHttpsOrigin();
            if (!origin) return { webError: "Tailscale is not ready yet." };
            return {
              invitation: this.deps.sessions.mintPairingToken(60_000, verified.sessionId),
              invitationOrigin: origin,
            };
          };
        }
      } else if (/^\/api\/schedules\/[\w-]+\/permission$/.test(pathname)) {
        const save = grants.stopDecision(signedJson(), liveSession);
        if (save) deferredAction = () => ({ permissionUpdated: true, readReceipt: save() });
      } else if (/^\/api\/chats\/[a-zA-Z0-9_-]+\/decisions$/.test(pathname)) {
        const digestStr = String(params.digest);
        const rawBody = params.signedBody as string;
        const decision = signedJson();
        const chat = pathname.split("/")[3]!;
        const read = grants.budgetDecision(decision, chat, liveSession) ?? grants.readDecision(decision, chat, liveSession)
          ?? grants.models.card(decision, liveSession) ?? grants.imageDecision(decision, chat, liveSession) ?? grants.browserDecision(decision, chat, liveSession)
          ?? grants.changes.card(decision, liveSession);
        deferredAction = () => {
          if (read) { read(); return { permissionUpdated: true }; }
          const observed = this.deps.webPolicy.webApprovals.observeDecisionOutcome(pathname, digestStr, rawBody);
          if (observed?.scope || observed?.trustDisclosure) checkWebDecision();
          if (!observed) return {};
          if (observed.scope) {
            if (!this.deps.webPolicy.saveScope(observed.scope, true)) {
              return { webError: "Too many saved web permissions. Remove one before adding another." };
            }
            observed.commit();
            return { webCommit: this.deps.webPolicy.committedWebState(observed.display) };
          }
          if (observed.trustDisclosure) {
            if (!this.deps.webPolicy.saveWebDisclosure(observed.trustDisclosure, "trust")) {
              return { webError: "Could not save web disclosure permission." };
            }
            observed.commit();
            return { webCommit: this.deps.webPolicy.committedWebState() };
          }
          observed.commit();
          return {};
        };
      }
    } else if (!hasVerifiedBody && params.method === "POST" && pathname === "/api/reset" && params.digest === EMPTY_BODY_HASH) {
      deferredAction = () => {
        this.deps.webPolicy.resetWebPolicies();
        return {};
      };
    } else if (params.method === "DELETE" && params.digest === EMPTY_BODY_HASH) {
      const app = /^\/api\/connections\/([a-z-]+)\/installation$/.exec(pathname)?.[1] as AppId;
      if (app && Object.hasOwn(connectorWebTargets, app)) {
        deferredAction = () => {
          if (this.deps.vault.locked) return { webError: "Unlock the vault before changing connector protection." };
          if (app === "icloud-drive" && this.deps.direct.directListPublicAccounts("icloud-drive").length > 0) {
            // Defer dropping iCloud Drive web protection until host confirmation removes its folder grants.
            const now = Date.now();
            for (const [tok, exp] of this.pendingDriveUninstalls) {
              if (exp <= now) this.pendingDriveUninstalls.delete(tok);
            }
            if (this.pendingDriveUninstalls.size >= 16) {
              const oldest = this.pendingDriveUninstalls.keys().next().value;
              if (oldest !== undefined) this.pendingDriveUninstalls.delete(oldest);
            }
            const driveUninstallToken = randomUUID();
            this.pendingDriveUninstalls.set(driveUninstallToken, now + 120_000);
            return { driveUninstallToken };
          }
          this.deps.webPolicy.unprotectInstalled(app);
          return { webCommit: this.deps.webPolicy.committedWebState() };
        };
      }
    } else if (params.method === "POST" && pathname === "/api/settings/disclosure-model" && params.digest === EMPTY_BODY_HASH) {
      deferredAction = () => {
        this.deps.reviewer.prepare(true);
        return {};
      };
    }

    if (!deferredAction && params.deferCommit === true && session) {
      const telebeeSettings = this.deps.transactions.authorizeTelebeeSettings(
        String(params.method),
        pathname,
        signedJson(),
        params.digest === EMPTY_BODY_HASH,
        liveSession,
      );
      if (telebeeSettings) deferredAction = () => { telebeeSettings(); return {}; };
    }
    const pageChange = deferredAction ? undefined : this.deps.transactions.pages.authorize(String(params.method), pathname, signedJson(), liveSession);
    if (pageChange) deferredAction = () => { pageChange(); return { permissionUpdated: true }; };

    if (!deferredAction) return verifiedPublic;
    if (params.deferCommit === true) {
      const now = Date.now();
      this.pruneRevokedSignedCommits();
      if (this.signedCommits.size >= 128) {
        const oldest = this.signedCommits.keys().next().value;
        if (oldest !== undefined) this.signedCommits.delete(oldest);
      }
      const signedCommitToken = randomUUID();
      this.signedCommits.set(signedCommitToken, {
        expires: now + (pathname === "/api/reset" ? 5 * 60_000 : pathname === "/api/session/pair" ? 90_000 : 30_000),
        sessionId: verified.sessionId,
        resetGen: this.signedCommitResetGen,
        channel,
        run: deferredAction,
      });
      return { ...verifiedPublic, signedCommitToken };
    }
    return { ...verifiedPublic, ...await deferredAction() };
  }

  async commitSignedAction(token: string, channel: Duplex) {
    const entry = token ? this.signedCommits.get(token) : undefined;
    if (!entry || entry.channel !== channel) return { committed: false };
    this.signedCommits.delete(token);
    if (entry.expires <= Date.now() || entry.resetGen !== this.signedCommitResetGen) {
      return { committed: false };
    }
    if (entry.sessionId && !this.deps.sessions.hasLiveSession(entry.sessionId)) return { committed: false };
    return { ...await entry.run(), committed: true };
  }

  discardSignedAction(token: string, channel: Duplex): boolean {
    if (token && this.signedCommits.get(token)?.channel === channel) this.signedCommits.delete(token);
    return true;
  }

  async verifyLauncher(params: Record<string, unknown>) {
    const nonce = String(params.nonce ?? "");
    const proof = String(params.proof ?? "");
    const shouldMint = params.mint !== false;
    const origin = typeof params.origin === "string" ? params.origin : undefined;
    if (params.target === "network" && shouldMint) {
      const auth = this.deps.sessions.verifyLauncherChallenge(nonce, proof, true);
      if (!auth.ok) return auth;
      const ts = this.deps.tailscale
        ? await this.deps.tailscale.prepare()
        : {
            ready: false as const,
            code: "not_installed" as const,
            actionUrl: "https://tailscale.com/download",
            error: "Install Tailscale on this computer and sign in to generate remote pairing links.",
          };
      if (!ts.ready) {
        return {
          ok: false,
          status: 409,
          error: ts.error,
          code: ts.code,
          ...(ts.actionUrl ? { actionUrl: ts.actionUrl } : {}),
          ...(ts.command ? { command: ts.command } : {}),
          ...(ts.dnsName ? { dnsName: ts.dnsName } : {}),
        };
      }
      return {
        ...this.deps.sessions.mintLauncherReply(auth.nonce, true, origin, ts.origin),
        proxyConfig: ts.proxyConfig,
      };
    }
    const reply = this.deps.sessions.verifyLauncherPair(nonce, proof, shouldMint, origin);
    // Only the first authenticated startup check can attest to this launch.
    if (reply.ok && !shouldMint && this.deps.launcherReady) {
      const report = this.deps.launcherReady;
      this.deps.launcherReady = undefined;
      await report();
    }
    return reply;
  }
}
