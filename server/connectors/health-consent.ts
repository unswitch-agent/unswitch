import { randomUUID } from "node:crypto";
import type {
  HealthPermissionPolicy,
  HealthProvider,
  HealthReadPolicy,
  ScheduledHealthPolicy,
} from "../../shared/types.ts";
import { commitPluginSettings } from "../core/plugins.ts";
import type { Review, ToolContext, ToolSpec } from "../core/tools.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { emit, flushIfDirty, user } from "../store/db.ts";
import { commitPermission } from "../store/permission-commit.ts";

export type { HealthProvider };

type HealthConnectionProbe = () => Promise<boolean>;
const healthConnectionProbes = new Map<HealthProvider, HealthConnectionProbe>();

export function registerHealthConnectionProbe(provider: HealthProvider, probe: HealthConnectionProbe): void {
  healthConnectionProbes.set(provider, probe);
}

export async function isHealthProviderConnected(provider: HealthProvider): Promise<boolean> {
  const probe = healthConnectionProbes.get(provider);
  return probe ? probe() : false;
}

export function healthReadPolicy(userId: string, provider: HealthProvider): HealthReadPolicy {
  return user(userId).pluginSettings[provider]?.readPolicy === "allow" ? "allow" : "chat";
}

export function scheduledHealthReadPolicy(userId: string, provider: HealthProvider): ScheduledHealthPolicy {
  const raw = user(userId).pluginSettings[provider]?.scheduledReadPolicy;
  return raw === "allow" || raw === "chat" ? raw : "inherit";
}

export function healthPermissionPolicy(userId: string, provider: HealthProvider): HealthPermissionPolicy {
  return {
    readPolicy: healthReadPolicy(userId, provider),
    scheduledReadPolicy: scheduledHealthReadPolicy(userId, provider),
  };
}

export function effectiveHealthReadPolicy(
  userId: string,
  provider: HealthProvider,
  { scheduled = false }: { scheduled?: boolean } = {},
): HealthReadPolicy {
  if (scheduled) {
    const scheduledPolicy = scheduledHealthReadPolicy(userId, provider);
    if (scheduledPolicy !== "inherit") return scheduledPolicy;
  }
  return healthReadPolicy(userId, provider);
}

function healthScheduledRank(readPolicy: HealthReadPolicy, scheduledReadPolicy: ScheduledHealthPolicy): number {
  if (scheduledReadPolicy === "chat") return 0;
  if (scheduledReadPolicy === "inherit") return readPolicy === "allow" ? 1 : 0;
  return 2;
}

export function isHealthPolicyIncrease(
  userId: string,
  provider: HealthProvider,
  patch: { readPolicy?: HealthReadPolicy; scheduledReadPolicy?: ScheduledHealthPolicy },
): boolean {
  const prevRead = healthReadPolicy(userId, provider);
  const prevScheduled = scheduledHealthReadPolicy(userId, provider);
  const nextRead = patch.readPolicy ?? prevRead;
  const nextScheduled = patch.scheduledReadPolicy ?? prevScheduled;
  if (prevRead !== "allow" && nextRead === "allow") return true;
  if (healthScheduledRank(nextRead, nextScheduled) > healthScheduledRank(prevRead, prevScheduled)) return true;
  return false;
}

