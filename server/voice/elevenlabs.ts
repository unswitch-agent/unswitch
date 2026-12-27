import { AsyncLocalStorage } from "node:async_hooks";
// Streaming Text-to-Speech via ElevenLabs v4 Turbo (`eleven_v4_turbo`), plus shared
// Vault Broker secret lifecycle for Voice Mode, Podcast, Standup Comedy, and Music Generator
// so users only configure their ElevenLabs API key once.

import { emit, LOCAL_USER, user } from "../store/db.ts";
import { commitPermission, withdrawCredentialOwner } from "../store/permission-commit.ts";
import { commitPluginSettings, extensionEnrollment, type PluginDisclosureHooks } from "../core/plugins.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { LOCAL_SYNTHESIS } from "./config.mjs";
import { createHash } from "node:crypto";
import { normalizeCredential } from "../../shared/format.ts";
import type { DisclosurePlugin } from "../../shared/consent-registry.ts";
import type { VoiceInfo } from "../../shared/voice.ts";
import { getBrokerClient, withProviderDispatch } from "../broker/client.ts";
import { abortableDelay } from "../core/delay.ts";
import { boundedBody } from "../connectors/bounded-http.ts";
import { MAX_STANDARD_BODY_BYTES } from "../security/http-gateway.ts";

export const ELEVENLABS_SECRET_ID = "elevenlabs";
export const ELEVENLABS_VOICE_MODEL = "eleven_v4_turbo";
export const ELEVENLABS_DIALOGUE_MODEL = "eleven_v4";
export const ELEVENLABS_MUSIC_MODEL = "music_v2_5";
export const ELEVENLABS_PCM_SAMPLE_RATE = 24_000;

const ELEVENLABS_DISCLOSURE_PLUGINS = ["podcast", "standup", "music"] as const satisfies readonly DisclosurePlugin[];

const TIMEOUT_MS = 45_000;
const VOICE_CACHE_TTL_MS = 10 * 60_000;
const VALID_VOICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Built-in curated ElevenLabs multilingual voices used as fallback when an API key does not have
 * `voices_read` permission (for example, keys scoped strictly to Text to Speech).
 * Includes ElevenLabs' permanent 2026 replacement voices first, followed by legacy default IDs.
 */
export const ELEVENLABS_VOICES: VoiceInfo[] = [
  { id: "g7LVvkPWALzPxOQbF6OE", name: "Jade (Upbeat, natural)" },
  { id: "OZ0L6eISlOejga3XjDFt", name: "Talia (Warm, soft)" },
  { id: "WQP7cQUF5aAS6Axh5yaa", name: "Elara (Crisp, clear)" },
  { id: "6WwXjDDEMyNmFG95zycZ", name: "Eldrin (Warm, British)" },
  { id: "ktkP7Nsj67dw2zcplQYt", name: "Lawrence (Bright, informative)" },
  { id: "7QN34D2r3hCNwbOYIeK0", name: "Warren (Smooth, effortless)" },
  { id: "cgSgspJ2msm6clMCkdW9", name: "Jessica (Warm, expressive)" },
  { id: "cjVigY5qzO86Huf0OWal", name: "Eric (Calm, smooth)" },
];

export const DEFAULT_ELEVENLABS_VOICE = ELEVENLABS_VOICES[0]?.id ?? "g7LVvkPWALzPxOQbF6OE";

/** Candidate voice IDs tried when validating a TTS-only scoped key without `voices_read`. */
const TTS_VERIFY_CANDIDATES = [
  "g7LVvkPWALzPxOQbF6OE", // Jade (permanent 2026 default replacement)
  "cgSgspJ2msm6clMCkdW9", // Jessica (legacy default, pre-March 2026 accounts)
  "OZ0L6eISlOejga3XjDFt", // Talia (permanent 2026 replacement)
  "cjVigY5qzO86Huf0OWal", // Eric (legacy default, pre-March 2026 accounts)
  "EXAVITQu4vr4xnSDxMaL", // Sarah (legacy default)
];

export interface ElevenLabsErrorInfo {
  code?: string;
  message?: string;
}

interface CachedVoices {
  keyHash: string;
  voices: VoiceInfo[] | null; // null = key lacks voices_read, avoid re-probing every status poll
  fetchedAt: number;
}

let cachedVoices: CachedVoices | null = null;
let cacheEpoch = 0;
let cachedKeyPresent = false;
let keyCacheGeneration = 0;

