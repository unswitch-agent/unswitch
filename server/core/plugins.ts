import { commitPermission } from "../store/permission-commit.ts";
import { createHash } from "node:crypto";
import { isLookupDisclosurePlugin, type LookupDisclosurePlugin } from "../../shared/consent-registry.ts";
import { invalidatePendingSends, permissionRevision } from "../security/permission-revision.ts";
// Code-backed plugin SDK & unified skills+plugins catalog manager.
//
// Skills (`skills/<id>/SKILL.md`) are declarative and run zero code.
// Plugins (`plugins/<id>/server.ts`) implement `HarnessPlugin` to add tools, HTTP routes,
// dynamic instructions, persistent settings, and optional UI panels—all without leaking
// plugin-specific logic into core runtime files.

import type { Hono } from "hono";
import { canonicalSkillCategory, foldSearchText, skillCategoryOrder } from "../../shared/skill-categories.ts";
import type { PluginId } from "../../shared/capabilities.ts";
import { type ConnectionRequirement, requirementApps, resolveRequirement } from "../../shared/connection-requirements.ts";
import type { ExtensionKind, ExtensionSource, ModelDisclosureCategory, Plugin, PluginState } from "../../shared/types.ts";
import { semanticCatalogSearch, type CatalogItem } from "../memory/search.ts";
import { canScheduleConnector } from "../schedules/connectors.ts";
import { emit, generation, LOCAL_USER, user, type UserState } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import { pluginLocale, type PluginLocaleOverlay } from "./plugin-locales.ts";
import { discoverSkills, readAllSkillReferences, readSkillReference, type LoadedSkill } from "./skills.ts";
import { registerToolProvider, type ToolSpec } from "./tools.ts";

export interface PluginManifest {
  id: string;
  name: string;
  description: string;
  category: string;
  /** Optional keywords for local catalog & UI search. */
  tags?: string[];
  version: string;
  publisher: string;
  requires: ConnectionRequirement[];
  defaultEnabled?: boolean;
  /**
   * An idea being tried out, which may be removed again. It exists only while Settings → Experimental is on,
   * is listed there instead of under Skills & Plugins, and never starts out enabled. See plugins/README.md.
   */
  experimental?: boolean;
  /**
   * When true, the plugin's instructions are discovered on demand via `search_skills` / `load_skill`
   * instead of being injected into every system prompt (designed for scalable / Python-backed plugins).
   */
  discoverable?: boolean;
  about?: string;
  does?: string[];
  examples?: string[];
  adds?: string;
  /** True when the plugin registers a frontend settings panel via registerPluginSettings(). */
  hasSettings?: boolean;
  /** Optional localized metadata keyed by locale code (e.g. "pt-BR"). */
  locales?: Record<string, PluginLocaleOverlay>;
  /** Explicit scheduled default for built-in plugins (`shared/capabilities.ts`). */
  scheduledDefault?: boolean;
  /** Model disclosure category contributed by this plugin's outputs, or `null` when none. */
  modelDisclosureCategory?: ModelDisclosureCategory | null;
  /** True when calling tools with `live: true` sends outgoing tool args to an external plugin backend without `outboundDisclosure`. */
  externalDestination?: boolean;
  /** True for desktop automation plugins governed by desktop full-control model grants. */
  desktopModelGrant?: boolean;
}

export interface BuiltInPluginManifest extends PluginManifest {
  id: PluginId;
  scheduledDefault: boolean;
  modelDisclosureCategory: ModelDisclosureCategory | null;
  externalDestination: boolean;
}

export interface PluginDisclosureHooks {
  isTrusted: (state: UserState, reviewedTarget?: string) => boolean;
  /** Bind a saved decision to the target shown at review. Reject a stale or missing enrollment. */
  applyTrust: (userId: string, reviewedTarget: string | undefined, current?: () => boolean) => Promise<void> | void;
}

export interface PluginContext {
  userId: string;
  locale: string;
  getSetting: <T = unknown>(key: string) => T | undefined;
  setSetting: (key: string, value: unknown) => void;
  notifyCatalogChanged: () => void;
}

export interface PluginRuntime {
  contextFor: (userId: string) => PluginContext;
}

export interface HarnessPlugin<M extends PluginManifest = PluginManifest> {
  manifest: M;
  /** Returns the exact instructions given to the assistant while enabled. */
  instructions: (ctx: PluginContext) => string;
  /** Optional tools contributed by this plugin while enabled. Routed through RunSession.gate(). */
  tools?: (ctx: PluginContext) => ToolSpec[];
  /** Optional Hono sub-router mounted automatically at /api/plugins/<id>/*. */
  routes?: (runtime: PluginRuntime) => Hono;
  /** Optional POST sub-paths under /api/plugins/<id> permitted while disabled (e.g. local settings or emergency stop). */
  allowDisabledPostPaths?: readonly string[];
  /** Optional browser-facing OAuth callback sub-router mounted at /oauth/<id>/* (must verify cryptographic state). */
  publicRoutes?: (runtime: PluginRuntime) => Hono;
  /** Optional hook called once after the broker channel is ready, before startup sync. */
  onBrokerReady?: () => Promise<void> | void;
  /** Optional hook called once on runtime startup when the plugin is enabled. */
  onStart?: (ctx: PluginContext) => Promise<void> | void;
  /** Optional hook called when the user switches UI locale while this plugin is enabled. */
  onLocaleChanged?: (ctx: PluginContext) => Promise<void> | void;
  /** Optional hook called whenever the user enables or disables this plugin. */
  onToggle?: (ctx: PluginContext, enabled: boolean) => Promise<void> | void;
  /** Optional hook called when a tool call begins in a chat run. */
  onToolStart?: (chatId: string, toolName: string, spec?: ToolSpec) => Promise<void> | void;
  /** Optional hook called when an app connection becomes ready during an active chat run. */
  onConnectionReady?: (chatId: string, app: string) => Promise<void> | void;
  /** Optional hook called when a chat enters or leaves a user-facing approval/connect prompt wait. */
  onUserPromptWaiting?: (chatId: string, waiting: boolean, resuming?: boolean) => Promise<void> | void;
  /** Optional hook called when any chat run finishes or is stopped (for session cleanup). */
  onRunEnd?: (chatId: string) => Promise<void> | void;
  /** Optional cleanup hook when a chat is deleted. */
  onChatDeleted?: (chatId: string) => Promise<void> | void;
  /** Optional cleanup hook when the user resets all local data. */
  onReset?: (options: { forgetKeys: boolean }) => Promise<void> | void;
  /** Optional check returning true while this enabled plugin still needs user setup (e.g. an API key). */
  needsSetup?: (ctx: PluginContext) => boolean;
  /** Optional disclosure trust check & grant persistence for plugins that send content externally. */
  disclosure?: PluginDisclosureHooks;
  /** Optional concise bullet injected under "# How to work" or "# This turn is spoken" when this plugin is ready. */
  formattingGuidance?: (opts: { minimal: boolean; voice?: boolean }) => string;
}

