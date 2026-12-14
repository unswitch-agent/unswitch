// The session's request secret is consumed once. IndexedDB persists only a
// non-exportable signing handle. localStorage coordinates opaque IDs across tabs.
import { storageKey } from "../../shared/brand.ts";
import { REQUEST_KEY_STORAGE } from "./storage.ts";

const HANDLE = /^h1\.[0-9a-f]{64}$/;
const utf8 = new TextEncoder();
const hex = (bytes: Uint8Array) => Array.from(bytes, n => n.toString(16).padStart(2, "0")).join("");
let current: { marker: string; key: CryptoKey; temporary: boolean } | undefined;

async function requestHmac(raw: string): Promise<CryptoKey> {
  const hash = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(raw))));
  return crypto.subtle.importKey("raw", utf8.encode(hash), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

function proofEntry(marker: string, operation: "get" | "delete" | CryptoKey): Promise<CryptoKey | undefined> {
  return new Promise((resolve, reject) => {
    const opening = window.indexedDB.open(storageKey("proof"), 1);
    opening.onblocked = () => reject(new Error("Pairing storage is unavailable."));
    opening.onupgradeneeded = () => opening.result.createObjectStore("keys");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      try {
        const tx = db.transaction("keys", operation === "get" ? "readonly" : "readwrite");
        const store = tx.objectStore("keys");
        const read = operation === "get" ? store.get(marker) : null;
        if (operation === "delete") store.delete(marker);
        else if (operation !== "get") store.add(operation, marker);
        tx.oncomplete = () => resolve(read?.result);
        tx.onabort = () => reject(tx.error);
      } catch (err) {
        reject(err);
      } finally {
        db.close();
      }
    };
  });
}

export function proofMarker(): string | null {
  if (current?.temporary) return current.marker;
  try { return window.localStorage.getItem(REQUEST_KEY_STORAGE); }
  catch { return current?.marker ?? null; }
}

export async function proofKey(marker: string): Promise<CryptoKey | null> {
  if (marker === current?.marker) return current.key;
  // Read the old storage format to sign bootstrap. Conversion requires an authenticated visit.
  if (/^[a-f0-9]{64}$/.test(marker)) return requestHmac(marker);
  if (!HANDLE.test(marker)) return null;
  const key = await proofEntry(marker, "get").catch(() => undefined);
  if (!key || key.extractable || key.algorithm.name !== "HMAC") return null;
  if (proofMarker() === marker) current = { marker, key, temporary: false };
  return key;
}

function discard(marker: string | null): void {
  if (marker && HANDLE.test(marker)) {
    // No longer referenced even if a browser denies cleanup.
    void proofEntry(marker, "delete").catch(() => undefined);
  }
}

export function removeProof(): void {
  const previous = proofMarker();
  current = undefined;
  try { window.localStorage.removeItem(REQUEST_KEY_STORAGE); }
  catch { /* Storage disabled. */ }
  discard(previous);
}

export async function saveProof(raw: string): Promise<void> {
  const previous = proofMarker();
  const key = await requestHmac(raw);
  const marker = "h1." + hex(crypto.getRandomValues(new Uint8Array(32)));
  let persisted = false;
  try {
    await proofEntry(marker, key);
    const saved = await proofEntry(marker, "get");
    if (saved && !saved.extractable) {
      const message = utf8.encode(marker);
      const sign = async (k: CryptoKey) => hex(new Uint8Array(await crypto.subtle.sign("HMAC", k, message)));
      persisted = await sign(key) === await sign(saved);
    }
  } catch {
    // Browser cannot persist CryptoKey objects. Keep authority in this tab only.
  }
  // Never reinstate a proof invalidated by sign-out, reset or pairing in another tab.
  if (proofMarker() !== previous) {
    discard(marker);
    return;
  }
  try {
    if (persisted) window.localStorage.setItem(REQUEST_KEY_STORAGE, marker);
    else window.localStorage.removeItem(REQUEST_KEY_STORAGE);
  } catch {
    persisted = false;
    try { window.localStorage.removeItem(REQUEST_KEY_STORAGE); } catch { /* Restricted storage. */ }
  }
  current = { marker, key, temporary: !persisted };
  discard(previous);
  if (!persisted) discard(marker);
}

export async function upgradeProof(): Promise<void> {
  const marker = proofMarker();
  if (marker && /^[a-f0-9]{64}$/.test(marker)) await saveProof(marker);
}