function setCachedKeyPresent(present: boolean): void {
  keyCacheGeneration++;
  cachedKeyPresent = present;
}

function fingerprintKey(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

export function clearElevenLabsCache(options?: { forgetKey?: boolean }): void {
  cacheEpoch++;
  cachedVoices = null;
  if (options?.forgetKey) setCachedKeyPresent(false);
}

export function hasElevenLabsKeyCached(): boolean {
  return cachedKeyPresent;
}

export async function syncElevenLabsStatusFromBroker(): Promise<boolean> {
  return (await checkElevenLabsKeyState()) === "present";
}

/** Cleans accidental whitespace, surrounding quotes, or copied `xi-api-key:` header prefixes. */
export function normalizeElevenLabsKey(raw: string): string {
  return normalizeCredential(raw, /^xi-api-key\s*:/i);
}

export function isValidElevenLabsVoiceId(voiceId?: string | null): voiceId is string {
  return typeof voiceId === "string" && VALID_VOICE_ID_RE.test(voiceId.trim());
}

export function resolveElevenLabsVoiceId(voiceId?: string | null, available: VoiceInfo[] = ELEVENLABS_VOICES): string {
  const list = available.length > 0 ? available : ELEVENLABS_VOICES;
  const trimmed = voiceId?.trim();
  if (trimmed && list.some((v) => v.id === trimmed)) return trimmed;
  return list[0]?.id ?? DEFAULT_ELEVENLABS_VOICE;
}

export type ElevenLabsKeyState = "present" | "missing" | "unavailable";

export async function checkElevenLabsKeyState(): Promise<ElevenLabsKeyState> {
  const gen = keyCacheGeneration;
  try {
    const present = await getBrokerClient().call<boolean>("vault.hasSecret", { id: ELEVENLABS_SECRET_ID });
    if (gen === keyCacheGeneration) cachedKeyPresent = present;
    return present ? "present" : "missing";
  } catch {
    return "unavailable";
  }
}

export async function hasElevenLabsKey(): Promise<boolean> {
  return (await checkElevenLabsKeyState()) === "present";
}

export async function elevenLabsKeyHint(): Promise<string | undefined> {
  try {
    const hint = await getBrokerClient().call<string | null>("vault.hint", { id: ELEVENLABS_SECRET_ID }).catch(() => null);
    return hint ?? undefined;
  } catch {
    return undefined;
  }
}

const setupAttempts = new WeakMap<ReturnType<typeof user>, symbol>();

/** Voice and Podcast edit the same enrollment. Only the latest settings request may commit it. */
export function beginVoiceSettings(userId: string) {
  const state = user(userId);
  const token = Symbol();
  setupAttempts.set(state, token);
  return () => user(userId) === state && setupAttempts.get(state) === token;
}

export async function saveElevenLabsKey(key: string, enrollment?: string, userId = LOCAL_USER): Promise<void> {
  // Replacing the ElevenLabs key may point at a different account: persist clearing Voice
  // and all ElevenLabs-backed plugin disclosure trust BEFORE writing the new key to the vault
  // so a crash or failed state save can never leave the replacement key wearing prior trust.
  const state = user(userId);
  const clearTrust = { disclosurePolicy: undefined, disclosureTrustEnrollment: undefined };
  for (const pluginId of ELEVENLABS_DISCLOSURE_PLUGINS) {
    const bucket = state.pluginSettings[pluginId];
    if (bucket && (bucket.disclosurePolicy !== undefined || bucket.disclosureTrustEnrollment !== undefined)) {
      commitPluginSettings(userId, pluginId, clearTrust, clearTrust);
    }
  }
  if (state.settings.voice && (state.settings.voice.disclosurePolicy !== undefined || state.settings.voice.disclosureTrustEnrollment !== undefined)) {
    const { disclosurePolicy: _d, disclosureTrustEnrollment: _e, ...rest } = state.settings.voice;
    invalidatePendingSends(state.settings);
    commitPermission(state.settings, { voice: rest }, { voice: rest });
    emit(userId, { type: "settings", settings: state.settings });
  }
  await getBrokerClient().call("vault.setSecret", { id: ELEVENLABS_SECRET_ID, value: key, enrollment });
  setCachedKeyPresent(true);
  clearElevenLabsCache();
}

export async function verifyAndSaveVoiceKey(raw: string, current: () => boolean, preferredVoiceId?: string, userId = LOCAL_USER): Promise<ElevenLabsKeyCheckResult> {
  const enrollment = await getBrokerClient().call<string>("voice.beginKeySetup");
  const changed = { ok: false as const, problem: "Voice settings changed during verification. Open Settings and try again." };
  if (!current()) return changed;
  const checked = await checkElevenLabsVoiceKey(raw, preferredVoiceId);
  if (!checked.ok) return checked;
  if (!current()) return changed;
  await saveElevenLabsKey(checked.key, enrollment, userId);
  return current() ? checked : changed;
}

export async function deleteElevenLabsKey(userId = LOCAL_USER): Promise<void> {
  beginVoiceSettings(userId);
  const state = user(userId);
  setCachedKeyPresent(false);
  clearElevenLabsCache();
  await withdrawCredentialOwner({
    revokeRuntime: () => {
      const clearTrust = { disclosurePolicy: undefined, disclosureTrustEnrollment: undefined };
      const podcast = state.pluginSettings.podcast;
      if (podcast && (podcast.quality === "hyper" || podcast.disclosurePolicy === "trust" || podcast.disclosureTrustEnrollment !== undefined)) {
        const nextPodcast = {
          quality: "standard",
          ...clearTrust,
        };
        commitPluginSettings(userId, "podcast", nextPodcast, nextPodcast);
      }
      for (const pluginId of ELEVENLABS_DISCLOSURE_PLUGINS) {
        if (pluginId === "podcast") continue;
        const bucket = state.pluginSettings[pluginId];
        if (bucket && (bucket.disclosurePolicy === "trust" || bucket.disclosureTrustEnrollment !== undefined)) {
          commitPluginSettings(userId, pluginId, clearTrust, clearTrust);
        }
      }
      if (state.settings.voice && (state.settings.voice.ttsProvider === "elevenlabs" || state.settings.voice.disclosurePolicy === "trust" || state.settings.voice.disclosureTrustEnrollment !== undefined)) {
        const { disclosurePolicy: _d, disclosureTrustEnrollment: _e, ...rest } = state.settings.voice;
        const nextVoice = {
          ...rest,
          ...(rest.ttsProvider === "elevenlabs" ? { ttsProvider: LOCAL_SYNTHESIS ? "kokoro" as const : "none" as const } : {}),
        };
        invalidatePendingSends(state.settings);
        commitPermission(state.settings, { voice: nextVoice }, { voice: nextVoice });
      }
      emit(userId, { type: "settings", settings: state.settings });
    },
    eraseVault: async () => {
      await getBrokerClient().call("vault.deleteSecret", { id: ELEVENLABS_SECRET_ID });
    },
    cleanup: () => {
      setCachedKeyPresent(false);
      clearElevenLabsCache();
    },
  });
}

function sanitizeMessage(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 220) : undefined;
}