export type BuiltInHarnessPlugin = HarnessPlugin<BuiltInPluginManifest>;

const registeredPlugins = new Map<string, HarnessPlugin>();

export function registerPlugin(plugin: HarnessPlugin): void {
  registeredPlugins.set(plugin.manifest.id, plugin);
}

export function getPlugin(id: string): HarnessPlugin | undefined {
  return registeredPlugins.get(id);
}

export function allPlugins(): HarnessPlugin[] {
  return [...registeredPlugins.values()];
}

export function pluginContextFor(userId: string, pluginId: string): PluginContext {
  return {
    userId,
    locale: user(userId).settings.locale,
    getSetting: <T = unknown>(key: string) => user(userId).pluginSettings[pluginId]?.[key] as T | undefined,
    setSetting: (key: string, value: unknown) => {
      if (["constructor", "prototype", "__proto__"].includes(key)) throw new Error("Invalid setting key.");
      const state = user(userId);
      const bucket = (state.pluginSettings[pluginId] ??= {});
      invalidatePendingSends(bucket);
      commitPermission(bucket, { [key]: value });
    },
    notifyCatalogChanged: () => publishExtensions(userId),
  };
}

/** Commits permission-sensitive plugin settings atomically and invalidates in-flight sends. */
export function commitPluginSettings(
  userId: string,
  pluginId: string,
  next: Record<string, unknown>,
  restrictions: Record<string, unknown> = {},
  options?: { invalidate?: boolean },
): Record<string, unknown> {
  const bucket = (user(userId).pluginSettings[pluginId] ??= {});
  if (options?.invalidate !== false) invalidatePendingSends(bucket);
  // Discard stale trust in the same commit that replaces the account,
  // credential, collection period or health consent generation.
  if (isLookupDisclosurePlugin(pluginId) && bucket.disclosurePolicy === "trust" &&
      ["accountId", "enrollment", "readSince", "consentGeneration"].some(key =>
        Object.hasOwn(next, key) && bucket[key] !== next[key])) {
    next = { ...next, ...clearLookupDisclosure };
    restrictions = { ...restrictions, ...clearLookupDisclosure };
  }
  commitPermission(bucket, next, restrictions);
  return bucket;
}

/** False for an experiment while Settings → Experimental is off. It then counts as not being there. */
function isOffered(userId: string, plugin: HarnessPlugin | undefined): boolean {
  return !plugin?.manifest.experimental || user(userId).settings.experimental === true;
}

function isEnabled(userId: string, id: string, defaultEnabled: boolean): boolean {
  const choices = user(userId).enabledExtensions;
  const plugin = registeredPlugins.get(id);
  if (plugin?.manifest.experimental) return isOffered(userId, plugin) && Object.hasOwn(choices, id) && choices[id] === true;
  return Object.hasOwn(choices, id) ? choices[id] === true : defaultEnabled;
}

const clearLookupDisclosure = { disclosurePolicy: undefined, disclosureTrustEnrollment: undefined };

// A pending call must match the exact snapshot. Reusable trust belongs
// to the enrolled collection, independent of which rows are returned.
export function lookupSnapshotTarget(enrollment: readonly unknown[], snapshot: readonly unknown[]) {
  const hash = (value: readonly unknown[]) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  return "lookup-snapshot:" + hash(enrollment) + ":" + hash(snapshot);
}

function lookupBinding(id: LookupDisclosurePlugin, target: string) {
  const stable = /^lookup-snapshot:([a-f0-9]{64}):[a-f0-9]{64}$/.exec(target);
  return createHash("sha256").update(JSON.stringify([id, stable ? ["collection", stable[1]] : target])).digest("hex");
}

export function lookupDisclosureGranted(state: UserState, id: LookupDisclosurePlugin, target?: string) {
  const owner = state.pluginSettings[id];
  return !!target && owner?.disclosurePolicy === "trust" && owner.disclosureTrustEnrollment === lookupBinding(id, target);
}

/** Called after verifying the plugin's target again, or with no target to revoke. */
export function setLookupDisclosure(userId: string, id: LookupDisclosurePlugin, target?: string) {
  if (target && !hasActiveExtension(userId, id)) throw new Error("The linked account changed.");
  commitPluginSettings(userId, id, target
    ? { disclosurePolicy: "trust", disclosureTrustEnrollment: lookupBinding(id, target) }
    : clearLookupDisclosure, target ? {} : clearLookupDisclosure);
  publishExtensions(userId);
}

function extensionState(userId: string, id: string, defaultEnabled: boolean, requires: ConnectionRequirement[]): PluginState {
  if (!isEnabled(userId, id, defaultEnabled)) return "available";
  const { connections } = user(userId);
  return requires.every(req => resolveRequirement(req, connections).ready.length > 0) ? "ready" : "needs-attention";
}

function isScheduleEligible(userId: string, kind: ExtensionKind, id: string, requires: ConnectionRequirement[]): boolean {
  const state = user(userId);
  if (!canScheduleConnector(state, kind === "plugin" ? id : "skills")) return false;
  return requires.every(req => resolveRequirement(req, state.connections).ready.some(c =>
    canScheduleConnector(state, c.app) && (c.connector !== "composio" || canScheduleConnector(state, "composio"))));
}

function skillToPlugin(userId: string, s: LoadedSkill, includeDetails: boolean): Plugin {
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    kind: "skill",
    source: s.source,
    category: s.category,
    categoryId: s.categoryId,
    tags: s.tags.length ? s.tags : undefined,
    version: s.version,
    publisher: s.publisher,
    license: s.license,
    attribution: s.attribution,
    requires: s.requires,
    state: extensionState(userId, s.id, s.defaultEnabled, s.requires),
    about: s.about,
    does: s.does,
    examples: s.examples,
    referenceNames: s.referenceNames.length ? s.referenceNames : undefined,
    ...(includeDetails
      ? {
          instructions: s.instructions,
          references: s.referenceNames.length ? readAllSkillReferences(s.dir) : undefined,
        }
      : {}),
  };
}

