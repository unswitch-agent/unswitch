// What the podcast, music and standup plugins share: one ElevenLabs key, and for each plugin a saved choice about
// sending text without asking. The plugins own their script and wording.

import type { Context } from "hono";
import type { DisclosurePlugin } from "../../shared/consent-registry.ts";
import { type RuntimeMessageKey, translator } from "../../shared/messages.ts";
import type { DisclosurePolicy } from "../../shared/types.ts";
import type { ElevenLabsPluginStatus } from "../../shared/voice.ts";
import { BODY_CHARS, cut } from "../connectors/review-card.ts";
import { commitPluginSettings, type PluginContext, type PluginRuntime } from "../core/plugins.ts";
import type { ApprovalRequest, OutboundDisclosure, Review, ToolContext } from "../core/tools.ts";
import { optionalJsonObject } from "../routes/validation.ts";
import { permissionRevision } from "../security/permission-revision.ts";
import { removeAllAudio } from "../store/audio.ts";
import { emit, LOCAL_USER, user } from "../store/db.ts";
import {
  beginVoiceSettings,
  clearElevenLabsCache,
  elevenLabsEnrollment,
  elevenLabsKeyHint,
  elevenLabsPluginDisclosure,
  hasElevenLabsKey,
  isElevenLabsDisclosureTrusted,
  syncElevenLabsStatusFromBroker,
  verifyAndSaveVoiceKey,
} from "./elevenlabs.ts";

type AudioPlugin = Extract<DisclosurePlugin, "podcast" | "standup" | "music">;
type Choice = Record<string, string | undefined>;
type Saved<Status> = { ok: true; status: Status } | { ok: false; problem: string };
/** The card always lets the person trust ElevenLabs with this plugin from then on. */
type AudioCard = ApprovalRequest & Required<Pick<ApprovalRequest, "disclosureTrustTarget">>;
/** The text that leaves the computer, and the card that shows all of it. */
type Outgoing = { outgoing: unknown; card: AudioCard };

interface AudioPluginOptions<Own extends Choice, Status> {
  /** What else the person chose in this plugin. A reviewed call is bound to it. */
  choice: (ctx: PluginContext) => Own;
  /** A choice that sends less takes effect even when it can't be saved. */
  restricts?: (choice: Own) => boolean;
  /** Whether this choice only works with a key. */
  needsKey?: (choice: Own) => boolean;
  /** Reads the plugin's own fields from a settings request. Returns the problem as text. */
  parse?: (body: Record<string, unknown>) => Partial<Own> | string;
  status: (ctx: PluginContext, shared: ElevenLabsPluginStatus) => Status | Promise<Status>;
  missingKey: string;
}

const NO_TRUST = { disclosurePolicy: undefined, disclosureTrustEnrollment: undefined };
const ADD_KEY = { ok: false as const, problem: "Add your ElevenLabs key first." };