export async function readElevenLabsError(response: Response): Promise<ElevenLabsErrorInfo> {
  try {
    const body = (JSON.parse((await boundedBody(response, 64 * 1024)).toString("utf8"))) as {
      detail?: { code?: unknown; status?: unknown; type?: unknown; message?: unknown } | string;
      message?: unknown;
      error?: unknown;
    };
    const detail = body?.detail;
    if (typeof detail === "string") {
      return { message: sanitizeMessage(detail) };
    }
    const rawCode = detail?.code ?? detail?.status ?? detail?.type ?? (typeof body?.error === "string" ? body.error : undefined);
    const code =
      typeof rawCode === "string" && /^[a-zA-Z0-9_:-]{1,96}$/.test(rawCode.trim())
        ? rawCode.trim().toLowerCase()
        : undefined;
    const message = sanitizeMessage(detail?.message ?? body?.message);
    return { code, message };
  } catch {
    return {};
  }
}

function isMissingPermissions(err: ElevenLabsErrorInfo): boolean {
  if (err.code === "missing_permissions") return true;
  return Boolean(err.message && /missing\s+(the\s+)?permission|insufficient\s+permission/i.test(err.message));
}

function isGenericInvalidKeyMessage(message?: string): boolean {
  if (!message) return true;
  return /^(the\s+provided\s+)?(invalid\s+api\s+key|api\s+key\s+(is\s+)?invalid)\.?$/i.test(message.trim());
}

