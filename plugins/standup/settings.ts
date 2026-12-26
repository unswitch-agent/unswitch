// The Standup Comedy plugin always records with ElevenLabs, in a voice that the person can choose.

import type { PluginContext } from "../../server/core/plugins.ts";
import { ELEVENLABS_VOICES, getAvailableElevenLabsVoices, isValidElevenLabsVoiceId } from "../../server/voice/elevenlabs.ts";
import { elevenLabsPlugin } from "../../server/voice/elevenlabs-plugin.ts";
import type { StandupStatus } from "./types.ts";

/** Undefined lets the plugin pick a voice that the account has. */
export function currentVoiceId(ctx: PluginContext): string | undefined {
  const saved = ctx.getSetting<string>("voiceId");
  return isValidElevenLabsVoiceId(saved) ? saved.trim() : undefined;
}

export const standupVoice = elevenLabsPlugin("standup", {
  choice: (ctx): { voiceId: string | undefined } => ({ voiceId: currentVoiceId(ctx) }),
  parse: ({ voiceId }) => {
    if (voiceId === undefined) return {};
    if (typeof voiceId !== "string") return "Invalid ElevenLabs voice.";
    const chosen = voiceId.trim();
    if (chosen && !isValidElevenLabsVoiceId(chosen)) return "Choose a valid ElevenLabs voice.";
    return { voiceId: chosen || undefined };
  },
  status: async (ctx, shared): Promise<StandupStatus> => {
    const voices = shared.elevenLabs.connected ? await getAvailableElevenLabsVoices() : ELEVENLABS_VOICES;
    return { ...shared, voiceId: voices.find((voice) => voice.id === currentVoiceId(ctx))?.id ?? "", voices };
  },
  missingKey: "Standup Comedy requires an ElevenLabs API key. Tell the user to add it once in Settings → Voice (or under Skills & Plugins → Standup Comedy → Details).",
});