export function elevenLabsPlugin<Own extends Choice, Status>(pluginId: AudioPlugin, own: AudioPluginOptions<Own, Status>) {
  const { hooks, enrollmentFor, targetIdentity, card } = elevenLabsPluginDisclosure(pluginId);
  const saved = (ctx: PluginContext) => user(ctx.userId).pluginSettings[pluginId];

  /** Without a live enrollment this is what the person saved. It never proves that the same key is still there. */
  const disclosure = (ctx: PluginContext, live?: string | null): DisclosurePolicy => {
    const enrollment = live === undefined ? saved(ctx)?.disclosureTrustEnrollment : live;
    return isElevenLabsDisclosureTrusted(saved(ctx), typeof enrollment === "string" ? enrollment : null) ? "trust" : "ask";
  };

  const status = async (ctx: PluginContext): Promise<Status> => {
    const connected = await hasElevenLabsKey();
    const enrollment = connected ? await elevenLabsEnrollment().catch(() => null) : null;
    return own.status(ctx, {
      disclosurePolicy: disclosure(ctx, enrollment),
      elevenLabs: { connected, keyHint: connected ? await elevenLabsKeyHint() : undefined },
    });
  };

  const commit = (ctx: PluginContext, policy: DisclosurePolicy, enrollment: string | null, choice: Own) => {
    const bucket = saved(ctx);
    const before = own.choice(ctx);
    const trusted = policy === "trust" && enrollment ? enrollment : undefined;
    const trustedBefore = bucket?.disclosurePolicy === "trust" ? bucket.disclosureTrustEnrollment : undefined;
    const invalidate = policy !== (bucket?.disclosurePolicy === "trust" ? "trust" : "ask") || trusted !== trustedBefore ||
      Object.keys(choice).some((key) => choice[key] !== before[key]);
    commitPluginSettings(
      ctx.userId,
      pluginId,
      { ...choice, disclosurePolicy: trusted && "trust", disclosureTrustEnrollment: trusted },
      {
        ...(own.restricts?.(choice) ? choice : before),
        ...(policy === "ask" ? NO_TRUST : {
          disclosurePolicy: bucket?.disclosurePolicy,
          disclosureTrustEnrollment: bucket?.disclosureTrustEnrollment,
        }),
      },
      { invalidate },
    );
    emit(ctx.userId, { type: "settings", settings: user(ctx.userId).settings });
  };

  const save = async (
    ctx: PluginContext,
    changes: Partial<Own>,
    input: { key?: string; disclosurePolicy?: DisclosurePolicy } = {},
  ): Promise<Saved<Status>> => {
    const current = beginVoiceSettings(ctx.userId);
    const key = input.key?.trim();
    if (key) {
      const checked = await verifyAndSaveVoiceKey(key, current, undefined, ctx.userId);
      if (!checked.ok) return { ok: false, problem: checked.problem };
    }
    const connected = await hasElevenLabsKey();
    const enrollment = connected ? await elevenLabsEnrollment().catch(() => null) : null;
    const choice = { ...own.choice(ctx), ...changes };
    // A new key may belong to another account, so trust in the old one doesn't carry over.
    const policy = input.disclosurePolicy ?? (key ? "ask" : disclosure(ctx, enrollment));
    if (policy === "trust" && !enrollment) return ADD_KEY;
    if (own.needsKey?.(choice) && !connected) return ADD_KEY;
    if (!current()) return { ok: false, problem: "Voice settings changed during verification. Open Settings and try again." };
    commit(ctx, policy, enrollment, choice);
    ctx.notifyCatalogChanged();
    return { ok: true, status: await status(ctx) };
  };

  const setDisclosure = async (ctx: PluginContext, policy: DisclosurePolicy): Promise<Saved<Status>> => {
    const enrollment = policy === "trust" ? await elevenLabsEnrollment().catch(() => null) : null;
    if (policy === "trust" && !enrollment) return ADD_KEY;
    beginVoiceSettings(ctx.userId);
    commit(ctx, policy, enrollment, own.choice(ctx));
    return { ok: true, status: await status(ctx) };
  };

  const reply = async (c: Context, result: Promise<Saved<Status>>, refused: 400 | 409) => {
    const res = await result;
    return res.ok ? c.json(res.status) : c.json({ error: res.problem }, refused);
  };

  return {
    disclosure,
    status,
    save,
    setDisclosure,
    targetIdentity,

    /** Spread into the plugin. */
    lifecycle: {
      disclosure: hooks,
      onBrokerReady: async () => {
        await syncElevenLabsStatusFromBroker();
      },
      onReset: ({ forgetKeys }: { forgetKeys: boolean }) => {
        removeAllAudio();
        clearElevenLabsCache({ forgetKey: forgetKeys });
      },
    },

    dispatchPolicy: (ctx: PluginContext) => {
      const bucket = saved(ctx);
      return JSON.stringify([own.choice(ctx), disclosure(ctx), bucket?.disclosureTrustEnrollment ?? null, bucket ? permissionRevision(bucket) : 0]);
    },

    /** The key generation that was reviewed. The recording may use no other. */
    reviewedEnrollment: (ctx: ToolContext) => {
      const enrollment = enrollmentFor(ctx.reviewedTarget);
      if (!enrollment || enrollment === "missing") throw new Error(own.missingKey);
      return enrollment;
    },

    review: (ctx: PluginContext, tool: ToolContext, build: () => Outgoing): Review => {
      const enrollment = enrollmentFor(tool.reviewedTarget);
      if (!enrollment || enrollment === "missing") return { outcome: "refuse", reason: own.missingKey };
      if (disclosure(ctx, enrollment) === "trust") return { outcome: "allow" };
      try {
        return { outcome: "ask", request: build().card };
      } catch (error) {
        return { outcome: "refuse", reason: error instanceof Error ? error.message : "Invalid script." };
      }
    },

    outbound: (build: () => Outgoing): OutboundDisclosure | undefined => {
      try {
        const { outgoing, card } = build();
        return { destination: "https://api.elevenlabs.io", outgoing, card };
      } catch {
        // The review refuses a script that can't be prepared, and says why.
        return undefined;
      }
    },

    card: (
      locale: string,
      text: string,
      { send, title, length, why }: { send: RuntimeMessageKey; title: [RuntimeMessageKey, string]; length: [RuntimeMessageKey, ...string[]]; why: RuntimeMessageKey },
    ): AudioCard => {
      const t = translator(locale);
      const [lengthLabel, ...facts] = length;
      facts.push(t("plugin.audio.characters", { count: text.length, formatted: text.length.toLocaleString(locale) }));
      return {
        ...card(),
        title: t(send),
        fields: [
          { label: t("plugin.audio.destination"), value: "ElevenLabs (api.elevenlabs.io)" },
          { label: t(title[0]), value: title[1] },
          { label: t(lengthLabel), value: facts.join(" · ") },
          { label: t("plugin.audio.why"), value: t(why) },
        ],
        body: cut(text, BODY_CHARS),
        details: text,
        partial: text.length > BODY_CHARS,
      };
    },

    /** Handlers for the settings panel. The plugin declares the paths. */
    handlers: (runtime: PluginRuntime) => ({
      read: async (c: Context) => c.json(await status(runtime.contextFor(LOCAL_USER))),
      save: async (c: Context) => {
        const body = await optionalJsonObject(c);
        if (!body) return c.json({ error: "Send a JSON object." }, 400);
        const { key, disclosurePolicy } = body;
        if (disclosurePolicy !== undefined && disclosurePolicy !== "ask" && disclosurePolicy !== "trust") {
          return c.json({ error: "Unknown sensitive data policy." }, 400);
        }
        if (key !== undefined && typeof key !== "string") return c.json({ error: "Invalid ElevenLabs key." }, 400);
        const changes = own.parse?.(body) ?? {};
        if (typeof changes === "string") return c.json({ error: changes }, 400);
        const ctx = runtime.contextFor(LOCAL_USER);
        return key === undefined && disclosurePolicy !== undefined && !Object.keys(changes).length
          ? reply(c, setDisclosure(ctx, disclosurePolicy), 409)
          : reply(c, save(ctx, changes, { key, disclosurePolicy }), 400);
      },
      revoke: (c: Context) => reply(c, setDisclosure(runtime.contextFor(LOCAL_USER), "ask"), 409),
    }),
  };
}
