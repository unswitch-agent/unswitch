// Persistent settings & live status contract for the Computer Use & Fast-Forward plugin.
// Three capabilities are independently toggleable:
//   1. Computer Use (desktop_* tools via agent-desktop)
//   2. Fast-Forward Prompt Preparation (RAM-only screen observation & intent synthesis)
//   3. Inline Ghost-Text Writer (100% on-device caret completions)

import { ownPorts } from "../../shared/brand.ts";
import { THINKING_EFFORTS, type ModelRef, type ThinkingEffort } from "../../shared/types.ts";
import type { HostCapabilities } from "../../server/broker/host-permissions.ts";
import type { PluginContext } from "../../server/core/plugins.ts";
import { knownModel } from "../../server/core/providers.ts";
import { DEFAULT_COMPUTER_USE_THINKING_EFFORT } from "./core/computer-use-model.ts";
import { DEFAULT_BLOCKED_BUNDLE_IDS, validateLocalLlmUrl } from "../../server/desktop/guardrails.ts";
import type {
  ComputerUseAccess,
  FastForwardHotkey,
  FastForwardSettings,
  FastForwardStatus,
  NativePermissions,
} from "./types.ts";

export type {
  ComputerUseAccess,
  FastForwardHotkey,
  FastForwardSettings,
  FastForwardStatus,
  NativePermissions,
};

export const DEFAULT_FASTFORWARD_SETTINGS: FastForwardSettings = {
  computerUseEnabled: false,
  desktopNeedsReauthorization: false,
  promptPrepEnabled: false,
  ghostTextEnabled: false,
  paused: false,
  computerUseAccess: "full-control",
  fullControlCommitGate: true,
  allowPhysicalInput: true,
  liveStreamingEnabled: false,
  computerUseModel: null,
  computerUseEscalationModel: null,
  computerUseThinkingEffort: DEFAULT_COMPUTER_USE_THINKING_EFFORT,
  hotkey: "right-option",
  focusOnHotkey: true,
  recorderScreens: 12,
  shareTypedContext: false,
  inferenceModel: null,
  onDeviceCompletions: false,
  dictionaryCompletions: false,
  localLLMEnabled: false,
  localLLMURL: "http://127.0.0.1:11434/v1/completions",
  localLLMModel: "",
  extraBlockedBundleIds: [],
};

const SETTINGS_KEY = "config";

/**
 * Version of the saved settings object. Settings are persisted whole, so an install that saved
 * anything before a default changed keeps the old value forever. Saved settings without the current
 * version are migrated when read; the next save stamps the version, so a later choice sticks.
 *   2: `computerUseAccess` "ask-risky" was reset to "ask-every".
 *   3: `computerUseAccess` defaults to "full-control" (removing "ask-risky"); saved v1/v2 installs
 *      not explicitly in "read-only" move to "full-control" once, and later explicit choices stick.
 *   4: Bump after host-permissions default fix so v3 installs that were silently downgraded to
 *      "ask-every" by missing `fullControl` on the host migrate cleanly once to "full-control".
 */
export const SETTINGS_SCHEMA_VERSION = 4;

type SavedSettings = Partial<FastForwardSettings> & { schemaVersion?: number; computerUseAccess?: unknown };

function clampScreens(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(6, Math.min(20, Math.round(n)));
}

function normalizeAccess(value: unknown, fallback: ComputerUseAccess): ComputerUseAccess {
  return value === "read-only" || value === "full-control" || value === "ask-every" ? value : fallback;
}

function normalizeHotkey(value: unknown, fallback: FastForwardHotkey): FastForwardHotkey {
  return value === "right-option" || value === "alt-shift-f" || value === "off" ? value : fallback;
}

function normalizeStringList(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed.slice(0, 120));
    if (out.length >= 50) break;
  }
  return out;
}

function readModelRef(value: unknown): ModelRef | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.provider !== "string" || typeof rec.id !== "string") return null;
  const provider = rec.provider.trim();
  const id = rec.id.trim();
  return provider && id ? { provider, id } : null;
}

