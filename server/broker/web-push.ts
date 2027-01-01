// Notifications for phones, which only show them for a closed page when the push service of the browser's maker delivers them.
//
// That service learns the address of the phone and when something was sent. What it says is encrypted for that phone alone
// (RFC 8291) and always equally long. Phones turn it on in Settings, with a request that they sign themselves, and what they
// hand over is kept with their pairing: a device that is removed gets nothing anymore.
import { createECDH, createCipheriv, createPrivateKey, hkdfSync, randomBytes, sign } from "node:crypto";
import { type AlertKind, type AlertsHere, isAlertKind, isAlertPath, isPinnedBase, isPushAddress, type PhonePush } from "../../shared/alerts.ts";
import { BRAND, normalizeLocale } from "../../shared/brand.ts";
import { translator } from "../../shared/messages.ts";
import { isRecord } from "../../shared/record.ts";
import { isolatedFetch } from "../egress/dispatch.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import type { BrowserSessions } from "./browser-sessions.ts";

const CURVE = "prime256v1";
/** Every message has this length before it is encrypted, so that its size says nothing. */
const LENGTH = 1_024;
const RECORD = 4_096;
const TOKEN_SECONDS = 12 * 60 * 60;
const TIMEOUT_MS = 15_000;
const RETRY_MS = 5_000;
/** How long the service keeps trying a phone that is off. A call is over by then, and a test is watched. */
const KEEP_SECONDS = 4 * 60 * 60, KEEP_NOW_SECONDS = 60;

const bytes = (value: unknown, length: number): Buffer | undefined => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(value)) return undefined;
  const read = Buffer.from(value, "base64url");
  return read.length === length && read.toString("base64url") === value ? read : undefined;
};

/** What a phone hands over, or nothing when any part of it is not as expected. */
export function readPhonePush(raw: unknown): PhonePush | undefined {
  if (!isRecord(raw) || !isPushAddress(raw.endpoint) || !isPinnedBase(raw.base)) return undefined;
  const { endpoint, base } = raw, point = bytes(raw.p256dh, 65), auth = bytes(raw.auth, 16);
  if (!point || !auth) return undefined;
  try {
    const probe = createECDH(CURVE);
    probe.generateKeys();
    probe.computeSecret(point);
  } catch {
    return undefined; // Not a point on the curve.
  }
  return { endpoint, base, p256dh: point.toString("base64url"), auth: auth.toString("base64url") };
}

const derive = (secret: Uint8Array, salt: Uint8Array, info: string | Uint8Array, length: number) => Buffer.from(hkdfSync("sha256", secret, salt, info, length));

/** One message that only this phone can read. RFC 8291, with the one record of RFC 8188. `fixed` is for the example in the RFC. */
export function sealPush(text: string, to: Pick<PhonePush, "p256dh" | "auth">, length = LENGTH, fixed?: { privateKey: Buffer; salt: Buffer }): Buffer {
  const plain = Buffer.from(text);
  if (plain.length > length) throw new Error("The notification is too long.");
  const theirs = Buffer.from(to.p256dh, "base64url"), own = createECDH(CURVE);
  if (fixed) own.setPrivateKey(fixed.privateKey); else own.generateKeys();
  const ours = own.getPublicKey(), salt = fixed?.salt ?? randomBytes(16);
  const shared = derive(own.computeSecret(theirs), Buffer.from(to.auth, "base64url"), Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]), 32);
  const cipher = createCipheriv("aes-128-gcm", derive(shared, salt, "Content-Encoding: aes128gcm\0", 16), derive(shared, salt, "Content-Encoding: nonce\0", 12));
  const size = Buffer.alloc(5);
  size.writeUInt32BE(RECORD);
  size.writeUInt8(ours.length, 4);
  // A 2 ends the text of the last record. Zeros fill it up.
  return Buffer.concat([salt, size, ours, cipher.update(Buffer.concat([plain, Buffer.from([2]), Buffer.alloc(length - plain.length)])), cipher.final(), cipher.getAuthTag()]);
}

