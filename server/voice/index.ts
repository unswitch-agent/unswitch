import { withChatDispatch } from "../broker/client.ts";
import { message } from "../../shared/messages.ts";
import { commitPermission } from "../store/permission-commit.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { chatDisclosureEvidence } from "../disclosure/model-transfer.ts";
import { detailsNotice, toSpokenSentences } from "../../shared/voice-speech.ts";
import { assessDisclosure } from "../disclosure/policy.ts";
import { DISCLOSURE_POLICIES, type DisclosurePolicy } from "../../shared/types.ts";
import { verifiedBody } from "../security/gate.ts";
import { Hono } from "hono";
import {
  VOICE_MAX_BYTES,
  VOICE_MAX_SECONDS,
  VOICE_MAX_SPEAK_CHARS,
  VOICE_SAMPLE_RATE,
  voicePreviewText,
  SPEECH_LANGUAGES,
  type VoiceLocalFallbackReason,
  type VoiceSettingsStatus,
  type VoiceStatus,
  type VoiceTtsProvider,
} from "../../shared/voice.ts";
import { readBoundedStream } from "../connectors/bounded-http.ts";
import { publishExtensions } from "../core/plugins.ts";
import { normalizeLocale } from "../../shared/brand.ts";
import { parseJsonObject, plainError } from "../routes/validation.ts";
import { emit, findChat, LOCAL_USER, user } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import {
  verifyAndSaveVoiceKey,
  checkElevenLabsKeyState,
  DEFAULT_ELEVENLABS_VOICE,
  deleteElevenLabsKey,
  ELEVENLABS_VOICES,
  elevenLabsEnrollment,
  elevenLabsKeyHint,
  elevenLabsSpeechAllowed,
  getAvailableElevenLabsVoices,
  hasElevenLabsKey,
  isElevenLabsDisclosureTrusted,
  isValidElevenLabsVoiceId,
  resolveElevenLabsVoiceId,
  beginVoiceSettings,
  streamElevenLabsSpeech,
  withElevenLabsEnrollment,
} from "./elevenlabs.ts";
import { LOCAL_SYNTHESIS } from "./config.mjs";
import { hasSynthesisReady, hasWhisperOnDisk, localeOfVoice, prepareVoice, speak, transcribe, voiceStatus } from "./engine.ts";
import { isOwnPhrase } from "./own-phrases.ts";
import { decodePcm16, decodeWav, encodeWav, resample } from "./wav.ts";

const uid = LOCAL_USER;
/** How often one sentence is checked while the chat keeps reading new things. */
const MAX_CHECKS = 3;
const localProvider: VoiceTtsProvider = LOCAL_SYNTHESIS ? "kokoro" : "none";
const activeLocale = () => user(uid).settings.locale;

async function effectiveTtsProvider(): Promise<{
  provider: VoiceTtsProvider;
  voiceId: string;
  voices: typeof ELEVENLABS_VOICES;
  fallbackReason?: VoiceLocalFallbackReason;
}> {
  const pref = user(uid).settings.voice;
  if (pref?.ttsProvider === "elevenlabs") {
    const keyState = await checkElevenLabsKeyState();
    if (keyState === "present" && user(uid).settings.voice?.ttsProvider === "elevenlabs") {
      const voices = await getAvailableElevenLabsVoices();
      const voiceId = resolveElevenLabsVoiceId(pref?.elevenLabsVoiceId, voices);
      return { provider: "elevenlabs", voiceId, voices };
    }
    if (keyState === "unavailable" && user(uid).settings.voice?.ttsProvider === "elevenlabs") {
      return {
        provider: localProvider,
        voiceId: resolveElevenLabsVoiceId(pref?.elevenLabsVoiceId),
        voices: ELEVENLABS_VOICES,
        fallbackReason: "key-unavailable",
      };
    }
  }
  return { provider: pref?.ttsProvider === "none" ? "none" : localProvider, voiceId: resolveElevenLabsVoiceId(pref?.elevenLabsVoiceId), voices: ELEVENLABS_VOICES };
}

