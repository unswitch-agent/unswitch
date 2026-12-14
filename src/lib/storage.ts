// Namespaced browser localStorage helpers using the centralized brand prefix.

import { BRAND, storageKey } from "../../shared/brand.ts";

const DRAFT_KEY = storageKey("drafts");
const INSTALL_KEY = storageKey("install");
const THEME_KEY = storageKey("theme");
const TEXT_KEY = storageKey("text");
const LOCALE_KEY = storageKey("locale");
const NAV_COLLAPSED_KEY = storageKey("nav.collapsed");
const NAV_PROJECTS_KEY = storageKey("nav.projects");
const NAV_DATA_KEY = storageKey("nav.data");
const NAV_CAPABILITIES_KEY = storageKey("nav.capabilities");
const NAV_CONVERSATIONS_KEY = storageKey("nav.conversations");
const VOICE_KEY = storageKey("voice");
const CONNECT_PENDING_KEY = storageKey("connectPending");
export const REQUEST_KEY_STORAGE = storageKey("requestKey");

const PRESERVED_ON_RESET = new Set([THEME_KEY, TEXT_KEY, LOCALE_KEY]);
export const PRESERVED_AFTER_BOOTSTRAP = new Set([...PRESERVED_ON_RESET, REQUEST_KEY_STORAGE]);
export const PRESERVED_ON_UI_RECOVERY = new Set([...PRESERVED_AFTER_BOOTSTRAP, INSTALL_KEY]);

export type RemovableStorage = Partial<Pick<Storage, "length" | "key">> & Pick<Storage, "removeItem">;

function collectStorageKeys(store: RemovableStorage): string[] {
  if (typeof store.length === "number" && typeof store.key === "function") {
    const keys: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (typeof k === "string") keys.push(k);
    }
    return keys;
  }
  return Object.keys(store);
}

function clearPrefixedStorage(store: RemovableStorage | null | undefined, preserved?: ReadonlySet<string>): void {
  if (!store) return;
  try {
    for (const key of collectStorageKeys(store)) {
      if (key.startsWith(BRAND.storagePrefix) && (!preserved || !preserved.has(key))) {
        store.removeItem(key);
      }
    }
  } catch {
    // Private browsing or restricted storage: ignore cleanup errors.
  }
}

/** Drops per-install browser state (unsent drafts, chosen voice, nav toggles) while keeping appearance/language. */
export function forgetLocal(preserved: ReadonlySet<string> = PRESERVED_ON_RESET): void {
  try {
    clearPrefixedStorage(typeof localStorage !== "undefined" ? localStorage : null, preserved);
  } catch {
    // Private browsing: nothing was kept.
  }
}

/**
 * Clears corrupt or stale UI state on recovery while preserving authentication (`requestKey`),
 * installation identity (`install`), appearance/locale settings, and any specified session keys.
 */
export function clearRecoverableUiStorage(
  local?: RemovableStorage | null,
  session?: RemovableStorage | null,
  preserveSessionKeys?: ReadonlySet<string>,
): void {
  let resolvedLocal = local;
  if (resolvedLocal === undefined) {
    try {
      resolvedLocal = typeof window !== "undefined" ? window.localStorage : typeof localStorage !== "undefined" ? localStorage : null;
    } catch {
      resolvedLocal = null;
    }
  }
  let resolvedSession = session;
  if (resolvedSession === undefined) {
    try {
      resolvedSession = typeof window !== "undefined" ? window.sessionStorage : typeof sessionStorage !== "undefined" ? sessionStorage : null;
    } catch {
      resolvedSession = null;
    }
  }
  clearPrefixedStorage(resolvedLocal, PRESERVED_ON_UI_RECOVERY);
  clearPrefixedStorage(resolvedSession, preserveSessionKeys);
}

/** True when the runtime was reset since this browser last loaded it. */
export function startedOver(installId: string | undefined): boolean {
  if (!installId) return false;
  try {
    const seen = localStorage.getItem(INSTALL_KEY);
    if (seen === installId) return false;
    // This bootstrap already authenticated with the current installation's request key.
    if (seen) forgetLocal(PRESERVED_AFTER_BOOTSTRAP);
    localStorage.setItem(INSTALL_KEY, installId);
    return Boolean(seen);
  } catch {
    return false;
  }
}

export function readDrafts(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const drafts: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") drafts[key] = value;
    }
    return drafts;
  } catch {
    return {};
  }
}

export function writeDrafts(drafts: Record<string, string>): void {
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(drafts));
  } catch {
    // Drafts are a convenience; the app works without storage.
  }
}

export function readFlag(key: string, defaultValue = false): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return defaultValue;
    return raw === "1";
  } catch {
    return defaultValue;
  }
}

export function writeFlag(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // Not essential.
  }
}

export function readString(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function writeString(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not essential.
  }
}

export const STORAGE_KEYS = {
  todayAlerts: storageKey("today.alerts"),
  todayAlertId: storageKey("today.alertId"),
  theme: THEME_KEY,
  text: TEXT_KEY,
  locale: LOCALE_KEY,
  navCollapsed: NAV_COLLAPSED_KEY,
  navProjects: NAV_PROJECTS_KEY,
  navData: NAV_DATA_KEY,
  navCapabilities: NAV_CAPABILITIES_KEY,
  navConversations: NAV_CONVERSATIONS_KEY,
  voice: VOICE_KEY,
  connectPending: CONNECT_PENDING_KEY,
} as const;
