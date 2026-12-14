// Only an authenticated visit opens this origin's data. Keep the AES key in
// memory. A device ID and the install ID are opaque, non-secret routing data.
import { BRAND, storageKey } from "../../shared/brand.ts";

// Previously installed clients erase every key under the legacy storage prefix
// when pairing fails. A stale tab must not be able to erase a migrated draft.
export const BROWSER_DATA = BRAND.id + "-v2.protected.";
export const browserDataKey = (install: string) => BROWSER_DATA + install;
export const INSTALL_KEY = storageKey("install");
const DRAFT_KEY = storageKey("drafts");
const CONNECT_KEY = storageKey("connectPending");
const utf8 = new TextEncoder();
type Values = Record<string, string>;
interface Session { install: string; device: string; key: CryptoKey; warned?: boolean }
type GetKey = (install: string, device: string) => Promise<CryptoKey>;
let active: Session | undefined;
let values: Values = {};
let epoch = 0;
let queue = Promise.resolve();
let pendingConnect: string | null = null;
const unsavedDrafts = new Map<string, symbol>();

export function guardPendingDrafts(event: BeforeUnloadEvent) {
  if (unsavedDrafts.size) event.preventDefault();
}

function encode(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

function binding(session: Session, purpose: string) {
  return utf8.encode(JSON.stringify(["browser-v1", window.location.origin, session.install, session.device, purpose]));
}

async function seal(session: Session, purpose: string, text: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: binding(session, purpose) }, session.key, utf8.encode(text));
  return ["v1", session.device, encode(iv), encode(new Uint8Array(cipher))].join(".");
}

async function open(session: Session, purpose: string, data: string) {
  const [version, device, nonce, ciphertext, extra] = data.split(".");
  if (version !== "v1" || device !== session.device || extra !== undefined || nonce?.length !== 16 || !ciphertext) throw new Error("Invalid browser data.");
  const bytes = (b64: string) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const result = await crypto.subtle.decrypt({
    name: "AES-GCM", iv: bytes(nonce), additionalData: binding(session, purpose),
  }, session.key, bytes(ciphertext));
  return new TextDecoder("utf-8", { fatal: true }).decode(result);
}

function parseValues(raw: string): Values {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.values(parsed).some(v => typeof v !== "string")) {
    throw new Error("Invalid saved browser settings.");
  }
  return parsed;
}

function serialize<T>(work: () => Promise<T>): Promise<T> {
  if (typeof window !== "undefined" && window.navigator?.locks) return window.navigator.locks.request(BROWSER_DATA, work);
  return work();
}

/** Invalidate all queued callbacks before a reset or log out can remove their data. */
export function lockBrowserData() {
  epoch++;
  active = undefined;
  values = {};
  pendingConnect = null;
  unsavedDrafts.clear();
}

/** Called after the origin's proof and the server's installation have both been checked. */
export async function unlockBrowserData(install: string, keyFor: GetKey, legacyKeys: readonly string[]) {
  if (active?.install === install) return;
  if (active) lockBrowserData();
  const attempt = ++epoch;
  const storage = window.localStorage;
  if (storage.getItem(INSTALL_KEY) !== install) throw new Error("The original browser profile is unavailable.");
  const slot = browserDataKey(install);

  await serialize(async () => {
    const current = () => epoch === attempt && storage.getItem(INSTALL_KEY) === install;
    if (!current()) return;
    const raw = storage.getItem(slot);
    const device = raw === null ? Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("") : raw.split(".")[1];
    if (!device || !/^[a-f0-9]{64}$/.test(device)) throw new Error("Browser data needs recovery.");
    const session = { install, device, key: await keyFor(install, device) };
    const disk = raw === null ? {} : parseValues(await open(session, BROWSER_DATA, raw));
    const legacy = new Map<string, string>();
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (!k || !(k === DRAFT_KEY || legacyKeys.includes(k) || k.startsWith(storageKey("voice.")))) continue;
      const value = storage.getItem(k);
      if (value === null) continue;
      if (k === DRAFT_KEY) {
        const saved = parseValues(disk[k] ?? "{}");
        const incoming = parseValues(value);
        for (const [id, text] of Object.entries(incoming)) {
          if (Object.hasOwn(saved, id) && saved[id] !== text) throw new Error("Conflicting browser data.");
        }
        disk[k] = JSON.stringify({ ...saved, ...incoming });
      } else {
        if (Object.hasOwn(disk, k) && disk[k] !== value) throw new Error("Conflicting browser data.");
        disk[k] = value;
      }
      legacy.set(k, value);
    }
    if (Object.hasOwn(disk, DRAFT_KEY)) parseValues(disk[DRAFT_KEY]);
    // The old keys are left untouched on quota failure, wrong key, racing launch or failed readback.
    if (raw === null || legacy.size) {
      const text = JSON.stringify(disk);
      const encrypted = await seal(session, BROWSER_DATA, text);
      if (!current()) return;
      if (storage.getItem(slot) !== raw) throw new Error("Browser storage changed during upgrade.");
      storage.setItem(slot, encrypted);
      if (await open(session, BROWSER_DATA, storage.getItem(slot) ?? "") !== text) {
        throw new Error("Could not verify encrypted browser data.");
      }
      if (!current()) return;
      for (const [k, value] of legacy) {
        if (storage.getItem(k) === value) storage.removeItem(k);
      }
    }
    if (!current()) return;
    active = session;
    values = disk;
    try {
      const pending = window.sessionStorage.getItem(CONNECT_KEY);
      if (!pending) return;
      const value = pending.startsWith("v1.") ? await open(session, CONNECT_KEY, pending) : pending;
      if (active === session && window.sessionStorage.getItem(CONNECT_KEY) === pending) {
        pendingConnect = value;
        window.sessionStorage.removeItem(CONNECT_KEY);
      }
    } catch { /* Discard an unverifiable sign-in hint. */ }
  });
}

