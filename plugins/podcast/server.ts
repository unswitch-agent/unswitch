// Podcast plugin entrypoint: registers the `create_podcast` tool, `/api/plugins/podcast/voice*`
// routes, dynamic instructions, and audio cleanup hooks through the HarnessPlugin SDK.

import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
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
import { LOCAL_SYNTHESIS } from "../../server/voice/config.mjs";
import { clearElevenLabsCache, elevenLabsEnrollment, isElevenLabsDisclosureTrusted, syncElevenLabsStatusFromBroker, withElevenLabsEnrollment } from "../../server/voice/elevenlabs.ts";
import { pieces, recordWithElevenLabs } from "./elevenlabs.ts";
import { detectPodcastLocale, prepareScript, recordPodcastLocally } from "./local.ts";
import { PODCAST_MANIFEST, podcastInstructions } from "./manifest.ts";
import { cleanSpokenText } from "./sanitize.ts";
import {
  currentDisclosurePolicy,
  currentQuality,
  podcastVoiceStatus,
  podcastDispatchPolicy,
  removeElevenLabsKey,
  setPodcastDisclosurePolicy,
  setPodcastVoice,
} from "./settings.ts";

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
      if (args.language !== "en" && args.language !== "pt-BR") throw new Error("Choose English or Portuguese.");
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
  return { locale, script: prepareScript(args.turns, text => cleanSpokenText(text, locale)) };
}

function buildElevenLabsCard(args: Record<string, unknown>, defaultLocale: string) {
  const lines = pieces(reviewedScript(args, defaultLocale, "hyper").script).map(t => `${t.speaker}: ${t.text}`);
  const fullScript = lines.join("\n\n");
  const title = String(args.title ?? "").trim() || "Podcast";
  const pt = defaultLocale === "pt-BR";
  return {
    title,
    fullScript,
    card: {
      kind: "share" as const,
      app: "web" as const,
      title: pt ? "Enviar este roteiro de podcast para a ElevenLabs?" : "Send this podcast script to ElevenLabs?",
      fields: pt
        ? [
            { label: "Destino", value: "ElevenLabs (api.elevenlabs.io)" },
            { label: "Episódio", value: title },
            { label: "Tamanho", value: `${lines.length} falas · ${fullScript.length.toLocaleString("pt-BR")} caracteres` },
            { label: "Motivo", value: "A gravação hiper-realista envia o roteiro completo para a ElevenLabs e usa seus créditos da API ElevenLabs." },
          ]
        : [
            { label: "Destination", value: "ElevenLabs (api.elevenlabs.io)" },
            { label: "Episode", value: title },
            { label: "Length", value: `${lines.length} turns · ${fullScript.length.toLocaleString()} characters` },
            { label: "Why asking", value: "Hyper-realistic podcast recording sends the full script to ElevenLabs and uses your ElevenLabs API credits." },
          ],
      body: cut(fullScript, BODY_CHARS),
      details: fullScript,
      partial: fullScript.length > BODY_CHARS,
      noAlways: false,
      disclosureTrustTarget: { kind: "plugin" as const, pluginId: "podcast", label: "ElevenLabs" },
    },
  };
}

