// Settings & secret management for the Podcast plugin.

import { permissionRevision } from "../../server/security/permission-revision.ts";
import type { DisclosurePolicy } from "../../shared/types.ts";
import { commitPluginSettings, type PluginContext } from "../../server/core/plugins.ts";
import { emit, user } from "../../server/store/db.ts";
import {
  beginVoiceSettings,
  deleteElevenLabsKey,
  elevenLabsEnrollment,
  elevenLabsKeyHint,
  hasElevenLabsKey,
  isElevenLabsDisclosureTrusted,
  verifyAndSaveVoiceKey,
} from "../../server/voice/elevenlabs.ts";
import { LOCAL_SYNTHESIS } from "../../server/voice/config.mjs";
import { voiceStatus } from "../../server/voice/engine.ts";
import type { PodcastQuality, PodcastVoiceStatus } from "./types.ts";

export function currentQuality(ctx: PluginContext): PodcastQuality {
  return ctx.getSetting<PodcastQuality>("quality") === "hyper" ? "hyper" : "standard";
}

export function currentDisclosurePolicy(ctx: PluginContext, liveEnrollment?: string | null): DisclosurePolicy {
  const bucket = user(ctx.userId).pluginSettings.podcast;
  if (liveEnrollment !== undefined) {
    return isElevenLabsDisclosureTrusted(bucket, liveEnrollment) ? "trust" : "ask";
  }
  return bucket?.disclosurePolicy === "trust" && (currentQuality(ctx) !== "hyper" || Boolean(bucket.disclosureTrustEnrollment))
    ? "trust"
    : "ask";
}

export function podcastDispatchPolicy(ctx: PluginContext) {
  const bucket = user(ctx.userId).pluginSettings.podcast;
  return JSON.stringify([currentQuality(ctx), currentDisclosurePolicy(ctx), bucket?.disclosureTrustEnrollment ?? null, bucket ? permissionRevision(bucket) : 0]);
}

function setRecordingPolicy(ctx: PluginContext, quality: PodcastQuality, disclosurePolicy: DisclosurePolicy, enrollment?: string | null) {
  const bucket = user(ctx.userId).pluginSettings.podcast;
  const nextEnrollment = disclosurePolicy === "trust" && enrollment ? enrollment : undefined;
  const prevTrust = bucket?.disclosurePolicy === "trust" ? bucket.disclosureTrustEnrollment : undefined;
  const changed =
    currentQuality(ctx) !== quality ||
    (disclosurePolicy === "trust" ? "trust" : "ask") !== (bucket?.disclosurePolicy === "trust" ? "trust" : "ask") ||
    prevTrust !== nextEnrollment;
  const next = {
    quality,
    disclosurePolicy: disclosurePolicy === "trust" && nextEnrollment ? "trust" : undefined,
    disclosureTrustEnrollment: nextEnrollment,
  };
  commitPluginSettings(
    ctx.userId,
    "podcast",
    next,
    {
      quality: quality === "standard" ? quality : currentQuality(ctx),
      disclosurePolicy: disclosurePolicy === "ask" ? undefined : bucket?.disclosurePolicy,
      disclosureTrustEnrollment: disclosurePolicy === "ask" ? undefined : bucket?.disclosureTrustEnrollment,
    },
    { invalidate: changed },
  );
  emit(ctx.userId, { type: "settings", settings: user(ctx.userId).settings });
}

export async function podcastVoiceStatus(ctx: PluginContext): Promise<PodcastVoiceStatus> {
  const connected = await hasElevenLabsKey();
  const enrollment = connected ? await elevenLabsEnrollment().catch(() => null) : null;
  return {
    quality: currentQuality(ctx),
    disclosurePolicy: isElevenLabsDisclosureTrusted(user(ctx.userId).pluginSettings.podcast, enrollment) ? "trust" : "ask",
    elevenLabs: { connected, keyHint: connected ? await elevenLabsKeyHint() : undefined },
    localVoiceAvailable: LOCAL_SYNTHESIS,
    localVoiceReady: LOCAL_SYNTHESIS && voiceStatus(ctx.locale, { requireSynthesis: true }).downloaded,
  };
}

export async function setPodcastVoice(
  ctx: PluginContext,
  quality: PodcastQuality,
  newKey?: string,
  disclosurePolicy?: DisclosurePolicy,
): Promise<{ ok: true; status: PodcastVoiceStatus } | { ok: false; problem: string }> {
  const current = beginVoiceSettings(ctx.userId);
  const changed = { ok: false as const, problem: "Voice settings changed during verification. Open Settings and try again." };
  const key = newKey?.trim();
  if (key) {
    const checked = await verifyAndSaveVoiceKey(key, current, undefined, ctx.userId);
    if (!checked.ok) return { ok: false, problem: checked.problem };
  }
  const connected = await hasElevenLabsKey();
  if (quality === "hyper" && !connected) {
    return { ok: false, problem: "Add your ElevenLabs key first." };
  }
  const enrollment = connected ? await elevenLabsEnrollment().catch(() => null) : null;
  // Replacing the ElevenLabs key resets standing disclosure trust unless explicitly re-confirmed.
  const nextDisclosure = key ? (disclosurePolicy ?? "ask") : (disclosurePolicy ?? currentDisclosurePolicy(ctx, enrollment));
  if (nextDisclosure === "trust" && !enrollment) {
    return { ok: false, problem: "Add your ElevenLabs key first." };
  }
  if (!current()) return changed;
  setRecordingPolicy(ctx, quality, nextDisclosure, enrollment);
  ctx.notifyCatalogChanged();
  return { ok: true, status: await podcastVoiceStatus(ctx) };
}

export async function setPodcastDisclosurePolicy(
  ctx: PluginContext,
  disclosurePolicy: DisclosurePolicy,
): Promise<{ ok: true; status: PodcastVoiceStatus } | { ok: false; problem: string }> {
  let enrollment: string | null = null;
  if (disclosurePolicy === "trust") {
    enrollment = await elevenLabsEnrollment().catch(() => null);
    if (!enrollment) {
      return { ok: false, problem: "Add your ElevenLabs key first." };
    }
  }
  beginVoiceSettings(ctx.userId);
  setRecordingPolicy(ctx, currentQuality(ctx), disclosurePolicy, enrollment);
  return { ok: true, status: await podcastVoiceStatus(ctx) };
}

export async function removeElevenLabsKey(ctx: PluginContext): Promise<PodcastVoiceStatus> {
  await deleteElevenLabsKey(ctx.userId);
  ctx.notifyCatalogChanged();
  return podcastVoiceStatus(ctx);
}