export function explainElevenLabsError(
  status: number,
  err: ElevenLabsErrorInfo,
  context: "verify-voices" | "verify-tts" | "speak" | "podcast" | "standup" | "music",
): string {
  if (isMissingPermissions(err)) {
    if (context === "music") {
      return "This ElevenLabs API key is missing the Music Generation permission. Edit the key in ElevenLabs and enable Music Generation (or turn off Restrict key).";
    }
    if (context === "podcast" || context === "standup" || context === "verify-tts" || context === "speak" || (err.message && /text[_ ]to[_ ]speech/i.test(err.message))) {
      return "This ElevenLabs API key is missing the Text to Speech permission. Edit the key in ElevenLabs and enable Text to Speech (or turn off Restrict key).";
    }
    return err.message
      ? `This ElevenLabs API key is missing a required permission: ${err.message}`
      : "This ElevenLabs API key does not have the required permissions. Enable Text to Speech in ElevenLabs.";
  }
  if (err.code === "detected_unusual_activity" || (err.message && /unusual activity/i.test(err.message))) {
    return "ElevenLabs blocked this request due to unusual activity on the account (common on free-tier accounts or VPNs).";
  }
  if (status === 402 || err.code === "quota_exceeded" || err.code === "payment_required") {
    if (context === "podcast") return "The ElevenLabs account has no credits left for this episode.";
    if (context === "standup") return "Your ElevenLabs account has no credits left for this standup comedy act.";
    if (context === "music") return "Your ElevenLabs account has no credits left to generate this song.";
    return "Your ElevenLabs account has no credits left for voice playback.";
  }
  if (err.code === "voice_not_found" || status === 404) {
    if (context === "podcast") return "ElevenLabs could not find the podcast voices on this account.";
    if (context === "standup") return "ElevenLabs could not find the selected comedian voice on this account.";
    if (context === "music") return "ElevenLabs Music is unavailable on this endpoint or account.";
    return "That ElevenLabs voice is not available on this account. Choose another voice in Settings → Voice.";
  }
  if (status === 401 || err.code === "invalid_api_key") {
    if (context === "podcast") {
      return "ElevenLabs did not accept the key. Check it under Settings → Voice or Skills → Podcast.";
    }
    if (context === "standup") {
      return "ElevenLabs did not accept the key. Check it under Settings → Voice or Skills & Plugins → Standup Comedy.";
    }
    if (context === "music") {
      return "ElevenLabs did not accept the key. Check it under Settings → Voice or Skills & Plugins → Music Generator.";
    }
    if (context === "speak") {
      return "ElevenLabs did not accept that API key. Check it under Settings → Voice.";
    }
    const detail = !isGenericInvalidKeyMessage(err.message) ? ` (${err.message})` : "";
    return `ElevenLabs rejected that API key${detail}. Copy the full key (starting with sk_) from ElevenLabs and make sure it is active.`;
  }
  if (status === 403) {
    if (context === "podcast") return "This ElevenLabs account may not use the voices or the model the podcast needs.";
    if (context === "standup") return "This ElevenLabs account may not use the voice or dialogue model needed for standup comedy.";
    if (context === "music") {
      return err.message
        ? `ElevenLabs Music requires a paid ElevenLabs plan and Music Generation access (${err.message}).`
        : "ElevenLabs Music requires a paid ElevenLabs plan (and an API key with Music Generation enabled).";
    }
    return err.message ?? "This ElevenLabs account does not allow that voice or audio format.";
  }
  if (status === 429) {
    return context === "podcast" || context === "standup" || context === "music"
      ? "ElevenLabs is asking to slow down. Try again in a minute."
      : "ElevenLabs is rate-limiting requests right now. Try again in a moment.";
  }
  if (status >= 500) {
    return "ElevenLabs had a temporary server error. Try again in a moment.";
  }
  return err.message && context !== "podcast" ? `ElevenLabs refused the request (${status}): ${err.message}` : `ElevenLabs refused the request (${status}).`;
}

const recordingEnrollment = new AsyncLocalStorage<string>();

export const elevenLabsEnrollment = () => getBrokerClient().call<string | null>("voice.credentialIdentity");
/** False also when the vault can't say. The text is then spoken on this computer. */
export const elevenLabsSpeechAllowed = () => getBrokerClient().call<boolean>("voice.speechAllowed").catch(() => false);