function harnessPluginToPlugin(userId: string, plugin: HarnessPlugin, locale: string): Plugin {
  const m = plugin.manifest;
  const ctx = pluginContextFor(userId, m.id);
  const loc = pluginLocale(m.locales, locale);
  const state = extensionState(userId, m.id, Boolean(m.defaultEnabled), m.requires);
  const tags = [...new Set([...(m.tags ?? []), ...(loc?.tags ?? [])])];
  return {
    id: m.id,
    name: loc?.name ?? m.name,
    description: loc?.description ?? m.description,
    kind: "plugin",
    source: "built-in",
    category: loc?.category ?? m.category,
    categoryId: "plugins",
    tags: tags.length ? tags : undefined,
    version: m.version,
    publisher: m.publisher,
    requires: m.requires,
    state,
    about: loc?.about ?? m.about,
    does: loc?.does ?? m.does,
    examples: loc?.examples ?? m.examples,
    adds: loc?.adds ?? m.adds,
    hasSettings: m.hasSettings,
    ...(m.experimental ? { experimental: true } : {}),
    ...(isLookupDisclosurePlugin(m.id) && user(userId).pluginSettings[m.id]?.disclosurePolicy === "trust"
      ? { lookupDisclosureTrusted: true } : {}),
    needsSetup: state === "ready" && plugin.needsSetup ? plugin.needsSetup(ctx) : undefined,
    instructions: plugin.instructions(ctx),
  };
}

/**
 * Returns the live, localized catalog of all declarative skills and code-backed plugins.
 * Skill bodies (`instructions` and `references`) are omitted here to keep bootstrap and SSE
 * updates lightweight; open a skill's details via `getExtensionDetail()` / `GET /api/plugins/:id`.
 */
export function listExtensions(userId: string): Plugin[] {
  const locale = user(userId).settings.locale;
  const skills: Plugin[] = discoverSkills(locale, {}, registeredPlugins.keys()).map((s) => skillToPlugin(userId, s, false));
  const plugins: Plugin[] = allPlugins().filter((plugin) => isOffered(userId, plugin)).map((plugin) => harnessPluginToPlugin(userId, plugin, locale));
  return [...skills, ...plugins];
}

/** Returns full details (including exact instructions and bundled reference guides) for one skill or plugin. */
export function getExtensionDetail(userId: string, id: string): Plugin | null {
  const locale = user(userId).settings.locale;
  const plugin = registeredPlugins.get(id);
  if (plugin) return isOffered(userId, plugin) ? harnessPluginToPlugin(userId, plugin, locale) : null;
  const skill = discoverSkills(locale, {}, registeredPlugins.keys()).find((s) => s.id === id);
  return skill ? skillToPlugin(userId, skill, true) : null;
}

export function publishExtensions(userId: string): Plugin[] {
  const list = listExtensions(userId);
  emit(userId, { type: "plugins", plugins: list });
  return list;
}

const toggling = new Set<string>();

/** Keep dispatch disabled until the plugin has finished applying a permission change. */
async function applyExtensionChoice(userId: string, id: string, enabled: boolean): Promise<void> {
  const state = user(userId);
  const owner = state.pluginSettings[id] ??= {};
  invalidatePendingSends(owner);
  // A failed save leaves the switch off. Still run host capability cleanup on removal.
  const off = { [id]: false };
  if (!enabled) {
    try { commitPermission(state.enabledExtensions, off, off); }
    finally { await registeredPlugins.get(id)?.onToggle?.(pluginContextFor(userId, id), false); }
  } else {
    commitPermission(state.enabledExtensions, off, off);
    await registeredPlugins.get(id)?.onToggle?.(pluginContextFor(userId, id), true);
    commitPermission(state.enabledExtensions, { [id]: true });
  }
}

export async function setExtensionEnabledAsync(userId: string, id: string, enabled: boolean): Promise<Plugin | null> {
  if (!listExtensions(userId).some(p => p.id === id)) return null;
  const key = JSON.stringify([userId, id]);
  if (toggling.has(key)) throw new Error("Another change to this plugin is in progress.");
  toggling.add(key);
  try {
    await applyExtensionChoice(userId, id, enabled);
  } catch (error) {
    publishExtensions(userId);
    throw error;
  } finally {
    toggling.delete(key);
  }
  return publishExtensions(userId).find(p => p.id === id) ?? null;
}

/**
 * Turns Settings → Experimental on or off. Off stops every experiment that is running but remembers which ones
 * were on, and on starts those again. Returns the names of experiments whose own hook failed. One that could not
 * start stays off. One that could not stop cleanly can no longer be used either.
 */
export async function setExperimentalAsync(userId: string, on: boolean): Promise<string[]> {
  const state = user(userId);
  if ((state.settings.experimental === true) === on) return [];
  const ids = allPlugins().filter(p => p.manifest.experimental).map(p => p.manifest.id);
  const keys = ids.map(id => JSON.stringify([userId, id]));
  if (keys.some(key => toggling.has(key))) throw new Error("Another change to an experiment is in progress.");
  for (const key of keys) toggling.add(key);
  const chosen = ids.filter(id => state.enabledExtensions[id] === true);
  const failed: string[] = [];
  const each = async (apply: (id: string) => Promise<void> | void) => {
    for (const id of chosen) {
      try {
        await apply(id);
      } catch (error) {
        const manifest = registeredPlugins.get(id)?.manifest;
        failed.push(pluginLocale(manifest?.locales, state.settings.locale)?.name ?? manifest?.name ?? id);
        console.warn(`[plugins] ${id} failed while experiments were turned ${on ? "on" : "off"}:`, scrubLogMessage(error));
      }
    }
  };
  try {
    if (on) {
      // None of them may be used before its own hook has finished.
      const held = Object.fromEntries(chosen.map(id => [id, false]));
      commitPermission(state.enabledExtensions, held, held);
      commitPermission(state.settings, { experimental: true });
      await each(id => applyExtensionChoice(userId, id, true));
    } else {
      for (const id of chosen) invalidatePendingSends(state.pluginSettings[id] ??= {});
      const off = { experimental: false };
      try { commitPermission(state.settings, off, off); }
      finally { await each(id => registeredPlugins.get(id)?.onToggle?.(pluginContextFor(userId, id), false)); }
    }
  } finally {
    for (const key of keys) toggling.delete(key);
    emit(userId, { type: "settings", settings: state.settings });
    publishExtensions(userId);
  }
  return failed;
}

export async function notifyPluginsBrokerReady(): Promise<void> {
  await Promise.all(
    allPlugins().map(async (plugin) => {
      if (!plugin.onBrokerReady) return;
      await plugin.onBrokerReady();
    }),
  );
}

export function notifyPluginsStart(userId: string): void {
  for (const plugin of allPlugins()) {
    if (!plugin.onStart) continue;
    if (!isEnabled(userId, plugin.manifest.id, Boolean(plugin.manifest.defaultEnabled))) continue;
    Promise.resolve(plugin.onStart(pluginContextFor(userId, plugin.manifest.id))).catch((err) => {
      console.warn(`[plugins] ${plugin.manifest.id}.onStart failed:`, scrubLogMessage(err));
    });
  }
}

export function notifyPluginsToolStart(chatId: string, toolName: string, spec?: ToolSpec): void {
  for (const plugin of allPlugins()) {
    if (!plugin.onToolStart) continue;
    Promise.resolve(plugin.onToolStart(chatId, toolName, spec)).catch((err) => {
      console.warn(`[plugins] ${plugin.manifest.id}.onToolStart failed:`, scrubLogMessage(err));
    });
  }
}