export function browserValue(key: string) {
  return Object.hasOwn(values, key) ? values[key] : undefined;
}

/** Notification deduplication needs the latest snapshot across all tabs. */
export async function refreshBrowserValues() {
  const session = active;
  if (!session) return;
  const lastWrite = queue;
  await lastWrite;
  const raw = window.localStorage.getItem(browserDataKey(session.install));
  if (!raw || window.localStorage.getItem(INSTALL_KEY) !== session.install) return;
  const disk = parseValues(await open(session, BROWSER_DATA, raw));
  if (session === active && lastWrite === queue) values = disk;
}

function change(edit: (data: Values) => void) {
  edit(values);
  const session = active;
  if (!session) return;
  // Read the latest ciphertext while holding the cross-tab lock, then apply
  // only the edited fields. Never write a stale tab's entire collection back.
  const pending = queue.then(() => serialize(async () => {
    const current = () => session === active && window.localStorage.getItem(INSTALL_KEY) === session.install;
    while (current()) {
      const raw = window.localStorage.getItem(browserDataKey(session.install));
      if (!raw) throw new Error("Encrypted browser storage is missing.");
      const disk = parseValues(await open(session, BROWSER_DATA, raw));
      edit(disk);
      const encrypted = await seal(session, BROWSER_DATA, JSON.stringify(disk));
      if (!current()) return;
      if (window.localStorage.getItem(browserDataKey(session.install)) !== raw) continue;
      window.localStorage.setItem(browserDataKey(session.install), encrypted);
      session.warned = false;
      if (pending === queue) values = disk;
      return;
    }
  })).catch(() => {
    // Never fall back to plaintext or replace a damaged record. Signal this
    // tab's failure without exposing browser content or cryptographic material.
    if (session === active && !session.warned) {
      session.warned = true;
      window.dispatchEvent(new Event("unswitch-storage-error"));
    }
  });
  queue = pending;
  return pending;
}

export function setBrowserValue(key: string, value: string) {
  return change(data => { data[key] = value; });
}

export function editDrafts(keys: readonly string[], text?: string) {
  const session = active;
  const pending = change(data => {
    const drafts = parseValues(data[DRAFT_KEY] ?? "{}");
    for (const key of keys) {
      if (text) Object.defineProperty(drafts, key, { value: text, configurable: true, enumerable: true });
      else delete drafts[key];
    }
    data[DRAFT_KEY] = JSON.stringify(drafts);
  });
  // WebCrypto writes are asynchronous. Warn on ordinary reload/navigation while
  // unsent text is still queued or a storage error left the latest edit unsaved.
  const revision = Symbol();
  for (const key of keys) {
    if (text) unsavedDrafts.set(key, revision);
    else unsavedDrafts.delete(key);
  }
  if (session && pending && text) void pending.then(() => {
    if (session !== active || session.warned) return;
    for (const key of keys) if (unsavedDrafts.get(key) === revision) unsavedDrafts.delete(key);
  });
  return pending;
}

export async function rememberSignIn(value: string) {
  pendingConnect = value;
  const session = active;
  if (!session) return;
  try {
    const encrypted = await seal(session, CONNECT_KEY, value);
    if (session === active && value === pendingConnect) window.sessionStorage.setItem(CONNECT_KEY, encrypted);
  } catch { /* Session storage can be disabled. */ }
}

export function takeSignIn() {
  const raw = pendingConnect;
  pendingConnect = null;
  try { window.sessionStorage.removeItem(CONNECT_KEY); } catch { /* Storage disabled. */ }
  return raw;
}
