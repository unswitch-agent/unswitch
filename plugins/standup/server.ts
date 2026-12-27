// Standup Comedy plugin entrypoint: registers the `create_standup` tool, `/api/plugins/standup/*`
// settings/disclosure routes, dynamic instructions, and shared ElevenLabs lifecycle hooks.

import { obj, opt, str } from "@earendil-works/pi-schema";
import { Hono } from "hono";
import { translator } from "../../shared/messages.ts";
import type { BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import { newId } from "../../server/store/db.ts";
import { hasElevenLabsKeyCached, withElevenLabsEnrollment } from "../../server/voice/elevenlabs.ts";
import { finishRecording } from "../../server/voice/elevenlabs-recording.ts";
import { recordStandupWithElevenLabs } from "./elevenlabs.ts";
import { STANDUP_MANIFEST, standupInstructions } from "./manifest.ts";
import { prepareStandupScript } from "./script.ts";
import { currentVoiceId, standupVoice } from "./settings.ts";

const quote = (s: string | undefined) => (s && s.trim() ? `“${s.trim()}”` : "");
const BCP47_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

function validateArgs(args: Record<string, unknown>) {
  if (args.language !== undefined) {
    if (typeof args.language !== "string" || !BCP47_RE.test(args.language.trim())) {
      throw new Error("Provide a valid language code (for example en, pt-BR, es, or fr).");
    }
  }
  const prepared = prepareStandupScript(typeof args.script === "string" ? args.script : "");
  const title = String(args.title ?? "").trim() || "Standup Comedy";
  return { title, prepared };
}

function toElevenLabs(args: Record<string, unknown>, locale: string) {
  const { title, prepared } = validateArgs(args);
  const script = prepared.fullScript;
  const lines = translator(locale)("plugin.standup.lines", { count: prepared.lines.length });
  return {
    outgoing: { title, script },
    card: standupVoice.card(locale, script, {
      send: "plugin.standup.send",
      title: ["plugin.standup.title", title],
      length: ["plugin.audio.length", lines],
      why: "plugin.standup.why",
    }),
  };
}

export const standupPlugin: BuiltInHarnessPlugin = {
  manifest: STANDUP_MANIFEST,
  ...standupVoice.lifecycle,
  needsSetup: () => !hasElevenLabsKeyCached(),

  instructions: () => standupInstructions(hasElevenLabsKeyCached()),

  formattingGuidance: () =>
    '- For a standup comedy act or comedy routine, call load_skill("standup") first for script and delivery guidelines, then call create_standup.',

  tools: (pluginCtx) => [
    {
      name: "create_standup",
      app: "standup",
      label: "Record standup comedy act",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: false,
      description:
        "Record a full performed standup comedy act as an MP3 audio file using ElevenLabs Text-to-Dialogue. Provide a short title and the complete standup script (medium-length lines separated by newlines, with inline ElevenLabs performance tags such as [laughs], [sighs], [sarcastic], [whispers]). Recording takes a little while; do not call it twice for the same set.",
      parameters: obj({
        title: str({ description: "A short title for the comedy set." }),
        language: opt(
          str({
            description: 'Optional BCP-47 language code of the script (for example "en", "pt-BR", "es", "fr").',
          }),
        ),
        script: str({
          description:
            "The complete standup comedy script, plain text only (no markdown, headings, or speaker labels), separated into medium-length lines with inline performance tags.",
        }),
      }),
      running: (a) => `Recording ${quote(a.title) || "standup comedy act"}`,
      dispatchPolicyKey: () => standupVoice.dispatchPolicy(pluginCtx),
      targetIdentity: standupVoice.targetIdentity,
      outboundDisclosure: (a) => standupVoice.outbound(() => toElevenLabs(a, pluginCtx.locale)),
      review: (a, ctx) => standupVoice.review(pluginCtx, ctx, () => toElevenLabs(a, pluginCtx.locale)),
      run: async (a, ctx, signal) => {
        const enrollment = standupVoice.reviewedEnrollment(ctx);
        const { title } = validateArgs(a);
        const id = newId("art");
        const { recording, lines } = await withElevenLabsEnrollment(enrollment, () =>
          recordStandupWithElevenLabs(id, String(a.script), { voiceId: currentVoiceId(pluginCtx), signal }));
        return finishRecording(ctx, signal, { ...recording, id, title, transcript: lines.map((text) => ({ speaker: "", text })) }, {
          done: `The standup comedy act "${title}" is recorded`,
          count: `${lines.length} lines`,
          reply: "do not paste the full script unless asked, and summarize the set in a sentence or two.",
          ready: "Standup act ready",
        });
      },
    },
  ],

  routes: (runtime) => {
    const router = new Hono();
    const { read, save, revoke } = standupVoice.handlers(runtime);
    router.get("/status", read);
    router.post("/settings", save);
    router.delete("/disclosure", revoke);
    return router;
  },
};
