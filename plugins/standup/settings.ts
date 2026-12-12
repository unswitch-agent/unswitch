// Settings & shared ElevenLabs disclosure management for the Standup Comedy plugin.

import { commitPluginSettings, type PluginContext } from "../../server/core/plugins.ts";
import { permissionRevision } from "../../server/security/permission-revision.ts";
import { emit, user } from "../../server/store/db.ts";
import {
  beginVoiceSettings,
  ELEVENLABS_VOICES,
  elevenLabsEnrollment,
  elevenLabsKeyHint,
  getAvailableElevenLabsVoices,
  hasElevenLabsKey,
  isElevenLabsDisclosureTrusted,
  isValidElevenLabsVoiceId,
  verifyAndSaveVoiceKey,
} from "../../server/voice/elevenlabs.ts";
import type { DisclosurePolicy } from "../../shared/types.ts";
import type { StandupStatus } from "./types.ts";

export function currentStandupVoiceId(ctx: PluginContext): string {
  const saved = ctx.getSetting<string>("voiceId");
  return saved && isValidElevenLabsVoiceId(saved) ? saved.trim() : "";
}

export function currentStandupDisclosurePolicy(ctx: PluginContext, liveEnrollment?: string | null): DisclosurePolicy {
  const bucket = user(ctx.userId).pluginSettings.standup;
  if (liveEnrollment !== undefined) {
    return isElevenLabsDisclosureTrusted(bucket, liveEnrollment) ? "trust" : "ask";
  }
  return bucket?.disclosurePolicy === "trust" && Boolean(bucket.disclosureTrustEnrollment) ? "trust" : "ask";
}

export function standupDispatchPolicy(ctx: PluginContext): string {
  const bucket = user(ctx.userId).pluginSettings.standup;
  return JSON.stringify([
    currentStandupDisclosurePolicy(ctx),
    bucket?.disclosureTrustEnrollment ?? null,
    currentStandupVoiceId(ctx),
    bucket ? permissionRevision(bucket) : 0,
  ]);
}

function commitStandupPolicy(
  ctx: PluginContext,
  input: { disclosurePolicy: DisclosurePolicy; enrollment?: string | null; voiceId?: string },
): void {
  const bucket = user(ctx.userId).pluginSettings.standup;
  const nextEnrollment = input.disclosurePolicy === "trust" && input.enrollment ? input.enrollment : undefined;
  const prevTrust = bucket?.disclosurePolicy === "trust" ? bucket.disclosureTrustEnrollment : undefined;
  const nextVoice = input.voiceId !== undefined ? (input.voiceId || undefined) : (currentStandupVoiceId(ctx) || undefined);
  const changed =
    (input.disclosurePolicy === "trust" ? "trust" : "ask") !== (bucket?.disclosurePolicy === "trust" ? "trust" : "ask") ||
    prevTrust !== nextEnrollment ||
    (nextVoice ?? "") !== currentStandupVoiceId(ctx);

  const next = {
    voiceId: nextVoice,
    disclosurePolicy: input.disclosurePolicy === "trust" && nextEnrollment ? "trust" : undefined,
    disclosureTrustEnrollment: nextEnrollment,
  };
  commitPluginSettings(
    ctx.userId,
    "standup",
    next,
    {
      voiceId: nextVoice,
      disclosurePolicy: input.disclosurePolicy === "ask" ? undefined : bucket?.disclosurePolicy,
      disclosureTrustEnrollment: input.disclosurePolicy === "ask" ? undefined : bucket?.disclosureTrustEnrollment,
    },
    { invalidate: changed },
  );
  emit(ctx.userId, { type: "settings", settings: user(ctx.userId).settings });
}

export async function standupStatus(ctx: PluginContext): Promise<StandupStatus> {
  const connected = await hasElevenLabsKey();
  const enrollment = connected ? await elevenLabsEnrollment().catch(() => null) : null;
  const voices = connected ? await getAvailableElevenLabsVoices() : ELEVENLABS_VOICES;
  const savedVoice = currentStandupVoiceId(ctx);
  return {
    disclosurePolicy: isElevenLabsDisclosureTrusted(user(ctx.userId).pluginSettings.standup, enrollment) ? "trust" : "ask",
    voiceId: savedVoice && voices.some((v) => v.id === savedVoice) ? savedVoice : "",
    voices,
    elevenLabs: { connected, keyHint: connected ? await elevenLabsKeyHint() : undefined },
  };
}

export async function updateStandupSettings(
  ctx: PluginContext,
  input: { key?: string; voiceId?: string; disclosurePolicy?: DisclosurePolicy },
): Promise<{ ok: true; status: StandupStatus } | { ok: false; problem: string }> {
  const current = beginVoiceSettings(ctx.userId);
  const changed = { ok: false as const, problem: "Voice settings changed during verification. Open Settings and try again." };
  const key = input.key?.trim();
  if (key) {
    const checked = await verifyAndSaveVoiceKey(key, current, undefined, ctx.userId);
    if (!checked.ok) return { ok: false, problem: checked.problem };
  }
  const connected = await hasElevenLabsKey();
  const enrollment = connected ? await elevenLabsEnrollment().catch(() => null) : null;
  const nextDisclosure = key
    ? (input.disclosurePolicy ?? "ask")
    : (input.disclosurePolicy ?? currentStandupDisclosurePolicy(ctx, enrollment));
  if (nextDisclosure === "trust" && !enrollment) {
    return { ok: false, problem: "Add your ElevenLabs key first." };
  }
  let nextVoice: string | undefined;
  if (input.voiceId !== undefined) {
    const trimmed = input.voiceId.trim();
    if (trimmed && !isValidElevenLabsVoiceId(trimmed)) {
      return { ok: false, problem: "Choose a valid ElevenLabs voice." };
    }
    nextVoice = trimmed;
  }
  if (!current()) return changed;
  commitStandupPolicy(ctx, { disclosurePolicy: nextDisclosure, enrollment, voiceId: nextVoice });
  ctx.notifyCatalogChanged();
  return { ok: true, status: await standupStatus(ctx) };
}

export async function setStandupDisclosurePolicy(
  ctx: PluginContext,
  disclosurePolicy: DisclosurePolicy,
): Promise<{ ok: true; status: StandupStatus } | { ok: false; problem: string }> {
  let enrollment: string | null = null;
  if (disclosurePolicy === "trust") {
    enrollment = await elevenLabsEnrollment().catch(() => null);
    if (!enrollment) {
      return { ok: false, problem: "Add your ElevenLabs key first." };
    }
  }
  beginVoiceSettings(ctx.userId);
  commitStandupPolicy(ctx, { disclosurePolicy, enrollment });
  return { ok: true, status: await standupStatus(ctx) };
}