/** One shared credential, with a separate disclosure decision for each audio plugin. */
export function elevenLabsPluginDisclosure(pluginId: (typeof ELEVENLABS_DISCLOSURE_PLUGINS)[number]) {
  const enrollmentFor = (target?: string) => target?.startsWith("elevenlabs:") ? target.slice("elevenlabs:".length) : undefined;
  const hooks: PluginDisclosureHooks = {
    isTrusted: (state, reviewedTarget) => {
      const bucket = state.pluginSettings[pluginId];
      return (pluginId !== "podcast" || bucket?.quality === "hyper") &&
        isElevenLabsDisclosureTrusted(bucket, enrollmentFor(reviewedTarget));
    },
    applyTrust: async (userId, reviewedTarget, current) => {
      const state = user(userId);
      const bucket = state.pluginSettings[pluginId];
      const revision = extensionEnrollment(userId, pluginId);
      const setup = setupAttempts.get(state);
      const enrollment = enrollmentFor(reviewedTarget);
      // A key can change in the vault independently of runtime settings. Never
      // attach an old card's decision to whichever credential happens to be live.
      if (!enrollment || enrollment === "missing" || enrollment !== await elevenLabsEnrollment() || (current && !current()) ||
          user(userId) !== state || state.pluginSettings[pluginId] !== bucket ||
          extensionEnrollment(userId, pluginId) !== revision || setupAttempts.get(state) !== setup ||
          (pluginId === "podcast" && bucket?.quality !== "hyper")) {
        throw new Error("The ElevenLabs account or recording settings changed.");
      }
      if (isElevenLabsDisclosureTrusted(bucket, enrollment)) return;
      commitPluginSettings(userId, pluginId, { disclosurePolicy: "trust", disclosureTrustEnrollment: enrollment });
      emit(userId, { type: "settings", settings: state.settings });
    },
  };
  return {
    hooks,
    enrollmentFor,
    targetIdentity: async () => "elevenlabs:" + (await elevenLabsEnrollment() ?? "missing"),
    card: () => ({
      kind: "share" as const,
      app: pluginId,
      noAlways: false,
      disclosureTrustTarget: { kind: "plugin" as const, pluginId, label: "ElevenLabs" },
    }),
  };
}

/** True only when `disclosurePolicy: "trust"` is bound to the exact active ElevenLabs vault generation. */
export function isElevenLabsDisclosureTrusted(
  entry: { disclosurePolicy?: unknown; disclosureTrustEnrollment?: unknown } | undefined,
  liveEnrollment: string | null | undefined,
): boolean {
  return Boolean(
    entry?.disclosurePolicy === "trust" &&
    typeof entry.disclosureTrustEnrollment === "string" &&
    entry.disclosureTrustEnrollment.length > 0 &&
    typeof liveEnrollment === "string" &&
    liveEnrollment.length > 0 &&
    liveEnrollment !== "missing" &&
    entry.disclosureTrustEnrollment === liveEnrollment,
  );
}

export function withElevenLabsEnrollment<T>(enrollment: string, work: () => Promise<T>) {
  return recordingEnrollment.run(enrollment, work);
}

export async function fetchElevenLabs(
  path: string,
  key: string | undefined,
  init: RequestInit,
  signal?: AbortSignal,
  timeoutMs = TIMEOUT_MS,
): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const headersObj: Record<string, string> = {};
    if (init.headers) {
      if (init.headers instanceof Headers) init.headers.forEach((v, k) => (headersObj[k] = v));
      else if (Array.isArray(init.headers)) for (const [k, v] of init.headers) headersObj[k] = v;
      else Object.assign(headersObj, init.headers);
    }
    const res = await getBrokerClient().call<{ status: number; ok: boolean; contentType: string; retryAfter?: string; bodyB64: string }>(
      "http.elevenlabs",
      {
        path,
        method: init.method ?? "GET",
        headers: headersObj,
        body: typeof init.body === "string" ? init.body : undefined,
        timeoutMs,
        enrollment: recordingEnrollment.getStore(),
        ...(key ? { apiKeyOverride: key } : {}),
      },
      { signal: combined },
    );
    const buf = Buffer.from(res.bodyB64, "base64");
    return new Response(buf, {
      status: res.status,
      headers: { ...(res.contentType && { "Content-Type": res.contentType }), ...(res.retryAfter && { "Retry-After": res.retryAfter }) },
    });
  } catch (err) {
    if (signal?.aborted) throw new Error("Voice playback stopped.");
    throw new Error("ElevenLabs could not be reached. Check your internet connection.", { cause: err });
  }
}

interface RawElevenLabsVoice {
  voice_id?: unknown;
  name?: unknown;
  category?: unknown;
  labels?: Record<string, unknown>;
}