function normalizeThinkingEffort(value: unknown, fallback: ThinkingEffort): ThinkingEffort {
  return typeof value === "string" && (THINKING_EFFORTS as readonly string[]).includes(value) ? (value as ThinkingEffort) : fallback;
}

function storedPreferences(ctx: PluginContext): FastForwardSettings {
  const saved = ctx.getSetting<SavedSettings>(SETTINGS_KEY);
  if (!saved || typeof saved !== "object") {
    return { ...DEFAULT_FASTFORWARD_SETTINGS, extraBlockedBundleIds: [] };
  }
  const migrated = saved.schemaVersion === SETTINGS_SCHEMA_VERSION;
  const savedAccess = normalizeAccess(saved.computerUseAccess, DEFAULT_FASTFORWARD_SETTINGS.computerUseAccess);
  return {
    desktopNeedsReauthorization: saved.desktopNeedsReauthorization === true,
    computerUseEnabled: typeof saved.computerUseEnabled === "boolean" ? saved.computerUseEnabled : DEFAULT_FASTFORWARD_SETTINGS.computerUseEnabled,
    promptPrepEnabled: typeof saved.promptPrepEnabled === "boolean" ? saved.promptPrepEnabled : DEFAULT_FASTFORWARD_SETTINGS.promptPrepEnabled,
    ghostTextEnabled: typeof saved.ghostTextEnabled === "boolean" ? saved.ghostTextEnabled : DEFAULT_FASTFORWARD_SETTINGS.ghostTextEnabled,
    paused: typeof saved.paused === "boolean" ? saved.paused : DEFAULT_FASTFORWARD_SETTINGS.paused,
    computerUseAccess: !migrated ? (savedAccess === "read-only" ? "read-only" : "full-control") : savedAccess,
    fullControlCommitGate: typeof saved.fullControlCommitGate === "boolean" ? saved.fullControlCommitGate : DEFAULT_FASTFORWARD_SETTINGS.fullControlCommitGate,
    allowPhysicalInput: typeof saved.allowPhysicalInput === "boolean" ? saved.allowPhysicalInput : DEFAULT_FASTFORWARD_SETTINGS.allowPhysicalInput,
    liveStreamingEnabled: false,
    computerUseModel: readModelRef(saved.computerUseModel),
    computerUseEscalationModel: readModelRef(saved.computerUseEscalationModel),
    computerUseThinkingEffort: normalizeThinkingEffort(saved.computerUseThinkingEffort, DEFAULT_FASTFORWARD_SETTINGS.computerUseThinkingEffort),
    hotkey: normalizeHotkey(saved.hotkey, DEFAULT_FASTFORWARD_SETTINGS.hotkey),
    focusOnHotkey: typeof saved.focusOnHotkey === "boolean" ? saved.focusOnHotkey : DEFAULT_FASTFORWARD_SETTINGS.focusOnHotkey,
    recorderScreens: clampScreens(saved.recorderScreens, DEFAULT_FASTFORWARD_SETTINGS.recorderScreens),
    shareTypedContext: typeof saved.shareTypedContext === "boolean" ? saved.shareTypedContext : DEFAULT_FASTFORWARD_SETTINGS.shareTypedContext,
    inferenceModel: readModelRef(saved.inferenceModel),
    onDeviceCompletions: typeof saved.onDeviceCompletions === "boolean" ? saved.onDeviceCompletions : DEFAULT_FASTFORWARD_SETTINGS.onDeviceCompletions,
    dictionaryCompletions: typeof saved.dictionaryCompletions === "boolean" ? saved.dictionaryCompletions : DEFAULT_FASTFORWARD_SETTINGS.dictionaryCompletions,
    localLLMEnabled: typeof saved.localLLMEnabled === "boolean" ? saved.localLLMEnabled : DEFAULT_FASTFORWARD_SETTINGS.localLLMEnabled,
    localLLMURL: typeof saved.localLLMURL === "string" && saved.localLLMURL.trim() ? saved.localLLMURL.trim() : DEFAULT_FASTFORWARD_SETTINGS.localLLMURL,
    localLLMModel: typeof saved.localLLMModel === "string" ? saved.localLLMModel.trim().slice(0, 120) : DEFAULT_FASTFORWARD_SETTINGS.localLLMModel,
    extraBlockedBundleIds: normalizeStringList(saved.extraBlockedBundleIds, []),
  };
}