export function notifyPluginsConnectionReady(chatId: string, app: string): void {
  for (const plugin of allPlugins()) {
    if (!plugin.onConnectionReady) continue;
    Promise.resolve(plugin.onConnectionReady(chatId, app)).catch((err) => {
      console.warn(`[plugins] ${plugin.manifest.id}.onConnectionReady failed:`, scrubLogMessage(err));
    });
  }
}

export function notifyPluginsUserPromptWaiting(chatId: string, waiting: boolean, resuming?: boolean): void {
  for (const plugin of allPlugins()) {
    if (!plugin.onUserPromptWaiting) continue;
    Promise.resolve(plugin.onUserPromptWaiting(chatId, waiting, resuming)).catch((err) => {
      console.warn(`[plugins] ${plugin.manifest.id}.onUserPromptWaiting failed:`, scrubLogMessage(err));
    });
  }
}

export function notifyPluginsRunEnd(chatId: string): void {
  for (const plugin of allPlugins()) {
    if (!plugin.onRunEnd) continue;
    Promise.resolve(plugin.onRunEnd(chatId)).catch((err) => {
      console.warn(`[plugins] ${plugin.manifest.id}.onRunEnd failed:`, scrubLogMessage(err));
    });
  }
}

/** Instructions for eager (`!discoverable`) ready code-backed plugins (injected inline into the system prompt). */
export function activePluginInstructions(userId: string, opts: { scheduled?: boolean; externalChat?: boolean } = {}): string[] {
  const out: string[] = [];
  for (const plugin of allPlugins()) {
    const m = plugin.manifest;
    if (m.discoverable || (opts.externalChat && m.desktopModelGrant)) continue;
    if (extensionState(userId, m.id, Boolean(m.defaultEnabled), m.requires) !== "ready") continue;
    if (opts.scheduled && !isScheduleEligible(userId, "plugin", m.id, m.requires)) continue;
    const text = plugin.instructions(pluginContextFor(userId, m.id)).trim();
    if (text) out.push(text);
  }
  return out;
}

/** Optional formatting lines contributed by active plugins under "# How to work" or "# This turn is spoken". */
export function activePluginFormattingGuidance(
  userId: string,
  formatOpts: { minimal: boolean; voice?: boolean },
  opts: { scheduled?: boolean } = {},
): string[] {
  const out: string[] = [];
  for (const plugin of allPlugins()) {
    const m = plugin.manifest;
    if (!plugin.formattingGuidance) continue;
    if (extensionState(userId, m.id, Boolean(m.defaultEnabled), m.requires) !== "ready") continue;
    if (opts.scheduled && !isScheduleEligible(userId, "plugin", m.id, m.requires)) continue;
    const line = plugin.formattingGuidance(formatOpts).trim();
    if (line) out.push(line);
  }
  return out;
}

/** Concise static manifest summary of built-in plugins not yet enabled or configured, so the assistant recommends them before Computer Use. */
export function availablePluginSummary(userId: string, opts: { scheduled?: boolean } = {}): string[] {
  if (opts.scheduled) return [];
  const out: string[] = [];
  for (const plugin of allPlugins()) {
    const m = plugin.manifest;
    if (m.desktopModelGrant || !isOffered(userId, plugin)) continue;
    const state = extensionState(userId, m.id, Boolean(m.defaultEnabled), m.requires);
    const ctx = pluginContextFor(userId, m.id);
    const statusLabel =
      state === "available"
        ? "not enabled yet"
        : state === "ready" && plugin.needsSetup?.(ctx)
          ? "enabled, needs setup"
          : state === "needs-attention"
            ? "needs setup"
            : null;
    if (!statusLabel) continue;
    out.push(`- ${m.name} (${statusLabel})`);
  }
  return out;
}

const MAX_SUMMARY_CATEGORIES = 20;
const MAX_SUMMARY_EXAMPLES_PER_CATEGORY = 7;

/**
 * Bounded O(1) category summary of ready declarative skills (and any `discoverable: true` plugins)
 * for the system prompt, keeping token cost constant even with hundreds of skills.
 */
export function activeSkillCategorySummary(
  userId: string,
  opts: { scheduled?: boolean } = {},
): {
  lines: string[];
  totalSkills: number;
  totalDiscoverablePlugins: number;
  userSkillLabels: string[];
  readySkills: Map<string, ExtensionSource>;
} {
  const locale = user(userId).settings.locale;
  const readySkills = discoverSkills(locale, {}, registeredPlugins.keys()).filter((s) => {
    if (extensionState(userId, s.id, s.defaultEnabled, s.requires) !== "ready") return false;
    if (opts.scheduled && !isScheduleEligible(userId, "skill", s.id, s.requires)) return false;
    return true;
  });

  const discoverablePlugins = allPlugins().filter((p) => {
    if (!p.manifest.discoverable) return false;
    if (extensionState(userId, p.manifest.id, Boolean(p.manifest.defaultEnabled), p.manifest.requires) !== "ready") return false;
    if (opts.scheduled && !isScheduleEligible(userId, "plugin", p.manifest.id, p.manifest.requires)) return false;
    return true;
  });

  const groups = new Map<string, { categoryId: string; label: string; names: string[] }>();
  const userSkillLabels: string[] = [];

  for (const s of readySkills) {
    if (s.source === "user") {
      userSkillLabels.push(`${s.name} [${s.categoryId}]`);
      continue;
    }
    let g = groups.get(s.categoryId);
    if (!g) {
      g = { categoryId: s.categoryId, label: s.category, names: [] };
      groups.set(s.categoryId, g);
    }
    g.names.push(s.name);
  }

  const ordered = [...groups.values()].sort(
    (a, b) => skillCategoryOrder(a.categoryId) - skillCategoryOrder(b.categoryId) || a.label.localeCompare(b.label),
  );

  const lines: string[] = [];
  for (const g of ordered.slice(0, MAX_SUMMARY_CATEGORIES)) {
    const shown = g.names.slice(0, MAX_SUMMARY_EXAMPLES_PER_CATEGORY).join(", ");
    const extra = g.names.length > MAX_SUMMARY_EXAMPLES_PER_CATEGORY ? ` (+${g.names.length - MAX_SUMMARY_EXAMPLES_PER_CATEGORY} more)` : "";
    lines.push(`- ${g.label} [${g.categoryId}] (${g.names.length}): ${shown}${extra}`);
  }
  if (ordered.length > MAX_SUMMARY_CATEGORIES) {
    lines.push(`- Plus ${ordered.length - MAX_SUMMARY_CATEGORIES} more categories (use search_skills to browse).`);
  }
  if (discoverablePlugins.length) {
    const names = discoverablePlugins.slice(0, MAX_SUMMARY_EXAMPLES_PER_CATEGORY).map((p) => p.manifest.name).join(", ");
    const extra = discoverablePlugins.length > MAX_SUMMARY_EXAMPLES_PER_CATEGORY ? ` (+${discoverablePlugins.length - MAX_SUMMARY_EXAMPLES_PER_CATEGORY} more)` : "";
    lines.push(`- Discoverable plugins [plugins] (${discoverablePlugins.length}): ${names}${extra}`);
  }

  return {
    lines,
    totalSkills: readySkills.length - userSkillLabels.length,
    totalDiscoverablePlugins: discoverablePlugins.length,
    userSkillLabels,
    readySkills: new Map(readySkills.map((s) => [s.id, s.source])),
  };
}