function parseAccountVoices(body: unknown): VoiceInfo[] {
  const raw = (body as { voices?: unknown })?.voices;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const parsed: Array<{ voice: VoiceInfo; rank: number }> = [];
  for (const item of raw as RawElevenLabsVoice[]) {
    const id = typeof item?.voice_id === "string" ? item.voice_id.trim() : "";
    const baseName = typeof item?.name === "string" ? item.name.trim() : "";
    if (!id || !baseName || !VALID_VOICE_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const labels = item?.labels && typeof item.labels === "object" ? item.labels : undefined;
    const desc =
      typeof labels?.description === "string" && labels.description.trim()
        ? labels.description.trim()
        : typeof labels?.descriptive === "string" && labels.descriptive.trim()
          ? labels.descriptive.trim()
          : typeof labels?.accent === "string" && labels.accent.trim()
            ? labels.accent.trim()
            : "";
    const label = desc && !baseName.toLowerCase().includes(desc.toLowerCase()) ? `${baseName} (${desc})` : baseName;
    const category = typeof item?.category === "string" ? item.category.toLowerCase() : "";
    const rank = category === "cloned" || category === "generated" || category === "professional" ? 0 : category === "premade" ? 1 : 2;
    parsed.push({ voice: { id, name: label }, rank });
  }
  parsed.sort((a, b) => a.rank - b.rank);
  return parsed.slice(0, 40).map((entry) => entry.voice);
}

/**
 * Returns the account's live ElevenLabs voices when `voices_read` is permitted on the key,
 * falling back cleanly to the built-in voice list for TTS-only scoped keys or offline reads.
 */
export async function getAvailableElevenLabsVoices(key?: string, signal?: AbortSignal): Promise<VoiceInfo[]> {
  const enrollment = key ? undefined : (recordingEnrollment.getStore() ?? await elevenLabsEnrollment().catch(() => null));
  if (!key && !enrollment) return ELEVENLABS_VOICES;
  const keyHash = key ? fingerprintKey(key) : enrollment!;
  const now = Date.now();
  if (cachedVoices && cachedVoices.keyHash === keyHash && now - cachedVoices.fetchedAt < VOICE_CACHE_TTL_MS) {
    return cachedVoices.voices && cachedVoices.voices.length > 0 ? cachedVoices.voices : ELEVENLABS_VOICES;
  }
  const epoch = cacheEpoch;
  try {
    const res = await fetchElevenLabs("/voices", key, {
      method: "GET",
      headers: { Accept: "application/json" },
    }, signal);
    if (res.ok) {
      const body = await boundedBody(res, MAX_STANDARD_BODY_BYTES).then(b => JSON.parse(b.toString("utf8"))).catch(() => null);
      const voices = parseAccountVoices(body);
      if (epoch === cacheEpoch) {
        cachedVoices = { keyHash, voices: voices.length > 0 ? voices : null, fetchedAt: Date.now() };
      }
      return voices.length > 0 ? voices : ELEVENLABS_VOICES;
    }
    const err = await readElevenLabsError(res);
    if ((res.status === 401 || res.status === 403) && isMissingPermissions(err)) {
      // Scoped TTS-only key: cache null so we don't repeatedly hit /voices on every settings load.
      if (epoch === cacheEpoch) {
        cachedVoices = { keyHash, voices: null, fetchedAt: Date.now() };
      }
    }
  } catch {
    // Offline or transient failure: fall back to curated list without poisoning cache.
  }
  return ELEVENLABS_VOICES;
}

export type ElevenLabsKeyCheckResult =
  | { ok: true; key: string; verifiedVoiceId?: string; voices?: VoiceInfo[] }
  | { ok: false; problem: string };

/**
 * Verifies an ElevenLabs API key against ElevenLabs:
 * 1. Tries `GET /v1/voices` first (0 credits, discovers the account's real voices so new accounts
 *    without legacy premade voice IDs work seamlessly).
 * 2. If the key is scope-restricted and lacks `voices_read` (`401/403 missing_permissions`),
 *    automatically falls back to verifying directly against `POST /v1/text-to-speech/{voice}`
 *    so keys scoped strictly to Text to Speech are accepted without error.
 */
export async function checkElevenLabsVoiceKey(rawKey: string, preferredVoiceId?: string): Promise<ElevenLabsKeyCheckResult> {
  const key = normalizeElevenLabsKey(rawKey);
  if (!/^[\x21-\x7e]{16,512}$/.test(key)) {
    return { ok: false, problem: "That does not look like an ElevenLabs API key. Copy the full key (starting with sk_) from ElevenLabs." };
  }

  try {
    // Step 1: Zero-credit account voice lookup (works for unrestricted keys and keys with voices_read).
    const voicesRes = await fetchElevenLabs("/voices", key, {
      method: "GET",
      headers: { Accept: "application/json" },
    });

    if (voicesRes.ok) {
      const body = await boundedBody(voicesRes, MAX_STANDARD_BODY_BYTES).then(b => JSON.parse(b.toString("utf8"))).catch(() => null);
      const voices = parseAccountVoices(body);
      const verifiedVoiceId =
        voices.length > 0
          ? resolveElevenLabsVoiceId(preferredVoiceId, voices)
          : resolveElevenLabsVoiceId(preferredVoiceId, ELEVENLABS_VOICES);
      return { ok: true, key, verifiedVoiceId, voices: voices.length > 0 ? voices : undefined };
    }

    const voicesErr = await readElevenLabsError(voicesRes);
    const shouldVerifyTtsDirectly =
      ((voicesRes.status === 401 || voicesRes.status === 403) && isMissingPermissions(voicesErr)) ||
      voicesRes.status === 404 ||
      voicesRes.status === 405;

    if (!shouldVerifyTtsDirectly) {
      console.warn(`[voice] elevenlabs key check failed on GET /voices: status=${voicesRes.status} code=${voicesErr.code ?? "none"}`);
      return { ok: false, problem: explainElevenLabsError(voicesRes.status, voicesErr, "verify-voices") };
    }

    // Step 2: Scoped key without `voices_read` — verify directly against the TTS endpoint we actually use.
    const candidates = [
      ...(isValidElevenLabsVoiceId(preferredVoiceId) ? [preferredVoiceId.trim()] : []),
      ...TTS_VERIFY_CANDIDATES,
    ].filter((id, i, arr) => arr.indexOf(id) === i);

    let lastVoiceMissing = false;
    for (const candidateId of candidates) {
      const ttsRes = await fetchElevenLabs(
        `/text-to-speech/${encodeURIComponent(candidateId)}?output_format=mp3_44100_128`,
        key,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "audio/mpeg" },
          body: JSON.stringify({ text: ".", model_id: ELEVENLABS_VOICE_MODEL }),
        },
      );
      if (ttsRes.ok) {
        await ttsRes.body?.cancel().catch(() => undefined);
        return { ok: true, key, verifiedVoiceId: candidateId };
      }

      const ttsErr = await readElevenLabsError(ttsRes);
      const voiceMissing =
        ttsRes.status === 404 ||
        ttsErr.code === "voice_not_found" ||
        (ttsRes.status === 400 && Boolean(ttsErr.message && /voice/i.test(ttsErr.message)));
      if (voiceMissing) {
        lastVoiceMissing = true;
        continue;
      }

      console.warn(`[voice] elevenlabs key check failed on POST /text-to-speech: status=${ttsRes.status} code=${ttsErr.code ?? "none"}`);
      return { ok: false, problem: explainElevenLabsError(ttsRes.status, ttsErr, "verify-tts") };
    }

    if (lastVoiceMissing) {
      return {
        ok: false,
        problem:
          "Your ElevenLabs API key was accepted, but none of the default voices were found on this account. Enable Voices (read) on the key in ElevenLabs so Unswitch can load your account's voices.",
      };
    }

    return { ok: false, problem: explainElevenLabsError(voicesRes.status, voicesErr, "verify-voices") };
  } catch (err) {
    return { ok: false, problem: err instanceof Error ? err.message : "ElevenLabs could not be reached." };
  }
}

