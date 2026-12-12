// Standup Comedy plugin entrypoint: registers the `create_standup` tool, `/api/plugins/standup/*`
// settings/disclosure routes, dynamic instructions, and shared ElevenLabs lifecycle hooks.

import { obj, opt, str } from "@earendil-works/pi-schema";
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
import { recordStandupWithElevenLabs } from "./elevenlabs.ts";
import { STANDUP_MANIFEST, standupInstructions } from "./manifest.ts";
import { prepareStandupScript } from "./script.ts";
import {
  currentStandupDisclosurePolicy,
  currentStandupVoiceId,
  setStandupDisclosurePolicy,
  standupDispatchPolicy,
  standupStatus,
  updateStandupSettings,
} from "./settings.ts";

const quote = (s: string | undefined) => (s && s.trim() ? `“${s.trim()}”` : "");
const BCP47_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

function missingKeyMessage(): string {
  return "Standup Comedy requires an ElevenLabs API key. Tell the user to add it once in Settings → Voice (or under Skills & Plugins → Standup Comedy → Details).";
}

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

function buildElevenLabsCard(args: Record<string, unknown>, defaultLocale: string) {
  const { title, prepared } = validateArgs(args);
  const pt = defaultLocale === "pt-BR";
  const fullScript = prepared.fullScript;
  return {
    title,
    fullScript,
    card: {
      kind: "share" as const,
      app: "web" as const,
      title: pt ? "Enviar este roteiro de stand-up para a ElevenLabs?" : "Send this standup comedy script to ElevenLabs?",
      fields: pt
        ? [
            { label: "Destino", value: "ElevenLabs (api.elevenlabs.io)" },
            { label: "Show", value: title },
            { label: "Tamanho", value: `${prepared.lines.length} falas · ${fullScript.length.toLocaleString("pt-BR")} caracteres` },
            { label: "Motivo", value: "A gravação de stand-up envia o roteiro completo para a ElevenLabs e usa seus créditos da API ElevenLabs." },
          ]
        : [
            { label: "Destination", value: "ElevenLabs (api.elevenlabs.io)" },
            { label: "Set", value: title },
            { label: "Length", value: `${prepared.lines.length} lines · ${fullScript.length.toLocaleString()} characters` },
            { label: "Why asking", value: "Standup comedy recording sends the full script to ElevenLabs and uses your ElevenLabs API credits." },
          ],
      body: cut(fullScript, BODY_CHARS),
      details: fullScript,
      partial: fullScript.length > BODY_CHARS,
      noAlways: false,
      disclosureTrustTarget: { kind: "plugin" as const, pluginId: "standup", label: "ElevenLabs" },
    },
  };
}