export const podcastPlugin: BuiltInHarnessPlugin = {
  manifest: PODCAST_MANIFEST,
  onBrokerReady: async () => {
    await syncElevenLabsStatusFromBroker();
  },

  instructions: (ctx) => LOCAL_SYNTHESIS || currentQuality(ctx) === "hyper" ? podcastInstructions(currentQuality(ctx)) : "Podcast recording is off. Users can enable ElevenLabs in Podcast settings.",

  formattingGuidance: () =>
    '- For two-host audio podcasts or spoken briefings, call load_skill("podcast") first for script and voice guidelines, then call create_podcast.',

  disclosure: {
    isTrusted: (state, reviewedTarget) => {
      const bucket = state.pluginSettings.podcast;
      if (bucket?.quality !== "hyper") return false;
      const enrollment = reviewedTarget?.startsWith("elevenlabs:")
        ? reviewedTarget.slice("elevenlabs:".length)
        : undefined;
      return isElevenLabsDisclosureTrusted(bucket, enrollment);
    },
    applyTrust: async (userId) => {
      const enrollment = await elevenLabsEnrollment().catch(() => null);
      if (!enrollment) return;
      const bucket = user(userId).pluginSettings.podcast;
      if (bucket?.disclosurePolicy === "trust" && bucket.disclosureTrustEnrollment === enrollment) return;
      commitPluginSettings(userId, "podcast", {
        disclosurePolicy: "trust",
        disclosureTrustEnrollment: enrollment,
      });
      emit(userId, { type: "settings", settings: user(userId).settings });
    },
  },

  tools: (pluginCtx) => {
    const resolveQuality = (ctx: { reviewedTarget?: string }) =>
      ctx.reviewedTarget ? (ctx.reviewedTarget === "standard" ? "standard" : "hyper") : currentQuality(pluginCtx);
    return !LOCAL_SYNTHESIS && currentQuality(pluginCtx) !== "hyper" ? [] : [
    {
      name: "create_podcast",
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
              'Language code of the script: "en" or "pt-BR" for standard local voices, or any BCP-47 language code (e.g. "es", "fr") in hyper-realistic ElevenLabs mode.',
          }),
        ),
        turns: arr(
          obj({
            speaker: oneOf(["Alex", "Sam"]),
            text: str({ description: "What this host says in this turn: a few sentences at most." }),
          }),
          { description: "The conversation, in order." },
        ),
      }),
      running: (a) => `Recording ${quote(a.title) || "the podcast"}`,
      dispatchPolicyKey: () => podcastDispatchPolicy(pluginCtx),
      targetIdentity: async () => currentQuality(pluginCtx) === "hyper" ? "elevenlabs:" + (await elevenLabsEnrollment() ?? "missing") : "standard",
      outboundDisclosure: (a, ctx) => {
        const quality = resolveQuality(ctx);
        if (quality !== "hyper") return undefined;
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
        const quality = resolveQuality(ctx);
        const liveEnrollment = ctx.reviewedTarget?.startsWith("elevenlabs:")
          ? ctx.reviewedTarget.slice("elevenlabs:".length)
          : undefined;
        if (quality !== "hyper" || currentDisclosurePolicy(pluginCtx, liveEnrollment) === "trust") return { outcome: "allow" };
        try {
          return { outcome: "ask", request: buildElevenLabsCard(a, pluginCtx.locale).card };
        } catch (error) {
          return { outcome: "refuse", reason: error instanceof Error ? error.message : "Invalid podcast script." };
        }
      },
      run: async (a, ctx, signal) => {
        const quality = resolveQuality(ctx);
        const hyper = quality === "hyper";
        const enrollment = ctx.reviewedTarget?.startsWith("elevenlabs:") ? ctx.reviewedTarget.slice("elevenlabs:".length) : undefined;
        if (hyper && (!enrollment || enrollment === "missing")) {
          throw new Error(
            "Hyper-realistic quality is chosen for podcasts, but no ElevenLabs key is saved. Tell the user to add the key under Skills, Podcast, or to switch back to standard quality there.",
          );
        }
        const { locale, script } = reviewedScript(a, pluginCtx.locale, quality);
        const id = newId("art");
        const recording = hyper && enrollment
          ? await withElevenLabsEnrollment(enrollment, () => recordWithElevenLabs(id, script, undefined, signal))
          : await recordPodcastLocally(id, script, { locale, signal });
        if (signal?.aborted) {
          removeAudio(id);
          signal.throwIfAborted();
        }
        const title = String(a.title ?? "").trim() || "Podcast";
        const art = saveArtifact(
          ctx,
          {
            kind: "audio",
            title,
            audio: {
              seconds: recording.seconds,
              bytes: recording.bytes,
              transcript: script,
              format: recording.format,
              voice: hyper ? "elevenlabs" : "local",
            },
          },
          id,
        );
        const sizeNote = recording.bytes > MAX_EMAIL_ATTACHMENT_BYTES
          ? ` Its file size (${formatBytes(recording.bytes)} ${recording.format.toUpperCase()}) exceeds the 20 MiB email attachment limit; split longer episodes into shorter parts before emailing.`
          : ` To attach it to an email or upload it, pass file_id "${art.id}" to gmail_send_chat_attachment, direct mail *_send, or onedrive_upload_chat_file.`;
        return {
          text: `The podcast "${title}" is recorded: ${formatDuration(recording.seconds)}, ${script.length} turns, ${formatBytes(recording.bytes)} ${recording.format.toUpperCase()} (file_id: ${art.id}). It is shown to the user as an audio file they can play and save.${sizeNote} Continue with any remaining steps the user requested; in your reply, do not paste the script unless asked, and say in a sentence or two what the episode covers.`,
          summary: `Podcast ready, ${formatDuration(recording.seconds)}`,
          artifactId: art.id,
        };
      },
    },
  ];
  },

  routes: (runtime) => {
    const router = new Hono();
    router.get("/voice", async (c) => c.json(await podcastVoiceStatus(runtime.contextFor(LOCAL_USER))));
    router.post("/voice", async (c) => {
      const body = await optionalJsonObject(c);
      if (!body) return c.json({ error: "Send a JSON object." }, 400);
      if (body.quality !== undefined && body.quality !== "standard" && body.quality !== "hyper") {
        return c.json({ error: "Unknown podcast voice quality." }, 400);
      }
      if (body.disclosurePolicy !== undefined && body.disclosurePolicy !== "ask" && body.disclosurePolicy !== "trust") {
        return c.json({ error: "Unknown sensitive data policy." }, 400);
      }
      if (body.key !== undefined && typeof body.key !== "string") {
        return c.json({ error: "Invalid ElevenLabs key." }, 400);
      }
      const ctx = runtime.contextFor(LOCAL_USER);
      if (body.quality === undefined && body.key === undefined && body.disclosurePolicy !== undefined) {
        const res = await setPodcastDisclosurePolicy(ctx, body.disclosurePolicy);
        if (!res.ok) return c.json({ error: res.problem }, 409);
        return c.json(res.status);
      }
      const result = await setPodcastVoice(
        ctx,
        body.quality ?? currentQuality(ctx),
        body.key,
        body.disclosurePolicy,
      );
      if (!result.ok) return c.json({ error: result.problem }, 400);
      return c.json(result.status);
    });
    router.delete("/voice/disclosure", async (c) => {
      const res = await setPodcastDisclosurePolicy(runtime.contextFor(LOCAL_USER), "ask");
      if (!res.ok) return c.json({ error: res.problem }, 409);
      return c.json(res.status);
    });
    router.delete("/voice/key", async (c) => c.json(await removeElevenLabsKey(runtime.contextFor(LOCAL_USER))));
    return router;
  },

  onReset: ({ forgetKeys }) => {
    removeAllAudio();
    clearElevenLabsCache({ forgetKey: forgetKeys });
  },
};
