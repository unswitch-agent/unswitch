// Settings & shared ElevenLabs disclosure management for the Music Generator plugin.

import { commitPluginSettings, type PluginContext } from "../../server/core/plugins.ts";
import { permissionRevision } from "../../server/security/permission-revision.ts";
import { emit, user } from "../../server/store/db.ts";
import {
  beginVoiceSettings,
  elevenLabsEnrollment,
  elevenLabsKeyHint,
  hasElevenLabsKey,
  isElevenLabsDisclosureTrusted,
  verifyAndSaveVoiceKey,
} from "../../server/voice/elevenlabs.ts";
import type { DisclosurePolicy } from "../../shared/types.ts";
import type { MusicStatus } from "./types.ts";

export function currentMusicDisclosurePolicy(ctx: PluginContext, liveEnrollment?: string | null): DisclosurePolicy {
  const bucket = user(ctx.userId).pluginSettings.music;
  if (liveEnrollment !== undefined) {
    return isElevenLabsDisclosureTrusted(bucket, liveEnrollment) ? "trust" : "ask";
  }
  return bucket?.disclosurePolicy === "trust" && Boolean(bucket.disclosureTrustEnrollment) ? "trust" : "ask";
}

export function musicDispatchPolicy(ctx: PluginContext): string {
  const bucket = user(ctx.userId).pluginSettings.music;
  return JSON.stringify([
    currentMusicDisclosurePolicy(ctx),
    bucket?.disclosureTrustEnrollment ?? null,
    bucket ? permissionRevision(bucket) : 0,
  ]);
}

function commitMusicPolicy(ctx: PluginContext, disclosurePolicy: DisclosurePolicy, enrollment?: string | null): void {
  const bucket = user(ctx.userId).pluginSettings.music;
  const nextEnrollment = disclosurePolicy === "trust" && enrollment ? enrollment : undefined;
  const prevTrust = bucket?.disclosurePolicy === "trust" ? bucket.disclosureTrustEnrollment : undefined;
  const changed =
    (disclosurePolicy === "trust" ? "trust" : "ask") !== (bucket?.disclosurePolicy === "trust" ? "trust" : "ask") ||
    prevTrust !== nextEnrollment;
  const next = {
    disclosurePolicy: disclosurePolicy === "trust" && nextEnrollment ? "trust" : undefined,
    disclosureTrustEnrollment: nextEnrollment,
  };
  commitPluginSettings(
    ctx.userId,
    "music",
    next,
    {
      disclosurePolicy: disclosurePolicy === "ask" ? undefined : bucket?.disclosurePolicy,
      disclosureTrustEnrollment: disclosurePolicy === "ask" ? undefined : bucket?.disclosureTrustEnrollment,
    },
    { invalidate: changed },
  );
  emit(ctx.userId, { type: "settings", settings: user(ctx.userId).settings });
}

export async function musicStatus(ctx: PluginContext): Promise<MusicStatus> {
  const connected = await hasElevenLabsKey();
  const enrollment = connected ? await elevenLabsEnrollment().catch(() => null) : null;
  return {
    disclosurePolicy: isElevenLabsDisclosureTrusted(user(ctx.userId).pluginSettings.music, enrollment) ? "trust" : "ask",
    elevenLabs: { connected, keyHint: connected ? await elevenLabsKeyHint() : undefined },
  };
}

export async function updateMusicSettings(
  ctx: PluginContext,
  input: { key?: string; disclosurePolicy?: DisclosurePolicy },
): Promise<{ ok: true; status: MusicStatus } | { ok: false; problem: string }> {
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
    : (input.disclosurePolicy ?? currentMusicDisclosurePolicy(ctx, enrollment));
  if (nextDisclosure === "trust" && !enrollment) {
    return { ok: false, problem: "Add your ElevenLabs key first." };
  }
  if (!current()) return changed;
  commitMusicPolicy(ctx, nextDisclosure, enrollment);
  ctx.notifyCatalogChanged();
  return { ok: true, status: await musicStatus(ctx) };
}

export async function setMusicDisclosurePolicy(
  ctx: PluginContext,
  disclosurePolicy: DisclosurePolicy,
): Promise<{ ok: true; status: MusicStatus } | { ok: false; problem: string }> {
  let enrollment: string | null = null;
  if (disclosurePolicy === "trust") {
    enrollment = await elevenLabsEnrollment().catch(() => null);
    if (!enrollment) {
      return { ok: false, problem: "Add your ElevenLabs key first." };
    }
  }
  beginVoiceSettings(ctx.userId);
  commitMusicPolicy(ctx, disclosurePolicy, enrollment);
  return { ok: true, status: await musicStatus(ctx) };
}