export interface ReadyExtensionMatch {
  id: string;
  kind: ExtensionKind;
  source: ExtensionSource;
  name: string;
  category: string;
  categoryId: string;
  description: string;
  references?: string[];
  adds?: string;
}

const SEARCH_STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "com", "da", "das", "de", "do", "dos", "e",
  "em", "for", "from", "how", "i", "in", "is", "it", "me", "my", "na", "no", "o", "of", "on",
  "or", "os", "para", "por", "que", "the", "to", "um", "uma", "with", "you", "your",
]);

function searchTokens(query: string): string[] {
  return [...new Set(foldSearchText(query).split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => w.length >= 2 && !SEARCH_STOP_WORDS.has(w)))].slice(0, 16);
}

type ExtensionSearchParams = {
  query?: string;
  category?: string;
  kind?: "all" | ExtensionKind;
  limit?: number;
  scheduled?: boolean;
};

type SearchCandidate = {
  match: ReadyExtensionMatch;
  idFold: string;
  nameFold: string;
  catFold: string;
  tagsFold: string[];
  descFold: string;
  extraFold: string;
  semanticText: string;
  order: number;
};

function compactSemanticParts(parts: readonly (string | undefined)[]): string {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const part of parts) {
    const clean = typeof part === "string" ? part.replace(/\s+/g, " ").trim() : "";
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    kept.push(clean);
  }
  return kept.join(". ").slice(0, 1200);
}

function skillSemanticText(s: LoadedSkill, en?: LoadedSkill): string {
  const baseParts: (string | undefined)[] = [
    s.id.replace(/[-_]/g, " "),
    s.name,
    s.category,
    s.description,
    s.tags.join(" "),
    s.about,
    ...(s.does ?? []),
    ...(s.examples ?? []),
  ];
  if (en && en !== s) {
    baseParts.push(
      en.name,
      en.category,
      en.description,
      en.tags.join(" "),
      en.about,
      ...(en.does ?? []),
      ...(en.examples ?? []),
    );
  }
  return compactSemanticParts(baseParts);
}

function pluginSemanticText(m: PluginManifest, loc?: PluginLocaleOverlay): string {
  return compactSemanticParts([
    m.id.replace(/[-_]/g, " "),
    loc?.name,
    m.name,
    loc?.category,
    m.category,
    loc?.description,
    m.description,
    ...(loc?.tags ?? []),
    ...(m.tags ?? []),
    loc?.about,
    m.about,
    ...(loc?.does ?? []),
    ...(m.does ?? []),
    ...(loc?.examples ?? []),
    ...(m.examples ?? []),
    loc?.adds,
    m.adds,
  ]);
}

function buildBuiltinCatalogItems(locale: string): CatalogItem[] {
  const localizedSkills = discoverSkills(locale, {}, registeredPlugins.keys());
  const englishSkills = locale.toLowerCase().startsWith("en")
    ? undefined
    : new Map(discoverSkills("en", {}, registeredPlugins.keys()).map((s) => [s.id, s]));

  const items: CatalogItem[] = [];
  for (const s of localizedSkills) {
    if (s.source !== "built-in") continue;
    items.push({ id: s.id, text: skillSemanticText(s, englishSkills?.get(s.id)) });
  }
  for (const plugin of allPlugins()) {
    const m = plugin.manifest;
    const loc = pluginLocale(m.locales, locale);
    items.push({ id: m.id, text: pluginSemanticText(m, loc) });
  }
  return items;
}

function buildReadyCandidates(
  userId: string,
  locale: string,
  params: ExtensionSearchParams,
  includeEnglishSemantic: boolean,
): SearchCandidate[] {
  const kindFilter = params.kind === "skill" || params.kind === "plugin" ? params.kind : "all";
  const rawCategory = typeof params.category === "string" ? params.category.trim() : "";
  const canonicalCat = rawCategory ? canonicalSkillCategory(rawCategory) : undefined;
  const foldedCat = rawCategory ? foldSearchText(rawCategory) : "";
  const englishSkills =
    includeEnglishSemantic && !locale.toLowerCase().startsWith("en")
      ? new Map(discoverSkills("en", {}, registeredPlugins.keys()).map((s) => [s.id, s]))
      : undefined;

  const candidates: SearchCandidate[] = [];

  if (kindFilter === "all" || kindFilter === "skill") {
    for (const s of discoverSkills(locale, {}, registeredPlugins.keys())) {
      if (extensionState(userId, s.id, s.defaultEnabled, s.requires) !== "ready") continue;
      if (params.scheduled && !isScheduleEligible(userId, "skill", s.id, s.requires)) continue;
      if (rawCategory) {
        const hit =
          s.categoryId === (canonicalCat ?? rawCategory.toLowerCase()) ||
          foldSearchText(s.categoryId) === foldedCat ||
          foldSearchText(s.category) === foldedCat;
        if (!hit) continue;
      }
      candidates.push({
        match: {
          id: s.id,
          kind: "skill",
          source: s.source,
          name: s.name,
          category: s.category,
          categoryId: s.categoryId,
          description: s.description,
          ...(s.referenceNames.length ? { references: s.referenceNames } : {}),
        },
        idFold: foldSearchText(s.id),
        nameFold: foldSearchText(s.name),
        catFold: `${foldSearchText(s.category)} ${foldSearchText(s.categoryId)}`,
        tagsFold: [...s.tags, ...s.requires.flatMap(requirementApps)].map(foldSearchText),
        descFold: foldSearchText(s.description),
        extraFold: foldSearchText([s.about ?? "", ...(s.does ?? []), ...(s.examples ?? [])].join(" ")),
        semanticText: includeEnglishSemantic ? skillSemanticText(s, englishSkills?.get(s.id)) : "",
        order: skillCategoryOrder(s.categoryId),
      });
    }
  }

  if (kindFilter === "all" || kindFilter === "plugin") {
    for (const plugin of allPlugins()) {
      const m = plugin.manifest;
      if (extensionState(userId, m.id, Boolean(m.defaultEnabled), m.requires) !== "ready") continue;
      if (params.scheduled && !isScheduleEligible(userId, "plugin", m.id, m.requires)) continue;
      const loc = pluginLocale(m.locales, locale);
      const name = loc?.name ?? m.name;
      const description = loc?.description ?? m.description;
      const category = loc?.category ?? m.category;
      const adds = loc?.adds ?? m.adds;
      if (rawCategory && foldedCat !== "plugins" && foldedCat !== "plugin" && foldSearchText(category) !== foldedCat) {
        continue;
      }
      const tags = [...(m.tags ?? []), ...(loc?.tags ?? [])];
      candidates.push({
        match: {
          id: m.id,
          kind: "plugin",
          source: "built-in",
          name,
          category,
          categoryId: "plugins",
          description,
          ...(adds ? { adds } : {}),
        },
        idFold: foldSearchText(m.id),
        nameFold: foldSearchText(name),
        catFold: `${foldSearchText(category)} plugins`,
        tagsFold: tags.map(foldSearchText),
        descFold: foldSearchText(description),
        extraFold: foldSearchText([loc?.about ?? m.about ?? "", ...(loc?.does ?? m.does ?? []), ...(loc?.examples ?? m.examples ?? []), adds ?? ""].join(" ")),
        semanticText: includeEnglishSemantic ? pluginSemanticText(m, loc) : "",
        order: 1500,
      });
    }
  }

  return candidates;
}