export const standupPlugin: BuiltInHarnessPlugin = {
  manifest: STANDUP_MANIFEST,
  onBrokerReady: async () => {
    await syncElevenLabsStatusFromBroker();
  },
  needsSetup: () => !hasElevenLabsKeyCached(),

  instructions: () => standupInstructions(hasElevenLabsKeyCached()),

  formattingGuidance: () =>
    '- For a standup comedy act or comedy routine, call load_skill("standup") first for script and delivery guidelines, then call create_standup.',

  disclosure: {
    isTrusted: (state, reviewedTarget) => {
      const bucket = state.pluginSettings.standup;
      const enrollment = reviewedTarget?.startsWith("elevenlabs:")
        ? reviewedTarget.slice("elevenlabs:".length)
        : undefined;
      return isElevenLabsDisclosureTrusted(bucket, enrollment);
    },
    applyTrust: async (userId) => {
      const enrollment = await elevenLabsEnrollment().catch(() => null);
      if (!enrollment) return;
      const bucket = user(userId).pluginSettings.standup;
      if (bucket?.disclosurePolicy === "trust" && bucket.disclosureTrustEnrollment === enrollment) return;
      commitPluginSettings(userId, "standup", {
        disclosurePolicy: "trust",
        disclosureTrustEnrollment: enrollment,
      });
      emit(userId, { type: "settings", settings: user(userId).settings });
    },
  },

  tools: (pluginCtx) => [
    {
      name: "create_standup",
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
      dispatchPolicyKey: () => standupDispatchPolicy(pluginCtx),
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
          outgoing: { title: built.title, script: built.fullScript },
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
        if (currentStandupDisclosurePolicy(pluginCtx, liveEnrollment) === "trust") {
          return { outcome: "allow" };
        }
        try {
          return { outcome: "ask", request: buildElevenLabsCard(a, pluginCtx.locale).card };
        } catch (error) {
          return { outcome: "refuse", reason: error instanceof Error ? error.message : "Invalid standup script." };
        }
      },
      run: async (a, ctx, signal) => {
        const enrollment = ctx.reviewedTarget?.startsWith("elevenlabs:")
          ? ctx.reviewedTarget.slice("elevenlabs:".length)
          : undefined;
        if (!enrollment || enrollment === "missing") {
          throw new Error(missingKeyMessage());
        }
        const { title } = validateArgs(a);
        const id = newId("art");
        const voiceId = currentStandupVoiceId(pluginCtx) || undefined;
        const { recording, lines } = await withElevenLabsEnrollment(enrollment, () =>
          recordStandupWithElevenLabs(id, String(a.script), { voiceId, signal }),
        );
        if (signal?.aborted) {
          removeAudio(id);
          signal.throwIfAborted();
        }
        const art = saveArtifact(
          ctx,
          {
            kind: "audio",
            title,
            audio: {
              seconds: recording.seconds,
              bytes: recording.bytes,
              transcript: lines.map((text) => ({ speaker: "", text })),
              format: recording.format,
              voice: "elevenlabs",
            },
          },
          id,
        );
        const sizeNote = recording.bytes > MAX_EMAIL_ATTACHMENT_BYTES
          ? ` Its file size (${formatBytes(recording.bytes)} MP3) exceeds the 20 MiB email attachment limit.`
          : ` To attach it to an email or upload it, pass file_id "${art.id}" to gmail_send_chat_attachment, direct mail *_send, or onedrive_upload_chat_file.`;
        return {
          text: `The standup comedy act "${title}" is recorded: ${formatDuration(recording.seconds)}, ${lines.length} lines, ${formatBytes(recording.bytes)} MP3 (file_id: ${art.id}). It is shown to the user as an audio file they can play and save.${sizeNote} Continue with any remaining steps the user requested; in your reply, do not paste the full script unless asked, and summarize the set in a sentence or two.`,
          summary: `Standup act ready, ${formatDuration(recording.seconds)}`,
          artifactId: art.id,
        };
      },
    },
  ],

  routes: (runtime) => {
    const router = new Hono();
    router.get("/status", async (c) => c.json(await standupStatus(runtime.contextFor(LOCAL_USER))));
    router.post("/settings", async (c) => {
      const body = await optionalJsonObject(c);
      if (!body) return c.json({ error: "Send a JSON object." }, 400);
      if (body.disclosurePolicy !== undefined && body.disclosurePolicy !== "ask" && body.disclosurePolicy !== "trust") {
        return c.json({ error: "Unknown sensitive data policy." }, 400);
      }
      if (body.key !== undefined && typeof body.key !== "string") {
        return c.json({ error: "Invalid ElevenLabs key." }, 400);
      }
      if (body.voiceId !== undefined && typeof body.voiceId !== "string") {
        return c.json({ error: "Invalid ElevenLabs voice." }, 400);
      }
      const ctx = runtime.contextFor(LOCAL_USER);
      if (body.key === undefined && body.voiceId === undefined && body.disclosurePolicy !== undefined) {
        const res = await setStandupDisclosurePolicy(ctx, body.disclosurePolicy);
        if (!res.ok) return c.json({ error: res.problem }, 409);
        return c.json(res.status);
      }
      const res = await updateStandupSettings(ctx, {
        key: body.key,
        voiceId: body.voiceId,
        disclosurePolicy: body.disclosurePolicy,
      });
      if (!res.ok) return c.json({ error: res.problem }, 400);
      return c.json(res.status);
    });
    router.delete("/disclosure", async (c) => {
      const res = await setStandupDisclosurePolicy(runtime.contextFor(LOCAL_USER), "ask");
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