let hostCapabilities: HostCapabilities | undefined;

export function setHostCapabilities(snapshot?: HostCapabilities) {
  hostCapabilities = snapshot;
}

export function currentSettings(ctx: PluginContext): FastForwardSettings {
  const prefs = storedPreferences(ctx);
  const desktop = hostCapabilities?.desktop;
  const observer = hostCapabilities?.observer;
  let access: ComputerUseAccess = prefs.computerUseAccess;
  if (desktop?.readOnly) {
    access = "read-only";
  } else if (desktop?.enabled && desktop.fullControl === false) {
    access = "ask-every";
  } else if (desktop?.enabled && !desktop.readOnly && access === "read-only") {
    access = "full-control";
  }
  return {
    ...prefs,
    computerUseEnabled: desktop?.enabled === true,
    desktopNeedsReauthorization: !desktop?.enabled && (prefs.desktopNeedsReauthorization || prefs.computerUseEnabled),
    allowPhysicalInput: desktop?.physical === true,
    fullControlCommitGate: desktop?.commitGate !== false,
    liveStreamingEnabled: desktop?.enabled === true && desktop.fullControl === true &&
      access === "full-control" && desktop.liveStreaming === true,
    extraBlockedBundleIds: desktop?.blocked ?? [],
    computerUseAccess: access,
    promptPrepEnabled: observer?.prompt === true,
    ghostTextEnabled: observer?.ghost === true,
    shareTypedContext: observer?.typed === true,
    localLLMEnabled: !!observer?.endpoint,
    localLLMURL: observer?.endpoint || prefs.localLLMURL,
    paused: hostCapabilities?.paused === true,
  };
}