function scoreLexicalCandidates(candidates: readonly SearchCandidate[], queryRaw: string): { c: SearchCandidate; score: number }[] {
  const queryFold = foldSearchText(queryRaw);
  const tokens = searchTokens(queryRaw);
  const scored: { c: SearchCandidate; score: number }[] = [];
  for (const c of candidates) {
    let score = 0;
    if (c.idFold === queryFold || c.nameFold === queryFold) score += 100;
    else if (c.idFold.includes(queryFold) || c.nameFold.includes(queryFold)) score += 30;
    if (c.tagsFold.some((tag) => tag === queryFold)) score += 25;
    if (c.descFold.includes(queryFold)) score += 12;

    for (const tok of tokens) {
      if (c.idFold.split(/[-_]/).includes(tok)) score += 14;
      else if (c.idFold.includes(tok)) score += 8;
      if (c.nameFold.includes(tok)) score += 10;
      if (c.tagsFold.some((tag) => tag === tok || tag.includes(tok))) score += 9;
      if (c.catFold.includes(tok)) score += 6;
      if (c.descFold.includes(tok)) score += 5;
      if (c.extraFold.includes(tok)) score += 2;
    }
    if (score > 0) scored.push({ c, score });
  }
  scored.sort((a, b) => b.score - a.score || a.c.order - b.c.order || a.c.match.name.localeCompare(b.c.match.name));
  return scored;
}

function finalizeExtensionMatches(totalReady: number, selectedCandidates: readonly SearchCandidate[], limit: number) {
  const selected = selectedCandidates.slice(0, limit).map((c) => c.match);
  const userMatches = selected.filter((m) => m.source === "user");
  const userMatchedEvidence = userMatches.length
    ? userMatches.map((m) => `${m.id} ${m.name} ${m.description}`).join("\n")
    : undefined;
  return {
    totalReady,
    matches: selected,
    userMatchedEvidence,
  };
}

async function queryCatalogSemanticScores(
  userId: string,
  locale: string,
  candidates: readonly SearchCandidate[],
  queryRaw: string,
  threshold: number,
  perNamespaceLimit: number,
): Promise<Map<string, number> | null> {
  if (!candidates.length) return null;
  const readyById = new Map(candidates.map((c) => [c.match.id, c]));
  const hasBuiltin = candidates.some((c) => c.match.source === "built-in");
  const userItems: CatalogItem[] = candidates
    .filter((c) => c.match.source === "user")
    .map((c) => ({ id: c.match.id, text: c.semanticText }));

  const [builtinHits, userHits] = await Promise.all([
    hasBuiltin
      ? semanticCatalogSearch({
          namespace: `skills:builtin:${locale}`,
          items: buildBuiltinCatalogItems(locale),
          query: queryRaw,
          limit: perNamespaceLimit,
          threshold,
        })
      : Promise.resolve(null),
    userItems.length > 0
      ? semanticCatalogSearch({
          namespace: `skills:user:${userId}:${locale}`,
          items: userItems,
          query: queryRaw,
          limit: perNamespaceLimit,
          threshold,
        })
      : Promise.resolve(null),
  ]);

  if (!builtinHits && !userHits) return null;

  const combined = new Map<string, number>();
  for (const hits of [builtinHits, userHits]) {
    if (!hits) continue;
    for (const [id, score] of hits) {
      if (!readyById.has(id) || !Number.isFinite(score) || score < threshold) continue;
      const prev = combined.get(id);
      if (prev === undefined || score > prev) combined.set(id, score);
    }
  }
  return combined;
}

function captureCandidateSnapshot(userId: string, candidates: readonly SearchCandidate[]) {
  const beganGeneration = generation(userId);
  const preEnrollments = new Map(
    candidates.map((c) => [`${c.match.kind}:${c.match.id}`, { source: c.match.source, enrollment: extensionEnrollment(userId, c.match.id) }]),
  );
  return { beganGeneration, preEnrollments };
}

function revalidateRankedCandidates(
  userId: string,
  params: ExtensionSearchParams,
  snapshot: ReturnType<typeof captureCandidateSnapshot>,
  ranked: readonly SearchCandidate[],
): { totalReady: number; ranked: SearchCandidate[] } {
  if (generation(userId) !== snapshot.beganGeneration) {
    return { totalReady: 0, ranked: [] };
  }
  const locale = user(userId).settings.locale;
  const liveCandidates = buildReadyCandidates(userId, locale, params, false);
  const liveByKey = new Map(liveCandidates.map((c) => [`${c.match.kind}:${c.match.id}`, c]));
  const valid: SearchCandidate[] = [];
  for (const candidate of ranked) {
    const key = `${candidate.match.kind}:${candidate.match.id}`;
    const pre = snapshot.preEnrollments.get(key);
    const live = liveByKey.get(key);
    if (!pre || !live) continue;
    if (live.match.source !== pre.source) continue;
    if (extensionEnrollment(userId, live.match.id) !== pre.enrollment) continue;
    valid.push(live);
  }
  return { totalReady: liveCandidates.length, ranked: valid };
}

/**
 * Hybrid lexical + multilingual local semantic search over ready skills and plugins.
 * Falls back transparently to pure lexical ranking when the local embedding model is not on disk.
 * Isolates built-in and user-authored skill namespaces and never echoes raw query text.
 */