/** Voice mode can listen for and speak another language than the interface shows. */
const askedLocale = (asked?: string) => asked ? normalizeLocale(asked) : activeLocale();

async function buildVoiceStatus(locale: string): Promise<VoiceStatus> {
  const active = await effectiveTtsProvider();
  const base = voiceStatus(locale, { requireSynthesis: active.provider === "kokoro" });
  if (active.provider === "elevenlabs") {
    const whisperReady = hasWhisperOnDisk();
    return {
      ...base,
      downloaded: whisperReady,
      stage: base.stage === "not-downloaded" && whisperReady ? "idle" : base.stage,
      provider: "elevenlabs",
      streaming: true,
      voices: active.voices,
      voice: active.voiceId,
    };
  }
  const status = active.provider === "none" ? { ...base, provider: "none" as const, streaming: false } : base;
  return active.fallbackReason ? { ...status, fallbackReason: active.fallbackReason } : status;
}

export async function getVoiceSettingsStatus(): Promise<VoiceSettingsStatus> {
  const locale = activeLocale();
  const local = voiceStatus(locale, { requireSynthesis: true });
  const connected = await hasElevenLabsKey();
  const enrollment = connected ? await elevenLabsEnrollment().catch(() => null) : null;
  const pref = user(uid).settings.voice;
  const provider: VoiceTtsProvider = connected && pref?.ttsProvider === "elevenlabs" ? "elevenlabs" : pref?.ttsProvider === "none" ? "none" : localProvider;
  const voices = connected ? await getAvailableElevenLabsVoices() : ELEVENLABS_VOICES;
  return {
    provider,
    elevenLabs: {
      connected,
      keyHint: connected ? await elevenLabsKeyHint() : undefined,
      voiceId: resolveElevenLabsVoiceId(pref?.elevenLabsVoiceId, voices),
      voices,
      disclosurePolicy: isElevenLabsDisclosureTrusted(pref, enrollment) ? "trust" : "ask",
    },
    local: {
      available: LOCAL_SYNTHESIS,
      downloaded: LOCAL_SYNTHESIS && local.downloaded,
      ready: LOCAL_SYNTHESIS && local.ready,
      terms: local.terms,
      voices: local.voices,
    },
  };
}

/**
 * Voice endpoints, mounted by the runtime at /api/voice.
 *
 *   GET    /status          engine state, active TTS provider (local or ElevenLabs), and voices; ?locale= for another language than the interface's
 *   POST   /prepare         download (first time) and load local models, also with ?locale=; returns at once, poll /status
 *   GET    /settings        TTS provider selection & ElevenLabs key status (shared with Podcast)
 *   PUT    /settings        save TTS provider, ElevenLabs voice, and optional API key
 *   DELETE /elevenlabs-key  remove saved ElevenLabs API key and fall back to the local voice
 *   POST   /transcribe      audio in (WAV/PCM), { text } out (local); ?answer=1 for the answer to a card
 *   POST   /speak           { text, voice?, provider? } in, audio/wav (local) or streamed audio/pcm|audio/mpeg (ElevenLabs) out
 */
export const voiceRoutes = new Hono();

voiceRoutes.get("/status", async (c) => c.json(await buildVoiceStatus(askedLocale(c.req.query("locale")))));

voiceRoutes.post("/prepare", async (c) => {
  const active = await effectiveTtsProvider();
  const locale = askedLocale(c.req.query("locale"));
  void prepareVoice({ synthesis: active.provider === "kokoro", locale });
  return c.json(await buildVoiceStatus(locale));
});

voiceRoutes.get("/settings", async (c) => c.json(await getVoiceSettingsStatus()));

