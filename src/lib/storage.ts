// Namespaced browser localStorage helpers using the centralized brand prefix.

import { BRAND, storageKey } from "../../shared/brand.ts";

import { BROWSER_DATA, INSTALL_KEY, browserDataKey, browserValue, lockBrowserData, setBrowserValue } from "./browserData.ts";

const DRAFT_KEY = storageKey("drafts");
const THEME_KEY = storageKey("theme");
const COLOR_KEY = storageKey("color");
const TEXT_KEY = storageKey("text");
const GROUND_KEY = storageKey("ground");
const LOCALE_KEY = storageKey("locale");
const NAV_DOCKED_KEY = storageKey("nav.docked");
const NAV_PROJECTS_KEY = storageKey("nav.projects");
const NAV_DATA_KEY = storageKey("nav.data");
const NAV_CAPABILITIES_KEY = storageKey("nav.capabilities");
const NAV_CONVERSATIONS_KEY = storageKey("nav.conversations");
const VOICE_KEY = storageKey("voice");
const ALERTS_OFFERED_KEY = storageKey("alerts.offered");
const CONNECT_PENDING_KEY = storageKey("connectPending");
export const REQUEST_KEY_STORAGE = storageKey("requestKey");

/** public/theme.js reads these before the first paint, when encrypted browser data is still closed. */
const LOOK_KEYS: ReadonlySet<string> = new Set([THEME_KEY, COLOR_KEY, TEXT_KEY, GROUND_KEY]);
const PRESERVED_ON_RESET = new Set([...LOOK_KEYS, LOCALE_KEY]);
const PRESERVED_AFTER_BOOTSTRAP = new Set([...PRESERVED_ON_RESET, REQUEST_KEY_STORAGE]);
const PRESERVED_ON_UI_RECOVERY = new Set([...PRESERVED_AFTER_BOOTSTRAP, INSTALL_KEY, DRAFT_KEY]);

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
      if (preserved === PRESERVED_ON_UI_RECOVERY && key.startsWith(BROWSER_DATA)) continue;
      if ((key.startsWith(BRAND.storagePrefix) || key.startsWith(BROWSER_DATA)) && !preserved?.has(key)) {
        store.removeItem(key);
      }
    }
  } catch {
    // Private browsing or restricted storage: ignore cleanup errors.
  }
}

/** Drops per-install browser state (unsent drafts, chosen voice, nav toggles) while keeping appearance/language. */
export function forgetLocal(preserved: ReadonlySet<string> = PRESERVED_ON_RESET): void {
  lockBrowserData();
  try { window.sessionStorage.removeItem(CONNECT_PENDING_KEY); } catch { /* Session storage disabled. */ }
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

/** Only a confirmed reset can erase other installations' encrypted drafts. A
 * later reset event in a sibling tab must keep the new installation intact. */
export function resetBrowserData(installId?: string) {
  lockBrowserData();
  try {
    if (installId && localStorage.getItem(INSTALL_KEY) === installId) {
      for (const key of collectStorageKeys(localStorage)) {
        if (key.startsWith(BROWSER_DATA) && key !== browserDataKey(installId)) localStorage.removeItem(key);
      }
      return;
    }
  } catch { /* Storage unavailable in this tab. */ }
  forgetLocal(PRESERVED_AFTER_BOOTSTRAP);
  startedOver(installId);
}

/** A different authenticated installation may be a restore or an explicit reset. */
export function startedOver(installId: string | undefined): boolean {
  if (!installId) return false;
  try {
    const seen = localStorage.getItem(INSTALL_KEY);
    if (seen === installId) return false;
    if (seen) {
      lockBrowserData();
      // Never import a sibling installation's plaintext into this one. Keep the
      // original marker and drafts until it is reopened or explicitly reset.
      if (localStorage.getItem(DRAFT_KEY) !== null) return true;
      const keep = collectStorageKeys(localStorage).filter(k => k.startsWith(BROWSER_DATA));
      forgetLocal(new Set([...PRESERVED_AFTER_BOOTSTRAP, ...keep]));
    }
    localStorage.setItem(INSTALL_KEY, installId);
    return Boolean(seen);
  } catch {
    return false;
  }
}

export function readDrafts(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(browserValue(DRAFT_KEY) ?? "{}");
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

export function readFlag(key: string, defaultValue = false): boolean {
  const raw = browserValue(key);
  return raw === undefined ? defaultValue : raw === "1";
}

export function writeFlag(key: string, value: boolean): void {
  void setBrowserValue(key, value ? "1" : "0");
}

export function readString(key: string): string {
  return browserValue(key) ?? "";
}

export function writeString(key: string, value: string): void {
  void setBrowserValue(key, value);
}

/** Keeps how the app looks as plain text, so the next start doesn't flash the default look. */
export function keepLook(look: { theme: string; color: string; text: string; ground: string }): void {
  try {
    localStorage.setItem(THEME_KEY, look.theme);
    localStorage.setItem(COLOR_KEY, look.color);
    localStorage.setItem(TEXT_KEY, look.text);
    localStorage.setItem(GROUND_KEY, look.ground);
  } catch { /* Private browsing: the next start begins with the default look. */ }
}

export const STORAGE_KEYS = {
  theme: THEME_KEY,
  color: COLOR_KEY,
  text: TEXT_KEY,
  ground: GROUND_KEY,
  locale: LOCALE_KEY,
  navDocked: NAV_DOCKED_KEY,
  navProjects: NAV_PROJECTS_KEY,
  navData: NAV_DATA_KEY,
  navCapabilities: NAV_CAPABILITIES_KEY,
  navConversations: NAV_CONVERSATIONS_KEY,
  voice: VOICE_KEY,
  alertsOffered: ALERTS_OFFERED_KEY,
  connectPending: CONNECT_PENDING_KEY,
} as const;

/** What moves into encrypted browser data. The look stays outside it. */
export const ENCRYPTED_KEYS = Object.values(STORAGE_KEYS).filter(key => !LOOK_KEYS.has(key));