export function setHealthReadPolicies(
  userId: string,
  provider: HealthProvider,
  patch: { readPolicy?: HealthReadPolicy; scheduledReadPolicy?: ScheduledHealthPolicy },
): HealthPermissionPolicy {
  const prevRead = healthReadPolicy(userId, provider);
  const prevScheduled = scheduledHealthReadPolicy(userId, provider);
  const nextRead = patch.readPolicy ?? prevRead;
  const nextScheduled = patch.scheduledReadPolicy ?? prevScheduled;
  if (nextRead === prevRead && nextScheduled === prevScheduled) {
    flushIfDirty();
    return { readPolicy: prevRead, scheduledReadPolicy: prevScheduled };
  }
  const tighteningRead = prevRead === "allow" && nextRead === "chat";
  const next: Record<string, unknown> = {
    readPolicy: nextRead === "allow" ? "allow" : undefined,
    scheduledReadPolicy: nextScheduled === "inherit" ? undefined : nextScheduled,
    ...(tighteningRead ? { consentGeneration: randomUUID() } : {}),
  };
  const prevRank = healthScheduledRank(prevRead, prevScheduled);
  const nextRank = healthScheduledRank(nextRead, nextScheduled);
  const restrictions: Record<string, unknown> = {
    readPolicy: nextRead === "chat" ? undefined : prevRead === "allow" ? "allow" : undefined,
    scheduledReadPolicy:
      nextRank < prevRank
        ? (nextScheduled === "inherit" ? undefined : nextScheduled)
        : (prevScheduled === "inherit" ? undefined : prevScheduled),
    ...(tighteningRead ? { consentGeneration: next.consentGeneration } : {}),
  };
  commitPluginSettings(userId, provider, next, restrictions, { invalidate: true });
  emit(userId, { type: "settings", settings: user(userId).settings });
  return healthPermissionPolicy(userId, provider);
}

const HEALTH_COPY: Record<HealthProvider, { en: { title: string; allows: string }; pt: { title: string; allows: string } }> = {
  garmin: {
    en: {
      title: "Share your Garmin health data in this chat?",
      allows: "Reading any of your Garmin health and fitness data for the rest of this chat, without asking again",
    },
    pt: {
      title: "Compartilhar seus dados de saúde da Garmin nesta conversa?",
      allows: "Ler qualquer um dos seus dados de saúde e treino da Garmin pelo restante desta conversa, sem perguntar novamente",
    },
  },
  oura: {
    en: {
      title: "Share your Oura health data in this chat?",
      allows: "Reading any of your Oura health and profile data for the rest of this chat, without asking again",
    },
    pt: {
      title: "Compartilhar seus dados de saúde da Oura nesta conversa?",
      allows: "Ler qualquer um dos seus dados de saúde e perfil da Oura pelo restante desta conversa, sem perguntar novamente",
    },
  },
};

export function reviewHealthRead(provider: HealthProvider, label: string, ctx: ToolContext): Review {
  if (effectiveHealthReadPolicy(ctx.userId, provider, { scheduled: ctx.scheduled }) === "allow") {
    return { outcome: "allow", readOnly: true };
  }
  const scope = healthScope(ctx.userId, provider);
  const state = user(ctx.userId);
  if (state.chats.find((chat) => chat.id === ctx.chatId)?.readGrants?.includes(scope)) {
    return { outcome: "allow", readOnly: true };
  }
  const pt = state.settings.locale === "pt-BR";
  const copy = HEALTH_COPY[provider][pt ? "pt" : "en"];
  const providerLabel = provider === "garmin" ? "Garmin Connect" : "Oura Ring";
  return {
    outcome: "ask",
    chatGrant: scope,
    request: {
      kind: "share",
      app: provider,
      title: copy.title,
      fields: pt
        ? [
            { label: "Permite", value: copy.allows },
            { label: "Pedido agora", value: label },
            { label: "Enviado para", value: "Seu provedor de modelo de IA escolhido, como parte desta conversa" },
            { label: "Salvo em", value: "Histórico local desta conversa neste computador (state.json)" },
          ]
        : [
            { label: "Allows", value: copy.allows },
            { label: "Asked for now", value: label },
            { label: "Sent to", value: "Your chosen AI model provider, as part of this conversation" },
            { label: "Saved in", value: "This chat's local history on this computer (state.json)" },
          ],
      noAlways: false,
      healthReadTarget: { provider, label: providerLabel },
    },
  };
}

export function withHealthGate(provider: HealthProvider, specs: ToolSpec[]): ToolSpec[] {
  return specs.map((spec) => ({
    ...spec,
    app: provider,
    readsPrivateData: spec.readsPrivateData ?? true,
    readsUntrustedExternal: spec.readsUntrustedExternal ?? true,
    targetIdentity: (_args, ctx) => healthScope(ctx.userId, provider),
    dispatchPolicyKey: ctx => {
      const scope = healthScope(ctx.userId, provider);
      const policy = effectiveHealthReadPolicy(ctx.userId, provider, { scheduled: ctx.scheduled });
      const chatGranted = user(ctx.userId).chats.find(chat => chat.id === ctx.chatId)?.readGrants?.includes(scope) ?? false;
      return JSON.stringify([scope, policy, chatGranted]);
    },
    review: (_args, ctx) => reviewHealthRead(provider, spec.label, ctx),
  }));
}

