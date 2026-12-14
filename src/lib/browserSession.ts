// Pairing and encrypted browser initialization must finish before publishing a
// bootstrap snapshot, so components never load defaults over existing drafts.
import { api, ApiError, browserStorageKey } from "./api";
import { unlockBrowserData } from "./browserData";
import { STORAGE_KEYS } from "./storage";

export function takeLaunchKeyFromHash(): string | null {
  const key = /(?:^#|&)k=([A-Za-z0-9]+)/.exec(window.location.hash)?.[1] ?? null;
  if (key) window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  return key;
}

export async function redeemLaunchKey(key: string): Promise<string | null> {
  try {
    await api.openSession(key);
  } catch (err) {
    // Other refusals lead to the not-paired screen, which already says what to do.
    if (err instanceof ApiError && err.code === "vault-locked") return err.message;
  }
  return null;
}

export async function openBrowserData(id: string) {
  try {
    await unlockBrowserData(id, browserStorageKey, Object.values(STORAGE_KEYS));
    return true;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // Keep the original local records, including on failed authentication.
    // Opening the rest of the app is safe with no writable browser cache.
    return false;
  }
}