voiceRoutes.put("/settings", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const provider: VoiceTtsProvider | null =
    body.provider === "none" ? "none" : body.provider === localProvider ? localProvider : body.provider === "elevenlabs" ? "elevenlabs" : null;
  if (!provider) return c.json({ error: "That playback option is unavailable in this installation." }, 400);

  const state = user(uid);
  const current = beginVoiceSettings(uid);
  const changed = () => c.json({ error: "Voice settings changed during verification. Open Settings and try again." }, 409);
  const requestedVoiceId =
    typeof body.voiceId === "string" && isValidElevenLabsVoiceId(body.voiceId) ? body.voiceId.trim() : undefined;
  let requestedDisclosure: DisclosurePolicy | undefined;
  if (body.disclosurePolicy !== undefined) {
    if (typeof body.disclosurePolicy !== "string" || !DISCLOSURE_POLICIES.includes(body.disclosurePolicy as DisclosurePolicy)) {
      return c.json({ error: message(state.settings.locale, "approval.voiceCheck") }, 400);
    }
    requestedDisclosure = body.disclosurePolicy as DisclosurePolicy;
  }

  const newKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  let verifiedVoiceId: string | undefined;
  let availableVoices = ELEVENLABS_VOICES;
  if (newKey) {
    const check = await verifyAndSaveVoiceKey(newKey, current, requestedVoiceId ?? state.settings.voice?.elevenLabsVoiceId, uid);
    if (!check.ok) return c.json({ error: check.problem }, 400);
    if (!current()) return changed();
    publishExtensions(uid);
    verifiedVoiceId = check.verifiedVoiceId;
    if (check.voices && check.voices.length > 0) availableVoices = check.voices;
  } else if (provider === "elevenlabs") {
    if (!(await hasElevenLabsKey())) {
      return c.json({ error: "Add your ElevenLabs API key first." }, 400);
    }
    availableVoices = await getAvailableElevenLabsVoices();
  }

  const liveEnrollment = await elevenLabsEnrollment().catch(() => null);
  const priorTrusted = isElevenLabsDisclosureTrusted(state.settings.voice, liveEnrollment);
  const priorDisclosure: DisclosurePolicy = priorTrusted ? "trust" : "ask";
  const nextDisclosure: DisclosurePolicy = newKey
    ? (requestedDisclosure ?? "ask")
    : (requestedDisclosure ?? priorDisclosure);
  if (nextDisclosure === "trust" && !liveEnrollment) {
    return c.json({ error: "Add your ElevenLabs API key first." }, 400);
  }

  const voiceId = resolveElevenLabsVoiceId(
    verifiedVoiceId ?? requestedVoiceId ?? state.settings.voice?.elevenLabsVoiceId ?? DEFAULT_ELEVENLABS_VOICE,
    availableVoices,
  );

  if (!current()) return changed();
  const voice = {
    ttsProvider: provider,
    elevenLabsVoiceId: voiceId,
    ...(nextDisclosure === "trust" && liveEnrollment
      ? { disclosurePolicy: "trust" as const, disclosureTrustEnrollment: liveEnrollment }
      : {}),
  };
  const restrictiveProvider = provider === "elevenlabs" ? (state.settings.voice?.ttsProvider ?? localProvider) : provider;
  const restrictiveDisclosure: DisclosurePolicy = nextDisclosure === "trust" && !priorTrusted ? "ask" : nextDisclosure;
  const restrictiveVoice = {
    ttsProvider: restrictiveProvider,
    elevenLabsVoiceId: voiceId,
    ...(restrictiveDisclosure === "trust" && state.settings.voice?.disclosureTrustEnrollment
      ? { disclosurePolicy: "trust" as const, disclosureTrustEnrollment: state.settings.voice.disclosureTrustEnrollment }
      : {}),
  };
  invalidatePendingSends(state.settings);
  commitPermission(state.settings, { voice }, { voice: restrictiveVoice });
  emit(uid, { type: "settings", settings: state.settings });

  return c.json({ ok: true, status: await getVoiceSettingsStatus() });
});

voiceRoutes.delete("/elevenlabs-key", async (c) => {
  await deleteElevenLabsKey(uid);
  publishExtensions(uid);
  return c.json(await getVoiceSettingsStatus());
});