export function healthScope(userId: string, provider: HealthProvider): string {
  const settings = user(userId).pluginSettings[provider];
  if (typeof settings?.consentGeneration === "string") {
    return "health:" + provider + ":" + settings.consentGeneration;
  }
  const generation = randomUUID();
  commitPluginSettings(userId, provider, { consentGeneration: generation }, { consentGeneration: generation });
  return "health:" + provider + ":" + generation;
}

export function revokeHealthAccess(
  userId: string,
  provider: HealthProvider,
  chatId?: string,
  options: { resetPolicy?: boolean } = {},
) {
  const state = user(userId);
  const prefix = "health:" + provider + ":";
  for (const chat of state.chats) {
    if ((chatId && chat.id !== chatId) || !chat.readGrants?.length) continue;
    const removed = chat.readGrants.filter((grant) => grant.startsWith(prefix));
    if (!removed.length) continue;
    const nextGrants = chat.readGrants.filter((grant) => !grant.startsWith(prefix));
    const nextRevs = { ...chat.readGrantRevisions };
    for (const grant of removed) nextRevs[grant] = (nextRevs[grant] ?? 0) + 1;
    const bucket = state.pluginSettings[provider];
    if (bucket) invalidatePendingSends(bucket);
    commitPermission(chat, { readGrants: nextGrants, readGrantRevisions: nextRevs }, { readGrants: nextGrants, readGrantRevisions: nextRevs });
  }
  if (!chatId) {
    const nextGeneration = randomUUID();
    const shouldResetPolicy = options.resetPolicy !== false;
    const hadPolicy =
      shouldResetPolicy &&
      (state.pluginSettings[provider]?.readPolicy !== undefined || state.pluginSettings[provider]?.scheduledReadPolicy !== undefined);
    const patch: Record<string, unknown> = shouldResetPolicy
      ? { consentGeneration: nextGeneration, readPolicy: undefined, scheduledReadPolicy: undefined }
      : { consentGeneration: nextGeneration };
    commitPluginSettings(userId, provider, patch, patch);
    if (hadPolicy) emit(userId, { type: "settings", settings: state.settings });
  }
}

export function healthChats(userId: string, provider: HealthProvider) {
  const scope = healthScope(userId, provider);
  return user(userId).chats.filter(chat => chat.readGrants?.includes(scope)).map(({ id, title }) => ({ id, title }));
}

export interface DesktopReadGrantView {
  chatId: string;
  chatTitle: string;
  target: string;
  label: string;
}

export interface DesktopFullControlGrantView {
  chatId: string;
  chatTitle: string;
  destination?: string;
}

interface DesktopReadConsentHooks {
  list: () => { chatId: string; targets: { id: string; label: string }[] }[];
  revoke: (chatId: string, target?: string) => boolean;
  listFullControl?: () => { chatId: string; destination?: string }[];
  revokeFullControl?: (chatId: string) => boolean;
}

let desktopHooks: DesktopReadConsentHooks | null = null;
export interface DesktopModelConsent { id: string; destination?: string }
type DesktopFullControlHook = (chatId: string) => DesktopModelConsent | undefined;
let desktopFullControlHook: DesktopFullControlHook | null = null;

export function registerDesktopReadConsentHooks(hooks: DesktopReadConsentHooks): void {
  desktopHooks = hooks;
}

export function registerDesktopFullControlHook(check: DesktopFullControlHook | null): DesktopFullControlHook | null {
  const previous = desktopFullControlHook;
  desktopFullControlHook = check;
  return previous;
}

export function hasDesktopFullControlConsent(chatId: string): boolean {
  return Boolean(desktopFullControlHook?.(chatId));
}

export function desktopModelConsent(chatId: string, destination: string): string | undefined {
  const grant = desktopFullControlHook?.(chatId);
  return grant?.destination === destination ? grant.id : undefined;
}