export function updateSettings(
  ctx: PluginContext,
  patch: Partial<FastForwardSettings>,
  persist = true,
): { ok: true; settings: FastForwardSettings } | { ok: false; problem: string } {
  const prev = currentSettings(ctx);
  const next: FastForwardSettings = { ...prev };

  if (typeof patch.desktopNeedsReauthorization === "boolean") next.desktopNeedsReauthorization = patch.desktopNeedsReauthorization;
  if (patch.computerUseEnabled) next.desktopNeedsReauthorization = false;
  if (typeof patch.computerUseEnabled === "boolean") next.computerUseEnabled = patch.computerUseEnabled;
  if (typeof patch.promptPrepEnabled === "boolean") next.promptPrepEnabled = patch.promptPrepEnabled;
  if (typeof patch.ghostTextEnabled === "boolean") next.ghostTextEnabled = patch.ghostTextEnabled;
  if (typeof patch.paused === "boolean") next.paused = patch.paused;

  if (patch.computerUseAccess !== undefined) {
    if (patch.computerUseAccess !== "read-only" && patch.computerUseAccess !== "full-control" && patch.computerUseAccess !== "ask-every") {
      return { ok: false, problem: "Invalid Computer Use access mode." };
    }
    next.computerUseAccess = patch.computerUseAccess;
  }
  if (typeof patch.allowPhysicalInput === "boolean") next.allowPhysicalInput = patch.allowPhysicalInput;
  if (typeof patch.fullControlCommitGate === "boolean") next.fullControlCommitGate = patch.fullControlCommitGate;
  if (typeof patch.liveStreamingEnabled === "boolean") next.liveStreamingEnabled = patch.liveStreamingEnabled;
  if (next.computerUseAccess !== "full-control" || !next.computerUseEnabled) {
    if (patch.liveStreamingEnabled) return { ok: false, problem: "Live Desktop requires Computer Use in Full control." };
    next.liveStreamingEnabled = false;
  }

  if (patch.computerUseModel !== undefined) {
    if (patch.computerUseModel === null) {
      next.computerUseModel = null;
    } else {
      const valid = knownModel(patch.computerUseModel);
      if (!valid) {
        return { ok: false, problem: "Selected Computer Use model is not available." };
      }
      next.computerUseModel = valid;
    }
  }
  if (patch.computerUseEscalationModel !== undefined) {
    if (patch.computerUseEscalationModel === null) {
      next.computerUseEscalationModel = null;
    } else {
      const valid = knownModel(patch.computerUseEscalationModel);
      if (!valid || valid.provider === "local") {
        return { ok: false, problem: "Selected Computer Use escalation model is not available." };
      }
      next.computerUseEscalationModel = valid;
    }
  }
  if (patch.computerUseThinkingEffort !== undefined) {
    if (!(THINKING_EFFORTS as readonly string[]).includes(patch.computerUseThinkingEffort)) {
      return { ok: false, problem: "Invalid Computer Use thinking effort." };
    }
    next.computerUseThinkingEffort = patch.computerUseThinkingEffort;
  }

  if (patch.hotkey !== undefined) {
    if (patch.hotkey !== "right-option" && patch.hotkey !== "alt-shift-f" && patch.hotkey !== "off") {
      return { ok: false, problem: "Invalid global hotkey option." };
    }
    next.hotkey = patch.hotkey;
  }
  if (typeof patch.focusOnHotkey === "boolean") next.focusOnHotkey = patch.focusOnHotkey;
  if (patch.recorderScreens !== undefined) next.recorderScreens = clampScreens(patch.recorderScreens, prev.recorderScreens);
  if (typeof patch.shareTypedContext === "boolean") next.shareTypedContext = patch.shareTypedContext;

  if (patch.inferenceModel !== undefined) {
    if (patch.inferenceModel === null) {
      next.inferenceModel = null;
    } else {
      const valid = knownModel(patch.inferenceModel);
      if (!valid) {
        return { ok: false, problem: "Selected Fast-Forward inference model is not available." };
      }
      next.inferenceModel = valid;
    }
  }

  if (typeof patch.onDeviceCompletions === "boolean") next.onDeviceCompletions = patch.onDeviceCompletions;
  if (typeof patch.dictionaryCompletions === "boolean") next.dictionaryCompletions = patch.dictionaryCompletions;
  if (typeof patch.localLLMEnabled === "boolean") next.localLLMEnabled = patch.localLLMEnabled;
  if (typeof patch.localLLMModel === "string") next.localLLMModel = patch.localLLMModel.trim().slice(0, 120);

  if (typeof patch.localLLMURL === "string" || next.localLLMEnabled) {
    const candidate = typeof patch.localLLMURL === "string" ? patch.localLLMURL.trim() : next.localLLMURL;
    if (candidate) {
      try {
        next.localLLMURL = validateLocalLlmUrl(candidate, ownPorts());
      } catch (err) {
        return { ok: false, problem: err instanceof Error ? err.message : "Local completion server URL must be on localhost." };
      }
    } else if (next.localLLMEnabled) {
      return { ok: false, problem: "Provide a loopback URL (for example http://127.0.0.1:11434/v1/completions) for the local completion server." };
    }
  }

  if (patch.extraBlockedBundleIds !== undefined) {
    next.extraBlockedBundleIds = normalizeStringList(patch.extraBlockedBundleIds, prev.extraBlockedBundleIds);
  }

  const stamped: SavedSettings = { ...next, schemaVersion: SETTINGS_SCHEMA_VERSION };
  if (!persist) return { ok: true, settings: next };
  // The host owns these permissions. Keep only presentation and model preferences here.
  for (const field of ["computerUseEnabled", "allowPhysicalInput", "fullControlCommitGate", "liveStreamingEnabled", "extraBlockedBundleIds", "promptPrepEnabled",
    "ghostTextEnabled", "shareTypedContext", "localLLMEnabled", "paused"] as const) delete stamped[field];
  ctx.setSetting(SETTINGS_KEY, stamped);
  ctx.notifyCatalogChanged();
  return { ok: true, settings: currentSettings(ctx) };
}

export function defaultBlockedBundleIds(): readonly string[] {
  return DEFAULT_BLOCKED_BUNDLE_IDS;
}

export { missingMacPermissionsForEnable } from "./core/mac-permissions.ts";