export async function searchReadyExtensionsAsync(
  userId: string,
  params: ExtensionSearchParams = {},
): Promise<{ totalReady: number; matches: ReadyExtensionMatch[]; userMatchedEvidence?: string }> {
  const locale = user(userId).settings.locale;
  const limit = Math.min(Math.max(1, Number.isFinite(params.limit) ? Math.floor(params.limit!) : 8), 20);
  const candidates = buildReadyCandidates(userId, locale, params, true);
  const snapshot = captureCandidateSnapshot(userId, candidates);
  const queryRaw = typeof params.query === "string" ? params.query.trim() : "";
  const queryFold = foldSearchText(queryRaw);

  if (!queryFold) {
    const ordered = [...candidates].sort((a, b) => a.order - b.order || a.match.name.localeCompare(b.match.name));
    return finalizeExtensionMatches(candidates.length, ordered, limit);
  }

  const lexScored = scoreLexicalCandidates(candidates, queryRaw);
  const semanticScores = await queryCatalogSemanticScores(
    userId,
    locale,
    candidates,
    queryRaw,
    0.15,
    Math.min(200, Math.max(limit * 4, 80)),
  );

  if (!semanticScores || semanticScores.size === 0) {
    const checked = revalidateRankedCandidates(userId, params, snapshot, lexScored.map((s) => s.c));
    return finalizeExtensionMatches(checked.totalReady, checked.ranked, limit);
  }

  const candidateById = new Map(candidates.map((c) => [c.match.id, c]));
  const lexInfo = new Map<string, { rank: number; score: number }>();
  lexScored.forEach((entry, idx) => {
    lexInfo.set(entry.c.match.id, { rank: idx + 1, score: entry.score });
  });

  const semSorted = [...semanticScores.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    const ca = candidateById.get(a[0])!;
    const cb = candidateById.get(b[0])!;
    return ca.order - cb.order || ca.match.name.localeCompare(cb.match.name);
  });
  const semRank = new Map<string, { rank: number; score: number }>();
  semSorted.forEach(([id, score], idx) => {
    semRank.set(id, { rank: idx + 1, score });
  });

  const K = 15;
  const fused: { c: SearchCandidate; rrf: number; lex: number; sem: number }[] = [];
  for (const c of candidates) {
    const l = lexInfo.get(c.match.id);
    const s = semRank.get(c.match.id);
    if (!l && !s) continue;
    const lexWeight = !l ? 0 : l.score >= 100 ? 1.5 : l.score >= 15 ? 1.0 : 0.7;
    const lexPart = l ? lexWeight / (K + l.rank) : 0;
    const semPart = s ? (1.15 + 0.5 * s.score) / (K + s.rank) : 0;
    fused.push({ c, rrf: lexPart + semPart, lex: l?.score ?? 0, sem: s?.score ?? 0 });
  }

  fused.sort(
    (a, b) =>
      b.rrf - a.rrf ||
      b.sem - a.sem ||
      b.lex - a.lex ||
      a.c.order - b.c.order ||
      a.c.match.name.localeCompare(b.c.match.name),
  );

  const checked = revalidateRankedCandidates(userId, params, snapshot, fused.map((f) => f.c));
  return finalizeExtensionMatches(checked.totalReady, checked.ranked, limit);
}

/**
 * Suggests up to a few high-confidence skills for the current user turn using local semantic
 * similarity when the embedding model is available. Returns empty when absent so clean-chat
 * prompts remain deterministic and unchanged without the model.
 */
export async function suggestSkillsForTurn(
  userId: string,
  query: string,
  opts: { scheduled?: boolean; limit?: number; threshold?: number } = {},
): Promise<{ matches: ReadyExtensionMatch[]; userMatchedEvidence?: string }> {
  const clean = typeof query === "string" ? query.replace(/\s+/g, " ").trim() : "";
  if (clean.length < 3) return { matches: [] };
  const locale = user(userId).settings.locale;
  const limit = Math.min(Math.max(1, Number.isFinite(opts.limit) ? Math.floor(opts.limit!) : 4), 6);
  const threshold =
    typeof opts.threshold === "number" && Number.isFinite(opts.threshold) ? Math.max(0, Math.min(1, opts.threshold)) : 0.38;

  const params: ExtensionSearchParams = { kind: "skill", scheduled: opts.scheduled };
  const candidates = buildReadyCandidates(userId, locale, params, true);
  if (!candidates.length) return { matches: [] };
  const snapshot = captureCandidateSnapshot(userId, candidates);

  const semanticScores = await queryCatalogSemanticScores(userId, locale, candidates, clean, threshold, 80);
  if (!semanticScores || semanticScores.size === 0) return { matches: [] };

  const candidateById = new Map(candidates.map((c) => [c.match.id, c]));
  const ranked = [...semanticScores.entries()]
    .map(([id, score]) => ({ c: candidateById.get(id)!, score }))
    .filter((x) => Boolean(x.c) && x.score >= threshold)
    .sort((a, b) => b.score - a.score || a.c.order - b.c.order || a.c.match.name.localeCompare(b.c.match.name))
    .map((x) => x.c);

  const checked = revalidateRankedCandidates(userId, params, snapshot, ranked);
  const selected = checked.ranked.slice(0, limit).map((c) => c.match);

  const userMatches = selected.filter((m) => m.source === "user");
  const userMatchedEvidence = userMatches.length
    ? userMatches.map((m) => `${m.id} ${m.name} ${m.description}`).join("\n")
    : undefined;
  return {
    matches: selected,
    userMatchedEvidence,
  };
}

export type ReadyExtensionRead =
  | {
      ok: true;
      id: string;
      kind: ExtensionKind;
      source: ExtensionSource;
      name: string;
      category: string;
      reference?: string;
      references: string[];
      text: string;
    }
  | { ok: false; reason: string };

/**
 * Loads the full instructions (or a single validated `references/<name>` guide) for a currently-ready
 * skill or plugin. Fails closed if disabled, missing required apps, schedule-blocked, or invalid.
 */
