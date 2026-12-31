// The Podcast plugin records on this computer or, with an ElevenLabs key, in hyper-realistic quality.

import type { PluginContext } from "../../server/core/plugins.ts";
import { LOCAL_SYNTHESIS } from "../../server/voice/config.mjs";
import { elevenLabsPlugin } from "../../server/voice/elevenlabs-plugin.ts";
import { voiceStatus } from "../../server/voice/engine.ts";
import type { PodcastQuality, PodcastVoiceStatus } from "./types.ts";

export function currentQuality(ctx: PluginContext): PodcastQuality {
  return ctx.getSetting<PodcastQuality>("quality") === "hyper" ? "hyper" : "standard";
}

export const podcastVoice = elevenLabsPlugin("podcast", {
  choice: (ctx): { quality: PodcastQuality } => ({ quality: currentQuality(ctx) }),
  restricts: ({ quality }) => quality === "standard",
  needsKey: ({ quality }) => quality === "hyper",
  parse: ({ quality }) =>
    quality === undefined ? {} : quality === "standard" || quality === "hyper" ? { quality } : "Unknown podcast voice quality.",
  status: (ctx, shared): PodcastVoiceStatus => ({
    ...shared,
    quality: currentQuality(ctx),
    localVoiceAvailable: LOCAL_SYNTHESIS,
    localVoiceReady: LOCAL_SYNTHESIS && voiceStatus(ctx.locale, { requireSynthesis: true, listening: false }).downloaded,
  }),
  missingKey: "Hyper-realistic podcasts need an ElevenLabs key. Ask the user to add one in Podcast settings or switch to standard quality.",
});