export interface ElevenLabsAudioStream {
  stream: ReadableStream<Uint8Array>;
  contentType: "audio/pcm" | "audio/mpeg";
  sampleRate?: number;
}

/**
 * Streams synthesized speech live from ElevenLabs v4 Turbo (`eleven_v4_turbo`).
 * Prefers raw S16LE 24 kHz PCM (`pcm_24000`) for low-latency chunk-by-chunk playback via Web Audio,
 * automatically falling back to `mp3_44100_128` if an account tier rejects PCM.
 */
async function streamViaBroker(
  path: string,
  headers: Record<string, string>,
  body: string,
  key: string | undefined,
  signal?: AbortSignal,
): Promise<{ ok: true; stream: ReadableStream<Uint8Array> } | { ok: false; response: Response }> {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let started = false;
  let resolveStart!: (res: { ok: true; stream: ReadableStream<Uint8Array> } | { ok: false; response: Response }) => void;
  let rejectStart!: (err: unknown) => void;
  const startPromise = new Promise<{ ok: true; stream: ReadableStream<Uint8Array> } | { ok: false; response: Response }>((res, rej) => {
    resolveStart = res;
    rejectStart = rej;
  });

  const cancelAbort = new AbortController();
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, cancelAbort.signal, timeout]) : AbortSignal.any([cancelAbort.signal, timeout]);

  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
    cancel() {
      cancelAbort.abort();
    },
  });

  const enrollment = recordingEnrollment.getStore();
  const callPromise = getBrokerClient().call<{ status: number; ok: boolean; contentType?: string; retryAfter?: string; bodyB64?: string }>(
    "http.elevenlabs",
    {
      path,
      method: "POST",
      headers,
      body,
      stream: true,
      timeoutMs: TIMEOUT_MS,
      ...(key ? { apiKeyOverride: key } : {}),
      ...(enrollment ? { enrollment } : {}),
    },
    {
      signal: combined,
      onEvent: (ev) => {
        const frame = ev as { kind?: string; b64?: string };
        if (frame?.kind === "meta" && !started) {
          started = true;
          resolveStart({ ok: true, stream });
        } else if (frame?.kind === "chunk" && typeof frame.b64 === "string" && controller) {
          try {
            controller.enqueue(new Uint8Array(Buffer.from(frame.b64, "base64")));
          } catch {
            // Consumer cancelled.
          }
        }
      },
    },
  );

  callPromise.then(
    (res) => {
      if (started) {
        try {
          controller?.close();
        } catch {
          // Ignore.
        }
      } else {
        const buf = res.bodyB64 ? Buffer.from(res.bodyB64, "base64") : Buffer.alloc(0);
        resolveStart({
          ok: false,
          response: new Response(buf, {
            status: res.status,
            headers: { ...(res.contentType && { "Content-Type": res.contentType }), ...(res.retryAfter && { "Retry-After": res.retryAfter }) },
          }),
        });
      }
    },
    (err) => {
      const mapped = signal?.aborted
        ? new Error("Voice playback stopped.")
        : new Error("ElevenLabs could not be reached. Check your internet connection.", { cause: err });
      if (!started) rejectStart(mapped);
      else {
        try {
          controller?.error(mapped);
        } catch {
          // Ignore.
        }
      }
    },
  );

  return startPromise;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return abortableDelay(ms, signal, () => new Error("Voice playback stopped."));
}

