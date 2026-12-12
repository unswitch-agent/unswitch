// Music Generator plugin entrypoint: registers the `create_music` tool, `/api/plugins/music/*`
// settings/disclosure routes, dynamic instructions, and shared ElevenLabs lifecycle hooks.

import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { Hono } from "hono";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import { formatBytes, formatDuration } from "../../shared/format.ts";
import type { BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import { commitPluginSettings } from "../../server/core/plugins.ts";
import { saveArtifact } from "../../server/core/tools.ts";
import { BODY_CHARS, cut } from "../../server/connectors/review-card.ts";
import { optionalJsonObject } from "../../server/routes/validation.ts";
import { removeAllAudio, removeAudio } from "../../server/store/audio.ts";
import { emit, LOCAL_USER, newId, user } from "../../server/store/db.ts";
import {
  clearElevenLabsCache,
  elevenLabsEnrollment,
  hasElevenLabsKeyCached,
  isElevenLabsDisclosureTrusted,
  syncElevenLabsStatusFromBroker,
  withElevenLabsEnrollment,
} from "../../server/voice/elevenlabs.ts";
import { generateMusicWithElevenLabs } from "./elevenlabs.ts";
import { MUSIC_MANIFEST, musicInstructions } from "./manifest.ts";
import { buildMusicPrompt, parseMusicTranscript } from "./prompt.ts";
import {
  currentMusicDisclosurePolicy,
  musicDispatchPolicy,
  musicStatus,
  setMusicDisclosurePolicy,
  updateMusicSettings,
} from "./settings.ts";

const quote = (s: string | undefined) => (s && s.trim() ? `“${s.trim()}”` : "");

function missingKeyMessage(): string {
  return "Music Generator requires an ElevenLabs API key (and a paid ElevenLabs plan). Tell the user to add their key once in Settings → Voice (or under Skills & Plugins → Music Generator → Details).";
}

function validateArgs(args: Record<string, unknown>) {
  const prepared = buildMusicPrompt({
    style: args.style,
    lyrics: args.lyrics,
    instrumental: args.instrumental,
    durationSeconds: args.duration_seconds,
  });
  const title = String(args.title ?? "").trim() || "Music Track";
  return { title, prepared };
}

function buildElevenLabsCard(args: Record<string, unknown>, defaultLocale: string) {
  const { title, prepared } = validateArgs(args);
  const pt = defaultLocale === "pt-BR";
  const kindMeta = prepared.instrumental
    ? (pt ? "Instrumental" : "Instrumental")
    : (pt ? "Com vocal" : "With vocals");
  const lengthMeta = prepared.durationSeconds
    ? `${kindMeta} · ${formatDuration(prepared.durationSeconds)} · ${prepared.prompt.length.toLocaleString(pt ? "pt-BR" : undefined)} ${pt ? "caracteres" : "characters"}`
    : `${kindMeta} · ${prepared.prompt.length.toLocaleString(pt ? "pt-BR" : undefined)} ${pt ? "caracteres" : "characters"}`;

  return {
    title,
    prepared,
    card: {
      kind: "share" as const,
      app: "web" as const,
      title: pt ? "Enviar a letra e o estilo desta música para a ElevenLabs?" : "Send this song prompt and lyrics to ElevenLabs?",
      fields: pt
        ? [
            { label: "Destino", value: "ElevenLabs (api.elevenlabs.io)" },
            { label: "Música", value: title },
            { label: "Detalhes", value: lengthMeta },
            { label: "Motivo", value: "A geração de música envia o estilo e a letra para a ElevenLabs e usa créditos de um plano pago da ElevenLabs." },
          ]
        : [
            { label: "Destination", value: "ElevenLabs (api.elevenlabs.io)" },
            { label: "Song", value: title },
            { label: "Details", value: lengthMeta },
            { label: "Why asking", value: "Music generation sends the style and lyrics to ElevenLabs and uses your paid ElevenLabs API credits." },
          ],
      body: cut(prepared.prompt, BODY_CHARS),
      details: prepared.prompt,
      partial: prepared.prompt.length > BODY_CHARS,
      noAlways: false,
      disclosureTrustTarget: { kind: "plugin" as const, pluginId: "music", label: "ElevenLabs" },
    },
  };
}

export const musicPlugin: BuiltInHarnessPlugin = {
  manifest: MUSIC_MANIFEST,
  onBrokerReady: async () => {
    await syncElevenLabsStatusFromBroker();
  },
  needsSetup: () => !hasElevenLabsKeyCached(),

  instructions: () => musicInstructions(hasElevenLabsKeyCached()),

  formattingGuidance: () =>
    '- For original songs, musical summaries, or instrumental tracks, call load_skill("music") first for songwriting and copyright rules, then call create_music.',

  disclosure: {
    isTrusted: (state, reviewedTarget) => {
      const bucket = state.pluginSettings.music;
      const enrollment = reviewedTarget?.startsWith("elevenlabs:")
        ? reviewedTarget.slice("elevenlabs:".length)
        : undefined;
      return isElevenLabsDisclosureTrusted(bucket, enrollment);
    },
    applyTrust: async (userId) => {
      const enrollment = await elevenLabsEnrollment().catch(() => null);
      if (!enrollment) return;
      const bucket = user(userId).pluginSettings.music;
      if (bucket?.disclosurePolicy === "trust" && bucket.disclosureTrustEnrollment === enrollment) return;
      commitPluginSettings(userId, "music", {
        disclosurePolicy: "trust",
        disclosureTrustEnrollment: enrollment,
      });
      emit(userId, { type: "settings", settings: user(userId).settings });
    },
  },

  tools: (pluginCtx) => [
    {
      name: "create_music",
      label: "Compose music",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: false,
      description:
        "Compose an original song or instrumental MP3 track using ElevenLabs Music. Provide a short title, a 1-3 sentence generic musical style description (no real artist, band, album, or song names), and original lyrics with section markers (or set instrumental: true). Combined style and lyrics must stay under 4,100 characters. Generation takes a little while; do not call it twice for the same song.",
      parameters: obj({
        title: str({ description: "A short title for the song or instrumental track." }),
        style: str({
          description:
            "1-3 sentence generic musical style description covering genre, vocal style (omit for instrumental), instrumentation, mood, and tempo. Never reference real artists, bands, labels, albums, or songs.",
        }),
        lyrics: opt(
          str({
            description:
              "Original song lyrics with section markers ([Intro], [Verse 1], [Chorus], [Bridge], [Outro]). Omit when instrumental is true.",
          }),
        ),
        instrumental: opt(
          bool({
            description: "Set true only when the user asked for an instrumental track with no vocals.",
          }),
        ),
        duration_seconds: opt(
          int({
            description: "Optional target duration in seconds (3 to 600). Omit to let ElevenLabs choose automatically.",
          }),
        ),
      }),
      running: (a) => `Composing ${quote(a.title) || "music"}`,
      dispatchPolicyKey: () => musicDispatchPolicy(pluginCtx),
      targetIdentity: async () => "elevenlabs:" + ((await elevenLabsEnrollment()) ?? "missing"),
      outboundDisclosure: (a) => {
        let built: ReturnType<typeof buildElevenLabsCard>;
        try {
          built = buildElevenLabsCard(a, pluginCtx.locale);
        } catch {
          return undefined;
        }
        return {
          destination: "https://api.elevenlabs.io",
          outgoing: { title: built.title, style: built.prepared.style, lyrics: built.prepared.lyrics, prompt: built.prepared.prompt },
          card: built.card,
        };
      },
      review: (a, ctx) => {
        const liveEnrollment = ctx.reviewedTarget?.startsWith("elevenlabs:")
          ? ctx.reviewedTarget.slice("elevenlabs:".length)
          : undefined;
        if (!liveEnrollment || liveEnrollment === "missing") {
          return { outcome: "refuse", reason: missingKeyMessage() };
        }
        if (currentMusicDisclosurePolicy(pluginCtx, liveEnrollment) === "trust") {
          return { outcome: "allow" };
        }
        try {
          return { outcome: "ask", request: buildElevenLabsCard(a, pluginCtx.locale).card };
        } catch (error) {
          return { outcome: "refuse", reason: error instanceof Error ? error.message : "Invalid music prompt." };
        }
      },
      run: async (a, ctx, signal) => {
        const enrollment = ctx.reviewedTarget?.startsWith("elevenlabs:")
          ? ctx.reviewedTarget.slice("elevenlabs:".length)
          : undefined;
        if (!enrollment || enrollment === "missing") {
          throw new Error(missingKeyMessage());
        }
        const { title, prepared } = validateArgs(a);
        const id = newId("art");
        const recording = await withElevenLabsEnrollment(enrollment, () =>
          generateMusicWithElevenLabs(id, {
            prompt: prepared.prompt,
            instrumental: prepared.instrumental,
            durationSeconds: prepared.durationSeconds,
            signal,
          }),
        );
        if (signal?.aborted) {
          removeAudio(id);
          signal.throwIfAborted();
        }
        const transcript = parseMusicTranscript(prepared.style, prepared.lyrics, prepared.instrumental);
        const art = saveArtifact(
          ctx,
          {
            kind: "audio",
            title,
            audio: {
              seconds: recording.seconds,
              bytes: recording.bytes,
              transcript,
              format: recording.format,
              voice: "elevenlabs",
            },
          },
          id,
        );
        const sizeNote = recording.bytes > MAX_EMAIL_ATTACHMENT_BYTES
          ? ` Its file size (${formatBytes(recording.bytes)} MP3) exceeds the 20 MiB email attachment limit.`
          : ` To attach it to an email or upload it, pass file_id "${art.id}" to gmail_send_chat_attachment, direct mail *_send, or onedrive_upload_chat_file.`;
        const adjustedNote = recording.retriedWithSuggestion
          ? " ElevenLabs adjusted the prompt phrasing automatically to satisfy its copyright filter."
          : "";
        return {
          text: `The song "${title}" is ready: ${formatDuration(recording.seconds)}, ${formatBytes(recording.bytes)} MP3 (file_id: ${art.id}). It is shown to the user as an audio file they can play and save.${adjustedNote}${sizeNote} Continue with any remaining steps the user requested; in your reply, do not paste the full lyrics unless asked, and describe the track in a sentence or two.`,
          summary: `Music ready, ${formatDuration(recording.seconds)}`,
          artifactId: art.id,
        };
      },
    },
  ],

  routes: (runtime) => {
    const router = new Hono();
    router.get("/status", async (c) => c.json(await musicStatus(runtime.contextFor(LOCAL_USER))));
    router.post("/settings", async (c) => {
      const body = await optionalJsonObject(c);
      if (!body) return c.json({ error: "Send a JSON object." }, 400);
      if (body.disclosurePolicy !== undefined && body.disclosurePolicy !== "ask" && body.disclosurePolicy !== "trust") {
        return c.json({ error: "Unknown sensitive data policy." }, 400);
      }
      if (body.key !== undefined && typeof body.key !== "string") {
        return c.json({ error: "Invalid ElevenLabs key." }, 400);
      }
      const ctx = runtime.contextFor(LOCAL_USER);
      if (body.key === undefined && body.disclosurePolicy !== undefined) {
        const res = await setMusicDisclosurePolicy(ctx, body.disclosurePolicy);
        if (!res.ok) return c.json({ error: res.problem }, 409);
        return c.json(res.status);
      }
      const res = await updateMusicSettings(ctx, {
        key: body.key,
        disclosurePolicy: body.disclosurePolicy,
      });
      if (!res.ok) return c.json({ error: res.problem }, 400);
      return c.json(res.status);
    });
    router.delete("/disclosure", async (c) => {
      const res = await setMusicDisclosurePolicy(runtime.contextFor(LOCAL_USER), "ask");
      if (!res.ok) return c.json({ error: res.problem }, 409);
      return c.json(res.status);
    });
    return router;
  },

  onReset: ({ forgetKeys }) => {
    removeAllAudio();
    clearElevenLabsCache({ forgetKey: forgetKeys });
  },
};
