// Music Generator plugin entrypoint: registers the `create_music` tool, `/api/plugins/music/*`
// settings/disclosure routes, dynamic instructions, and shared ElevenLabs lifecycle hooks.

import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { Hono } from "hono";
import { formatDuration } from "../../shared/format.ts";
import { translator } from "../../shared/messages.ts";
import type { ElevenLabsPluginStatus } from "../../shared/voice.ts";
import type { BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import { newId } from "../../server/store/db.ts";
import { hasElevenLabsKeyCached, withElevenLabsEnrollment } from "../../server/voice/elevenlabs.ts";
import { elevenLabsPlugin } from "../../server/voice/elevenlabs-plugin.ts";
import { finishRecording } from "../../server/voice/elevenlabs-recording.ts";
import { generateMusicWithElevenLabs } from "./elevenlabs.ts";
import { MUSIC_MANIFEST, musicInstructions } from "./manifest.ts";
import { buildMusicPrompt, parseMusicTranscript } from "./prompt.ts";

const musicVoice = elevenLabsPlugin("music", {
  choice: () => ({}),
  status: (_, shared): ElevenLabsPluginStatus => shared,
  missingKey: "Music Generator requires an ElevenLabs API key (and a paid ElevenLabs plan). Tell the user to add their key once in Settings → Voice (or under Skills & Plugins → Music Generator → Details).",
});
const quote = (s: string | undefined) => (s && s.trim() ? `“${s.trim()}”` : "");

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

function toElevenLabs(args: Record<string, unknown>, locale: string) {
  const { title, prepared } = validateArgs(args);
  const { style, lyrics, prompt, instrumental, durationSeconds } = prepared;
  const kind = translator(locale)(instrumental ? "plugin.music.instrumental" : "plugin.music.vocals");
  return {
    outgoing: { title, style, lyrics, prompt },
    card: musicVoice.card(locale, prompt, {
      send: "plugin.music.send",
      title: ["plugin.music.title", title],
      length: ["plugin.music.details", kind, ...(durationSeconds ? [formatDuration(durationSeconds)] : [])],
      why: "plugin.music.why",
    }),
  };
}

export const musicPlugin: BuiltInHarnessPlugin = {
  manifest: MUSIC_MANIFEST,
  ...musicVoice.lifecycle,
  needsSetup: () => !hasElevenLabsKeyCached(),

  instructions: () => musicInstructions(hasElevenLabsKeyCached()),

  formattingGuidance: () =>
    '- For original songs, musical summaries, or instrumental tracks, call load_skill("music") first for songwriting and copyright rules, then call create_music.',

  tools: (pluginCtx) => [
    {
      name: "create_music",
      app: "music",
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
      dispatchPolicyKey: () => musicVoice.dispatchPolicy(pluginCtx),
      targetIdentity: musicVoice.targetIdentity,
      outboundDisclosure: (a) => musicVoice.outbound(() => toElevenLabs(a, pluginCtx.locale)),
      review: (a, ctx) => musicVoice.review(pluginCtx, ctx, () => toElevenLabs(a, pluginCtx.locale)),
      run: async (a, ctx, signal) => {
        const enrollment = musicVoice.reviewedEnrollment(ctx);
        const { title, prepared } = validateArgs(a);
        const { prompt, style, lyrics, instrumental, durationSeconds } = prepared;
        const id = newId("art");
        const recording = await withElevenLabsEnrollment(enrollment, () =>
          generateMusicWithElevenLabs(id, { prompt, instrumental, durationSeconds, signal }));
        return finishRecording(ctx, signal, { ...recording, id, title, transcript: parseMusicTranscript(style, lyrics, instrumental) }, {
          done: `The song "${title}" is ready`,
          note: recording.retriedWithSuggestion
            ? " ElevenLabs adjusted the prompt phrasing automatically to satisfy its copyright filter."
            : "",
          reply: "do not paste the full lyrics unless asked, and describe the track in a sentence or two.",
          ready: "Music ready",
        });
      },
    },
  ],

  routes: (runtime) => {
    const router = new Hono();
    const { read, save, revoke } = musicVoice.handlers(runtime);
    router.get("/status", read);
    router.post("/settings", save);
    router.delete("/disclosure", revoke);
    return router;
  },
};
