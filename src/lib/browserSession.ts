// Pairing and encrypted browser initialization must finish before publishing a
// bootstrap snapshot, so components never load defaults over existing drafts.
import { api, ApiError, browserStorageKey } from "./api";
import { unlockBrowserData } from "./browserData";
import { ENCRYPTED_KEYS } from "./storage";

export function takeLaunchKeyFromHash(): string | null {
  const key = /(?:^#|&)k=([A-Za-z0-9]+)/.exec(window.location.hash)?.[1] ?? null;
  if (key) window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  return key;
}

/** In front of the ID of something that was shared on this phone, and never went over the computer. */
export const SHARED_PREFIX = "shared=";
export const isShared = (id: string): boolean => id.startsWith(SHARED_PREFIX);

/** What was sent from elsewhere on this device waits under this ID. It works once, in this window or in no other. */
export function takeHandedIdFromHash(): string | null {
  const [, handed, shared] = /(?:^#|&)(?:f=([a-f0-9]{32})|(shared=(?:[a-f0-9]{32}|lost)))(?:&|$)/.exec(window.location.hash) ?? [];
  const id = handed ?? shared ?? null;
  // Next to a pairing key, the hash goes together with that key.
  if (id && !/(?:^#|&)k=/.test(window.location.hash)) window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  return id;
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
    await unlockBrowserData(id, browserStorageKey, ENCRYPTED_KEYS);
    return true;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // Keep the original local records, including on failed authentication.
    // Opening the rest of the app is safe with no writable browser cache.
    return false;
  }
}