export function listDesktopReadGrants(userId: string): DesktopReadGrantView[] {
  if (!desktopHooks) return [];
  const chats = new Map(user(userId).chats.map((c) => [c.id, c.title]));
  const out: DesktopReadGrantView[] = [];
  for (const entry of desktopHooks.list()) {
    const chatTitle = chats.get(entry.chatId);
    if (chatTitle === undefined) continue;
    for (const target of entry.targets) {
      out.push({ chatId: entry.chatId, chatTitle, target: target.id, label: target.label });
    }
  }
  return out;
}

export const MAX_HEALTH_TOOL_OUTPUT_CHARS = 40_000;

/** Serializes a health connector tool payload and caps its length to protect model context size. */
export function capHealthJson(providerLabel: string, data: unknown): string {
  const raw = JSON.stringify(data, null, 2);
  const capped = raw.length > MAX_HEALTH_TOOL_OUTPUT_CHARS
    ? `${raw.slice(0, MAX_HEALTH_TOOL_OUTPUT_CHARS)}\n[${providerLabel} response truncated at ${MAX_HEALTH_TOOL_OUTPUT_CHARS.toLocaleString()} characters.]`
    : raw;
  return wrapUntrusted("health", capped, providerLabel);
}

export interface SettledHealthEndpoint {
  data?: unknown;
  note?: string;
}

/**
 * Resolves a parallel batch of read-only health endpoints without masking aborts, permission
 * revocations, auth/transport errors, or total batch failure as benign `{ note }` payloads.
 */
export async function settleHealthEndpoints<K extends string>(
  entries: readonly (readonly [K, Promise<unknown>])[],
  options: {
    signal?: AbortSignal;
    /** Return a friendly note ONLY for expected soft misses (e.g. 404 or Oura per-scope 403). Return undefined to re-throw immediately. */
    softErrorNote: (err: unknown) => string | undefined;
    unwrap?: (value: unknown) => unknown;
    /** Re-throw the first error when every requested endpoint failed (default true). */
    requireAnySuccess?: boolean;
  },
): Promise<Record<K, SettledHealthEndpoint>> {
  const out = {} as Record<K, SettledHealthEndpoint>;
  if (!entries.length) return out;
  const settled = await Promise.allSettled(entries.map(([, promise]) => promise));
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new Error("Request aborted.");
  }
  let succeeded = 0;
  let firstRejection: unknown;
  let sawRejection = false;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const res = settled[i];
    if (!entry || !res) continue;
    const [key] = entry;
    if (res.status === "fulfilled") {
      succeeded++;
      out[key] = { data: options.unwrap ? options.unwrap(res.value) : res.value };
      continue;
    }
    if (!sawRejection) {
      firstRejection = res.reason;
      sawRejection = true;
    }
    const note = options.softErrorNote(res.reason);
    if (note === undefined) throw res.reason;
    out[key] = { note };
  }
  if ((options.requireAnySuccess ?? true) && succeeded === 0 && sawRejection) {
    throw firstRejection;
  }
  return out;
}

export function listDesktopFullControlGrants(userId: string): DesktopFullControlGrantView[] {
  if (!desktopHooks?.listFullControl) return [];
  const chats = new Map(user(userId).chats.map((c) => [c.id, c.title]));
  const out: DesktopFullControlGrantView[] = [];
  for (const entry of desktopHooks.listFullControl()) {
    const chatTitle = chats.get(entry.chatId);
    if (chatTitle === undefined) continue;
    out.push({ chatId: entry.chatId, chatTitle, destination: entry.destination });
  }
  return out;
}

export function revokeDesktopReadGrant(userId: string, chatId: string, target?: string): boolean {
  if (!desktopHooks) return false;
  const state = user(userId);
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return false;
  const bucket = state.pluginSettings.fastforward;
  if (bucket) invalidatePendingSends(bucket);
  return desktopHooks.revoke(chatId, target);
}

export function revokeDesktopFullControlGrant(userId: string, chatId: string): boolean {
  if (!desktopHooks?.revokeFullControl) return false;
  const state = user(userId);
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return false;
  const bucket = state.pluginSettings.fastforward;
  if (bucket) invalidatePendingSends(bucket);
  return desktopHooks.revokeFullControl(chatId);
}
