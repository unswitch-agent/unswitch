// Podcast plugin entrypoint: registers the `create_podcast` tool, `/api/plugins/podcast/voice*`
// routes, dynamic instructions, and audio cleanup hooks through the HarnessPlugin SDK.

import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { Hono } from "hono";
import { translator } from "../../shared/messages.ts";
import type { BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import { LOCAL_USER, newId } from "../../server/store/db.ts";
import { LOCAL_SYNTHESIS } from "../../server/voice/config.mjs";
import { deleteElevenLabsKey, withElevenLabsEnrollment } from "../../server/voice/elevenlabs.ts";
import { finishRecording } from "../../server/voice/elevenlabs-recording.ts";
import { recordWithElevenLabs } from "./elevenlabs.ts";
import { detectPodcastLocale, isPodcastLocale, prepareScript, recordPodcastLocally } from "./local.ts";
import { PODCAST_MANIFEST, podcastInstructions } from "./manifest.ts";
import { cleanPerformedText, cleanSpokenText } from "./sanitize.ts";
import { currentQuality, podcastVoice } from "./settings.ts";

const quote = (s: string | undefined) => (s && s.trim() ? `“${s.trim()}”` : "");

const BCP47_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

function reviewedScript(args: Record<string, unknown>, defaultLocale: string, quality: "standard" | "hyper" = "standard") {
  let explicitLanguage: string | undefined;
  if (args.language !== undefined) {
    if (quality === "hyper") {
      if (typeof args.language !== "string" || !BCP47_RE.test(args.language.trim())) {
        throw new Error("Provide a valid language code (for example en, pt-BR, es, or fr).");
      }
      explicitLanguage = args.language.trim();
    } else {
      if (typeof args.language !== "string" || !isPodcastLocale(args.language)) throw new Error("Choose English, French, Italian, Portuguese or Spanish.");
      explicitLanguage = args.language;
    }
  }
  if (!Array.isArray(args.turns) || args.turns.some(t => !t || typeof t !== "object" ||
      (t.speaker !== "Alex" && t.speaker !== "Sam") || typeof t.text !== "string")) {
    throw new Error("Provide a list of turns with an Alex or Sam speaker and spoken text.");
  }
  const locale = quality === "hyper" && explicitLanguage
    ? explicitLanguage
    : detectPodcastLocale(args.turns, defaultLocale, explicitLanguage);
  const clean = quality === "hyper" ? cleanPerformedText : cleanSpokenText;
  return { locale, script: prepareScript(args.turns, text => clean(text, locale)) };
}

const titleOf = (args: Record<string, unknown>) => String(args.title ?? "").trim() || "Podcast";

function toElevenLabs(args: Record<string, unknown>, locale: string) {
  const title = titleOf(args);
  const lines = reviewedScript(args, locale, "hyper").script.map(t => `${t.speaker}: ${t.text}`);
  const script = lines.join("\n\n");
  const turns = translator(locale)("plugin.podcast.turns", { count: lines.length });
  return {
    outgoing: { title, script },
    card: podcastVoice.card(locale, script, {
      send: "plugin.podcast.send",
      title: ["plugin.podcast.title", title],
      length: ["plugin.audio.length", turns],
      why: "plugin.podcast.why",
    }),
  };
}

export const podcastPlugin: BuiltInHarnessPlugin = {
  manifest: PODCAST_MANIFEST,
  ...podcastVoice.lifecycle,

  instructions: (ctx) => LOCAL_SYNTHESIS || currentQuality(ctx) === "hyper" ? podcastInstructions(currentQuality(ctx)) : "Podcast recording is off. Users can enable ElevenLabs in Podcast settings.",

  formattingGuidance: () =>
    '- For two-host audio podcasts or spoken briefings, call load_skill("podcast") first for script and voice guidelines, then call create_podcast.',

  tools: (pluginCtx) => {
    const resolveQuality = (ctx: { reviewedTarget?: string }) =>
      ctx.reviewedTarget ? (ctx.reviewedTarget === "standard" ? "standard" : "hyper") : currentQuality(pluginCtx);
    return !LOCAL_SYNTHESIS && currentQuality(pluginCtx) !== "hyper" ? [] : [
    {
      name: "create_podcast",
      app: "podcast",
      label: "Record podcast",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: false,
      description:
        "Record a finished two-host conversation as an audio file the user can play and save. Give the whole script in one call: a short title and the turns in order, each with the speaker (Alex or Sam) and exactly what they say. Follow the Podcast plugin's notes on what the voice can perform. Recording takes a little while; do not call it twice for the same episode.",
      parameters: obj({
        title: str({ description: "A short title for the episode." }),
        language: opt(
          str({
            description:
              'Language code of the script: "en", "pt-BR", "fr", "it" or "es" for standard local voices, or any BCP-47 language code (e.g. "de") in hyper-realistic ElevenLabs mode.',
          }),
        ),
        turns: arr(
          obj({
            speaker: oneOf(["Alex", "Sam"]),
            text: str({ description: "What this host says in this turn: a few sentences at most." }),
          }),
          { description: "The conversation, in order. In French with standard local voices, every turn is Sam." },
        ),
      }),
      running: (a) => `Recording ${quote(a.title) || "the podcast"}`,
      dispatchPolicyKey: () => podcastVoice.dispatchPolicy(pluginCtx),
      targetIdentity: async () => currentQuality(pluginCtx) === "hyper" ? podcastVoice.targetIdentity() : "standard",
      outboundDisclosure: (a, ctx) =>
        resolveQuality(ctx) === "hyper" ? podcastVoice.outbound(() => toElevenLabs(a, pluginCtx.locale)) : undefined,
      review: (a, ctx) =>
        resolveQuality(ctx) === "hyper" ? podcastVoice.review(pluginCtx, ctx, () => toElevenLabs(a, pluginCtx.locale)) : { outcome: "allow" },
      run: async (a, ctx, signal) => {
        const quality = resolveQuality(ctx);
        const enrollment = quality === "hyper" ? podcastVoice.reviewedEnrollment(ctx) : undefined;
        const { locale, script } = reviewedScript(a, pluginCtx.locale, quality);
        const id = newId("art");
        const recording = enrollment
          ? await withElevenLabsEnrollment(enrollment, () => recordWithElevenLabs(id, script, signal))
          : await recordPodcastLocally(id, script, { locale, signal });
        const title = titleOf(a);
        // The cues were for the voices. People read only what was said.
        const transcript = enrollment ? script.map(({ speaker, text }) => ({ speaker, text: cleanSpokenText(text, locale) })) : script;
        return finishRecording(ctx, signal, { ...recording, id, title, transcript, voice: enrollment ? "elevenlabs" : "local" }, {
          done: `The podcast "${title}" is recorded`,
          count: `${script.length} turns`,
          tooLarge: "; split longer episodes into shorter parts before emailing",
          reply: "do not paste the script unless asked, and say in a sentence or two what the episode covers.",
          ready: "Podcast ready",
        });
      },
    },
  ];
  },

  routes: (runtime) => {
    const router = new Hono();
    const { read, save, revoke } = podcastVoice.handlers(runtime);
    router.get("/voice", read);
    router.post("/voice", save);
    router.delete("/voice/disclosure", revoke);
    router.delete("/voice/key", async (c) => {
      const ctx = runtime.contextFor(LOCAL_USER);
      await deleteElevenLabsKey(ctx.userId);
      ctx.notifyCatalogChanged();
      return c.json(await podcastVoice.status(ctx));
    });
    return router;
  },
};