/**
 * True when the local Whisper model (and, when `requireSynthesis` is true, the voice for this language) is loaded.
 * If bundled or already on disk but unloaded to free memory, this reloads them offline (~2s).
 */
async function ensureLocalReady(requireSynthesis: boolean, locale?: string | null): Promise<boolean> {
  const status = voiceStatus(locale, { requireSynthesis, listening: !requireSynthesis });
  if (status.ready && (!requireSynthesis || hasSynthesisReady(locale))) return true;
  if (status.stage === "error") return false;
  if (requireSynthesis ? !status.downloaded : !hasWhisperOnDisk()) return false;
  await prepareVoice({ synthesis: requireSynthesis, locale, listening: !requireSynthesis });
  return voiceStatus(locale, { requireSynthesis, listening: !requireSynthesis }).ready && (!requireSynthesis || hasSynthesisReady(locale));
}

let transcribing = 0;
voiceRoutes.use("/transcribe", async (c, next) => {
  if (transcribing >= 2) return c.json({ error: "Another recording is in progress." }, 429);
  transcribing++;
  try { await next(); } finally { transcribing--; }
});
voiceRoutes.post("/transcribe", async (c) => {
  const declared = Number(c.req.header("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > VOICE_MAX_BYTES) return c.json({ error: `That recording is too long. Keep it under ${VOICE_MAX_SECONDS} seconds.` }, 413);
  const bytes = await readBoundedStream(c.req.raw.body, VOICE_MAX_BYTES);
  if (!bytes) return c.json({ error: `That recording is too long. Keep it under ${VOICE_MAX_SECONDS} seconds.` }, 413);
  if (!verifiedBody(c, bytes)) return c.json({ error: "The authenticated request body changed." }, 401);
  if (!(await ensureLocalReady(false, activeLocale()))) return c.json({ error: "Voice is still getting ready. Try again in a moment." }, 409);
  if (bytes.byteLength < 64) return c.json({ text: "" });

  let audio;
  try {
    const type = (c.req.header("content-type") ?? "").toLowerCase();
    const isWav = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
    audio = isWav || type.includes("wav") ? decodeWav(bytes) : decodePcm16(bytes, Number(c.req.header("x-sample-rate")) || VOICE_SAMPLE_RATE);
  } catch (err) {
    return c.json({ error: plainError(err, "That recording could not be read.") }, 400);
  }
  if (audio.samples.length / audio.sampleRate > VOICE_MAX_SECONDS + 1) {
    return c.json({ error: `That recording is too long. Keep it under ${VOICE_MAX_SECONDS} seconds.` }, 413);
  }

  try {
    const language = c.req.query("language");
    if (language !== undefined && language !== "auto" && !SPEECH_LANGUAGES.includes(language)) return c.json({ error: "Unsupported speech language." }, 400);
    const result = await transcribe(resample(audio.samples, audio.sampleRate, VOICE_SAMPLE_RATE), c.req.raw.signal, activeLocale(), language, c.req.query("answer") === "1");
    return c.json(result);
  } catch (err) {
    console.warn("[voice] transcribe failed:", scrubLogMessage(err));
    return c.json({ error: "That could not be turned into text. Try saying it again." }, 500);
  }
});

voiceRoutes.post("/speak", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const text = typeof body.text === "string" ? body.text.replace(/\s+/g, " ").trim() : "";
  if (!text) return c.json({ error: "There is nothing to say." }, 400);
  if (text.length > VOICE_MAX_SPEAK_CHARS) return c.json({ error: "That is too much to say at once. Send a sentence or two." }, 413);

  const state = user(uid);
  const playbackChoice = state.settings.voice;
  const cloudPlaybackCurrent = () => playbackChoice?.ttsProvider === "elevenlabs" && user(uid).settings.voice === playbackChoice;
  const active = body.provider === "kokoro"
    ? { provider: playbackChoice?.ttsProvider === "none" ? "none" as const : localProvider, voiceId: "" }
    : await effectiveTtsProvider();
  const requestedProvider: VoiceTtsProvider =
    body.provider === "kokoro" || body.provider === "elevenlabs" || body.provider === "none" ? body.provider : active.provider;
  if (active.provider === "none" || requestedProvider === "none" || (requestedProvider === "kokoro" && !LOCAL_SYNTHESIS)) {
    return c.json({ error: "Speech playback is off. Replies are shown as text." }, 409);
  }

  if (requestedProvider === "elevenlabs") {
    if (active.provider !== "elevenlabs" || !cloudPlaybackCurrent()) {
      if (cloudPlaybackCurrent() && "fallbackReason" in active && active.fallbackReason === "key-unavailable") {
        return new Response(null, {
          status: 204,
          headers: {
            "X-Voice-Provider": "device",
            "X-Voice-Fallback-Reason": "key-unavailable",
            "Cache-Control": "no-store",
          },
        });
      }
      return c.json({ error: "The speech provider changed. Refresh voice settings before continuing." }, 409);
    }
    let enrollment: string | null;
    try {
      enrollment = await elevenLabsEnrollment();
    } catch {
      return new Response(null, {
        status: 204,
        headers: {
          "X-Voice-Provider": "device",
          "X-Voice-Fallback-Reason": "key-unavailable",
          "Cache-Control": "no-store",
        },
      });
    }
    if (!enrollment) {
      return c.json({ error: "Add your ElevenLabs API key first." }, 409);
    }
    const trustedPlayback = isElevenLabsDisclosureTrusted(playbackChoice, enrollment);
    const chat = typeof body.chatId === "string" ? findChat(state, body.chatId) : undefined;
    let evidence = chatDisclosureEvidence(state, chat, true);
    const fixed = body.chatId === undefined && body.messageId === undefined;
    const preview = body.preview === true && fixed;
    const ownPhrase = body.ownPhrase === true && fixed && !preview;
    const hasMessageTarget = typeof body.chatId === "string" && body.chatId.length > 0;
    const localPlayback = (reason?: VoiceLocalFallbackReason, detail?: string) => {
      if (!preview && hasMessageTarget) {
        console.info("[voice] elevenlabs -> local fallback:", detail ?? reason ?? "local");
      }
      return new Response(null, {
        status: 204,
        headers: {
          "X-Voice-Provider": "device",
          ...(reason ? { "X-Voice-Fallback-Reason": reason } : {}),
          "Cache-Control": "no-store",
        },
      });
    };
    type RejectReason = "preview" | "own-phrase" | "waiting" | "evidence" | "sentence-mismatch";
    const replyRejectionReason = (): RejectReason | null => {
      if (preview) return text === voicePreviewText(activeLocale()) ? null : "preview";
      if (ownPhrase) return isOwnPhrase(text, activeLocale()) ? null : "own-phrase";
      if (!chat || chat.waiting) return "waiting";
      // Always trust leaves out every comparison with what the chat has read, so it doesn't matter here whether all of that is known.
      if (!trustedPlayback && !evidence.allowed()) return "evidence";
      const message = state.messages[chat.id]?.find(m => m.id === body.messageId && m.role === "assistant");
      // Delegated replies can only be relayed through Live's per-session answer grant.
      if (message?.liveDelegation) return "evidence";
      if (!message?.parts) return "sentence-mismatch";
      const markdown = message.parts.filter(part => part.type === "text").map(part => part.text).join("\n\n");
      const closed = message.parts.at(-1)?.type !== "text";
      const final = message.status !== "streaming";
      const spoken = toSpokenSentences(markdown + (closed ? "\n\n" : ""), final, state.settings.locale);
      if (spoken.sentences.includes(text)) return null;
      const hasDetails = spoken.skipped || message.parts.some(part => part.type === "artifact" || part.type === "link");
      return final && hasDetails && text === detailsNotice(state.settings.locale) ? null : "sentence-mismatch";
    };
    const fallbackReasonForReject = (reject: RejectReason): VoiceLocalFallbackReason | undefined => {
      if (reject === "evidence") return "privacy";
      return preview || hasMessageTarget ? "unverified-reply" : undefined;
    };
    const voiceId = resolveElevenLabsVoiceId(typeof body.voice === "string" ? body.voice : active.voiceId, active.voices);
    // The app's own phrase never makes the vault ask. It can be a question itself, and would have to wait behind the other one.
    if (ownPhrase && (replyRejectionReason() || !(await elevenLabsSpeechAllowed()))) return localPlayback();
    for (let checks = 1; ; checks++) {
      evidence = chatDisclosureEvidence(state, chat, true);
      // While a reply is spoken, its turn goes on reading. The sentence is then checked again with that included, and isn't sent before.
      const readMeanwhile = (reject: RejectReason | null) => reject === "evidence" && checks < MAX_CHECKS && chatDisclosureEvidence(state, chat, true).allowed();
      const initialReject = replyRejectionReason();
      if (initialReject) return localPlayback(fallbackReasonForReject(initialReject), initialReject);
      const risk = preview || ownPhrase
        ? "low"
        : await assessDisclosure(
            { operation: "speech-playback", outgoing: text, intent: "", destination: "ElevenLabs", sources: evidence.sources },
            false,
            c.req.raw.signal,
            evidence.privateTokens, false, true, trustedPlayback,
          );
      if (risk !== "low") return localPlayback("privacy", `privacy-risk:${risk}`);
      const postRiskReject = replyRejectionReason();
      if (readMeanwhile(postRiskReject)) continue;
      if (postRiskReject) return localPlayback(fallbackReasonForReject(postRiskReject), postRiskReject);
      try {
        const speak = () => withElevenLabsEnrollment(enrollment, () =>
          streamElevenLabsSpeech(text, voiceId, undefined, c.req.raw.signal, () => {
            if (!cloudPlaybackCurrent()) throw new Error("The speech provider changed.");
            if (replyRejectionReason() !== null) throw new Error("This reply now needs local playback.");
          }),
        );
        const result = await (chat ? withChatDispatch(chat.id, speak) : speak());
        const headers: Record<string, string> = {
          "Content-Type": result.contentType,
          "Cache-Control": "no-store",
          "X-Voice-Provider": "elevenlabs",
        };
        if (result.sampleRate) headers["X-Sample-Rate"] = String(result.sampleRate);
        return new Response(result.stream, { status: 200, headers });
      } catch (err) {
        const postErrorReject = replyRejectionReason();
        if (readMeanwhile(postErrorReject)) continue;
        if (postErrorReject) return localPlayback(fallbackReasonForReject(postErrorReject), postErrorReject);
        console.warn("[voice] elevenlabs speak failed:", scrubLogMessage(err));
        return c.json({ error: plainError(err, "ElevenLabs could not read that aloud.") }, 502);
      }
    }
  }

  const voice = typeof body.voice === "string" ? body.voice : "", locale = localeOfVoice(voice, activeLocale());
  if (body.localFallback === true && !voiceStatus(locale, { requireSynthesis: true, listening: false }).downloaded) return c.body(null, 204);
  if (!(await ensureLocalReady(true, locale))) return c.json({ error: "Voice is still getting ready. Try again in a moment." }, 409);
  try {
    const audio = await speak(text, voice, c.req.raw.signal, locale);
    if (!audio) return c.body(null, 204);
    const wav = encodeWav(audio.samples, audio.sampleRate);
    return c.body(new Uint8Array(wav), 200, {
      "Content-Type": "audio/wav",
      "Cache-Control": "no-store",
      "X-Voice-Provider": "kokoro",
    });
  } catch (err) {
    console.warn("[voice] speak failed:", scrubLogMessage(err));
    return c.json({ error: "That could not be read aloud." }, 500);
  }
});