export async function streamElevenLabsSpeech(
  text: string,
  voiceId: string,
  key?: string,
  signal?: AbortSignal,
  authorize?: () => void,
): Promise<ElevenLabsAudioStream> {
  const resolvedVoice = isValidElevenLabsVoiceId(voiceId) ? voiceId.trim() : DEFAULT_ELEVENLABS_VOICE;
  const body = JSON.stringify({
    text,
    model_id: ELEVENLABS_VOICE_MODEL,
    voice_settings: { stability: 0.5, similarity_boost: 0.75 },
  });

  const tryFormat = (fmt: "pcm_24000" | "mp3_44100_128") => {
    const stream = () => streamViaBroker(
      `/text-to-speech/${encodeURIComponent(resolvedVoice)}/stream?output_format=${fmt}`,
      {
        "Content-Type": "application/json",
        Accept: fmt === "pcm_24000" ? "application/octet-stream" : "audio/mpeg",
      },
      body,
      key,
      signal,
    );
    return authorize ? withProviderDispatch(authorize, signal, stream) : stream();
  };

  let format: "pcm_24000" | "mp3_44100_128" = "pcm_24000";
  let res = await tryFormat("pcm_24000");
  if (!res.ok && (res.response.status === 403 || res.response.status === 400)) {
    format = "mp3_44100_128";
    res = await tryFormat(format);
  }
  if (!res.ok && res.response.status === 429 && !signal?.aborted) {
    const rawRetry = Number(res.response.headers.get("retry-after"));
    const waitMs = Number.isFinite(rawRetry) && rawRetry > 0 ? Math.min(1500, rawRetry * 1000) : 400;
    await sleepAbortable(waitMs, signal);
    res = await tryFormat(format);
  }
  if (!res.ok) {
    const err = await readElevenLabsError(res.response);
    throw new Error(explainElevenLabsError(res.response.status, err, "speak"));
  }
  return format === "pcm_24000"
    ? { stream: res.stream, contentType: "audio/pcm", sampleRate: ELEVENLABS_PCM_SAMPLE_RATE }
    : { stream: res.stream, contentType: "audio/mpeg" };
}