/** Who sends, as RFC 8292 wants it: a key that the phone names when it asks for its address, and a signature for each service. */
function identity(vault: EncryptedVaultStore) {
  const own = createECDH(CURVE);
  // Made from the key of the vault, so there is nothing more to keep. Nearly every number is a valid key, and the next one follows if not.
  for (let count = 0; ; count++) {
    const secret = vault.hmacForPurpose("web-push-v1", String(count));
    if (!secret) return undefined;
    try { own.setPrivateKey(Buffer.from(secret, "hex")); break; } catch (error) { if (count > 8) throw error; }
  }
  const point = own.getPublicKey(), key = point.toString("base64url");
  return {
    key,
    authorization(endpoint: string, now: number): string {
      const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const text = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1_000) + TOKEN_SECONDS, sub: BRAND.repositoryUrl })}`;
      const privateKey = createPrivateKey({ format: "jwk", key: {
        kty: "EC", crv: "P-256", d: own.getPrivateKey().toString("base64url"),
        x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url"),
      } });
      return `vapid t=${text}.${sign("sha256", Buffer.from(text), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}, k=${key}`;
    },
  };
}

export interface WebPushDeps {
  dataDir: string;
  vault: EncryptedVaultStore;
  sessions: BrowserSessions;
  /** Web Policies of the person. */
  blocked: (url: string, method: string) => boolean;
  fetch?: typeof fetch;
  retryMs?: number;
}

export class WebPush {
  private readonly send: typeof fetch;

  constructor(private readonly deps: WebPushDeps) {
    this.send = deps.fetch ?? isolatedFetch(deps.dataDir, {
      authorize: url => { if (!this.allowed(url.href)) throw new Error("This phone gets no notifications."); },
      timeoutMs: TIMEOUT_MS, responseLimit: 64 * 1_024, requestLimit: 8 * 1_024, skipProviderPolicy: true,
    });
  }

  /** Asked again right before anything leaves: only to a phone that has them turned on at this moment. */
  private allowed(endpoint: string): boolean {
    const { vault, sessions, blocked } = this.deps;
    return !vault.locked && isPushAddress(endpoint) && sessions.phones().some(({ push }) => push.endpoint === endpoint) && !blocked(endpoint, "POST");
  }

  here(session: string): Omit<AlertsHere, "native"> {
    const push = this.deps.sessions.phones().find(({ id }) => id === session)?.push;
    return { phone: !push ? "off" : push.gone ? "renew" : "on", base: push?.base ?? "", key: identity(this.deps.vault)?.key ?? "" };
  }

  /** Tells one phone, or all of them except some. The text is made here, so that nothing else can be written into it. */
  async tell({ kind, path, locale, session, except }: Record<string, unknown>): Promise<"none" | "sent" | "failed"> {
    const phones = this.deps.sessions.phones().filter(({ id, push }) =>
      !push.gone && (session === undefined || id === session) && !(Array.isArray(except) && except.includes(id)));
    if (!phones.length || !isAlertKind(kind) || !isAlertPath(path)) return "none";
    const t = translator(normalizeLocale(typeof locale === "string" ? locale : undefined));
    const sent = await Promise.all(phones.map(({ id, push }) =>
      this.deliver(id, push, kind, JSON.stringify({ title: t("alert.title"), body: t(`alert.${kind}`), path, base: push.base, tag: `${kind}:${path}` }))));
    return sent.some(Boolean) ? "sent" : "failed";
  }

  private async deliver(id: string, push: PhonePush, kind: AlertKind, text: string): Promise<boolean> {
    // The person who sends a test is looking at the button.
    for (let tries = 0; tries < (kind === "test" ? 1 : 2); tries++) {
      if (tries) await new Promise(resolve => setTimeout(resolve, this.deps.retryMs ?? RETRY_MS));
      const status = await this.post(push, kind, text).catch(() => 0);
      if (status >= 200 && status < 300) return true;
      // The phone gave up this address, or knows another key than ours. It hands over a new one when it opens Unswitch.
      if (status === 403 || status === 404 || status === 410) {
        this.deps.sessions.phoneGone(id, push.endpoint);
        return false;
      }
      if (status && status !== 429 && status < 500) return false;
    }
    return false;
  }

  private async post(push: PhonePush, kind: AlertKind, text: string): Promise<number> {
    const authorization = identity(this.deps.vault)?.authorization(push.endpoint, Date.now());
    if (!authorization || !this.allowed(push.endpoint)) return 0;
    const brief = kind === "call" || kind === "test";
    const answer = await this.send(push.endpoint, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), body: new Uint8Array(sealPush(text, push)),
      headers: {
        Authorization: authorization, "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream",
        TTL: String(brief ? KEEP_NOW_SECONDS : KEEP_SECONDS), Urgency: kind === "today" || kind === "review" ? "normal" : "high",
      },
    });
    await answer.body?.cancel();
    return answer.status;
  }
}