export function readReadyExtension(
  userId: string,
  idRaw: string,
  referenceRaw?: string,
  opts: { scheduled?: boolean } = {},
): ReadyExtensionRead {
  const id = String(idRaw ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) {
    return { ok: false, reason: "Invalid skill or plugin identifier." };
  }
  const reference = typeof referenceRaw === "string" && referenceRaw.trim() ? referenceRaw.trim() : undefined;
  const locale = user(userId).settings.locale;

  const plugin = registeredPlugins.get(id);
  if (plugin) {
    const m = plugin.manifest;
    if (extensionState(userId, m.id, Boolean(m.defaultEnabled), m.requires) !== "ready") {
      return { ok: false, reason: "That plugin is not currently enabled and ready." };
    }
    if (opts.scheduled && !isScheduleEligible(userId, "plugin", m.id, m.requires)) {
      return { ok: false, reason: "That plugin is turned off for scheduled tasks." };
    }
    if (reference) {
      return { ok: false, reason: "Plugins do not include separate reference files." };
    }
    const loc = pluginLocale(m.locales, locale);
    const ctx = pluginContextFor(userId, m.id);
    return {
      ok: true,
      id: m.id,
      kind: "plugin",
      source: "built-in",
      name: loc?.name ?? m.name,
      category: loc?.category ?? m.category,
      references: [],
      text: plugin.instructions(ctx),
    };
  }

  const skill = discoverSkills(locale, {}, registeredPlugins.keys()).find((s) => s.id === id);
  if (!skill) {
    return { ok: false, reason: "No enabled skill matches that identifier." };
  }
  if (extensionState(userId, skill.id, skill.defaultEnabled, skill.requires) !== "ready") {
    return { ok: false, reason: "That skill is not currently enabled and ready." };
  }
  if (opts.scheduled && !isScheduleEligible(userId, "skill", skill.id, skill.requires)) {
    return { ok: false, reason: "That skill is turned off for scheduled tasks." };
  }

  if (reference) {
    const refContent = readSkillReference(skill.dir, reference);
    if (refContent === null) {
      return { ok: false, reason: "That reference guide was not found for this skill." };
    }
    return {
      ok: true,
      id: skill.id,
      kind: "skill",
      source: skill.source,
      name: skill.name,
      category: skill.category,
      reference,
      references: skill.referenceNames,
      text: refContent,
    };
  }

  return {
    ok: true,
    id: skill.id,
    kind: "skill",
    source: skill.source,
    name: skill.name,
    category: skill.category,
    references: skill.referenceNames,
    text: skill.instructions,
  };
}

/** True when the given skill or plugin id is currently enabled and ready. */
export function extensionEnrollment(userId: string, id: string) {
  const owner = user(userId).pluginSettings[id];
  return owner ? permissionRevision(owner) : 0;
}

export function hasActiveExtension(userId: string, id: string, opts: { scheduled?: boolean } = {}): boolean {
  const plugin = registeredPlugins.get(id);
  if (plugin) {
    const m = plugin.manifest;
    if (extensionState(userId, m.id, Boolean(m.defaultEnabled), m.requires) !== "ready") return false;
    return !opts.scheduled || isScheduleEligible(userId, "plugin", m.id, m.requires);
  }
  const locale = user(userId).settings.locale;
  const skill = discoverSkills(locale, {}, registeredPlugins.keys()).find((s) => s.id === id);
  if (!skill) return false;
  if (extensionState(userId, skill.id, skill.defaultEnabled, skill.requires) !== "ready") return false;
  return !opts.scheduled || isScheduleEligible(userId, "skill", skill.id, skill.requires);
}

/** Mounts every plugin's optional Hono sub-routers at `/api/plugins/<id>` and `/oauth/<id>`. */
export function mountPluginRoutes(app: Hono): void {
  for (const plugin of allPlugins()) {
    if (!plugin.routes && !plugin.publicRoutes) continue;
    const id = plugin.manifest.id;
    const defaultEnabled = Boolean(plugin.manifest.defaultEnabled);
    const place = plugin.manifest.experimental ? "Settings → Experimental" : "Skills & Plugins";
    const allowedPostPaths = new Set(plugin.allowDisabledPostPaths ?? []);
    const runtime: PluginRuntime = {
      contextFor: (userId) => pluginContextFor(userId, id),
    };
    if (plugin.routes) {
      const prefix = `/api/plugins/${id}`;
      app.use(`${prefix}/*`, async (c, next) => {
        if (!isEnabled(LOCAL_USER, id, defaultEnabled)) {
          const method = c.req.method.toUpperCase();
          const subpath = c.req.path.slice(prefix.length) || "/";
          // An experiment that is off serves nothing. Only cleaning up still works.
          const reads = !plugin.manifest.experimental && (method === "GET" || method === "HEAD");
          const permitted = reads || method === "DELETE" || (method === "POST" && allowedPostPaths.has(subpath));
          if (!permitted) {
            return c.json({ error: `${plugin.manifest.name} is turned off. Enable it under ${place} first.` }, 403);
          }
        }
        return next();
      });
      app.route(prefix, plugin.routes(runtime));
      if (isLookupDisclosurePlugin(id)) {
        app.delete(prefix + "/disclosure", c => {
          setLookupDisclosure(LOCAL_USER, id);
          return c.json({ ok: true });
        });
      }
    }
    if (plugin.publicRoutes) {
      const oauthPrefix = `/oauth/${id}`;
      app.use(`${oauthPrefix}/*`, async (c, next) => {
        if (!isEnabled(LOCAL_USER, id, defaultEnabled)) {
          c.header("Cache-Control", "no-store");
          c.header("Referrer-Policy", "no-referrer");
          return c.text(`${plugin.manifest.name} is turned off. Enable it under ${place} first.`, 403);
        }
        return next();
      });
      app.route(oauthPrefix, plugin.publicRoutes(runtime));
    }
  }
}

export async function notifyPluginsChatDeleted(chatId: string): Promise<boolean> {
  let cleaned = true;
  for (const plugin of allPlugins()) {
    try {
      await plugin.onChatDeleted?.(chatId);
    } catch (err) {
      cleaned = false;
      console.warn(`[plugins] ${plugin.manifest.id}.onChatDeleted failed:`, scrubLogMessage(err));
    }
  }
  return cleaned;
}

export async function notifyPluginsLocaleChanged(userId: string): Promise<void> {
  for (const plugin of allPlugins()) {
    if (!plugin.onLocaleChanged) continue;
    try {
      await plugin.onLocaleChanged(pluginContextFor(userId, plugin.manifest.id));
    } catch (err) {
      console.warn(`[plugins] ${plugin.manifest.id}.onLocaleChanged failed:`, scrubLogMessage(err));
    }
  }
}

export async function notifyPluginsReset(options: { forgetKeys: boolean }): Promise<boolean> {
  let cleaned = true;
  for (const plugin of allPlugins()) {
    try {
      await plugin.onReset?.(options);
    } catch (err) {
      cleaned = false;
      console.warn(`[plugins] ${plugin.manifest.id}.onReset failed:`, scrubLogMessage(err));
    }
  }
  return cleaned;
}

// Register enabled plugin tools with the central ToolProvider registry.
registerToolProvider({
  id: "plugins",
  tools: ({ userId }) => {
    const out: ToolSpec[] = [];
    for (const plugin of allPlugins()) {
      if (!plugin.tools) continue;
      const state = extensionState(userId, plugin.manifest.id, Boolean(plugin.manifest.defaultEnabled), plugin.manifest.requires);
      if (state !== "ready") continue;
      for (const spec of plugin.tools(pluginContextFor(userId, plugin.manifest.id))) {
        out.push(spec.pluginId ? spec : { ...spec, pluginId: plugin.manifest.id });
      }
    }
    return out;
  },
});
