import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { Hono } from "hono";
import { storageKey } from "../shared/brand.ts";
import {
  browserDataKey, editDrafts, lockBrowserData, rememberSignIn, setBrowserValue, takeSignIn, unlockBrowserData,
} from "../src/lib/browserData.ts";
import {
  forgetLocal, readDrafts, readString, REQUEST_KEY_STORAGE, resetBrowserData, startedOver, STORAGE_KEYS,
} from "../src/lib/storage.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

class BrowserStorage {
  private data = new Map<string, string>();
  fail = false;
  get length() { return this.data.size; }
  key(i: number) { return Array.from(this.data.keys())[i] ?? null; }
  getItem(k: string) { return this.data.get(k) ?? null; }
  setItem(k: string, value: string) {
    if (this.fail) throw new Error("Storage full.");
    this.data.set(k, value);
  }
  removeItem(k: string) { this.data.delete(k); }
}

function browser(t: TestContext, origin = "http://localhost:8787") {
  const localStorage = new BrowserStorage();
  const sessionStorage = new BrowserStorage();
  const window = { localStorage, sessionStorage, location: { origin }, addEventListener() {} };
  for (const [name, value] of Object.entries({ localStorage, window })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  lockBrowserData();
  t.after(lockBrowserData);
  return window;
}

const draftKey = storageKey("drafts");
const id = "install_test";
const fresh = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
const open = (key: CryptoKey) => unlockBrowserData(id, async () => key, Object.values(STORAGE_KEYS));

it("migrates drafts, preferences and voice choices after verified readback and survives an interrupted cleanup", async t => {
  const { localStorage: local, sessionStorage: tab } = browser(t);
  const key = await fresh();
  startedOver(id);
  const drafts = JSON.stringify({ chat: "draft marker 🐋" });
  const voice = STORAGE_KEYS.voice + ".inputLanguage";
  local.setItem(draftKey, drafts);
  local.setItem(voice, "voice marker");
  local.setItem(STORAGE_KEYS.navData, "nav marker");
  local.setItem("unrelated", "other app");
  assert.deepEqual(readDrafts(), {});
  local.fail = true;
  await assert.rejects(open(key), /Storage full/);
  assert.equal(local.getItem(draftKey), drafts);
  assert.equal(local.getItem(browserDataKey(id)), null);
  local.fail = false;
  await open(key);
  assert.equal(local.getItem("unrelated"), "other app");
  assert.equal(local.getItem(draftKey), null);
  assert.equal(local.getItem(voice), null);
  assert.equal(local.getItem(STORAGE_KEYS.navData), null);
  const first = local.getItem(browserDataKey(id));
  assert.ok(first && !first.includes("marker"));
  lockBrowserData();
  local.setItem(draftKey, drafts); // Termination between verified readback and plaintext cleanup.
  await open(key);
  assert.equal(local.getItem(draftKey), null);
  assert.equal(readString(voice), "voice marker");
  assert.equal(readString(STORAGE_KEYS.navData), "nav marker");
  assert.deepEqual(readDrafts(), JSON.parse(drafts));
  await Promise.all([editDrafts(["new"], "another marker"), setBrowserValue(voice, "changed marker")]);
  await rememberSignIn("pending marker");
  assert.ok(tab.getItem(STORAGE_KEYS.connectPending)?.startsWith("v1."));
  assert.equal(tab.getItem(STORAGE_KEYS.connectPending)?.includes("marker"), false);
  assert.notEqual(local.getItem(browserDataKey(id)), first);
  lockBrowserData();
  assert.deepEqual(readDrafts(), {});
  await open(key);
  assert.equal(takeSignIn(), "pending marker");
  assert.equal(takeSignIn(), null);
  assert.equal(tab.getItem(STORAGE_KEYS.connectPending), null);
  assert.deepEqual(readDrafts(), { chat: "draft marker 🐋", new: "another marker" });
  assert.equal(readString(voice), "changed marker");
  const queued = editDrafts(["new"], "must not survive sign-out");
  forgetLocal();
  await queued;
  assert.equal(local.getItem(browserDataKey(id)), null);
  assert.deepEqual(readDrafts(), {});
});

it("keeps damaged, conflicting or locked browser stores intact and never writes plaintext as a fallback", async t => {
  const { localStorage: local } = browser(t);
  const key = await fresh();
  startedOver(id);
  await open(key);
  await editDrafts(["new"], "first marker");
  lockBrowserData();
  const good = local.getItem(browserDataKey(id));
  assert.ok(good);
  await assert.rejects(open(await fresh()));
  await editDrafts(["new"], "different marker");
  assert.equal(local.getItem(browserDataKey(id)), good);
  assert.equal(local.getItem(draftKey), null);
  const other = JSON.stringify({ new: "conflicting marker" });
  local.setItem(draftKey, other);
  await assert.rejects(open(key), /Conflicting browser data/);
  assert.equal(local.getItem(browserDataKey(id)), good);
  assert.equal(local.getItem(draftKey), other);
  local.removeItem(draftKey);
  const damaged = good.slice(0, -8);
  local.setItem(browserDataKey(id), damaged);
  await assert.rejects(open(key));
  assert.equal(local.getItem(browserDataKey(id)), damaged);
  local.setItem(browserDataKey(id), good);
  await open(key);
  assert.deepEqual(readDrafts(), { new: "first marker" });
});

it("isolates installations across a reinstall and handles a duplicate reset without losing new drafts", async t => {
  const { localStorage: local } = browser(t);
  const first = await fresh();
  startedOver(id);
  await open(first);
  await editDrafts(["new"], "original");
  const original = local.getItem(browserDataKey(id));
  assert.ok(original);
  // An older tab's failed proof/logout clears all legacy-prefixed storage.
  for (let i = local.length - 1; i >= 0; i--) {
    const key = local.key(i);
    if (key?.startsWith(storageKey(""))) local.removeItem(key);
  }
  assert.equal(local.getItem(browserDataKey(id)), original);
  lockBrowserData();
  startedOver(id);
  local.setItem(draftKey, JSON.stringify({ chat: "older tab" }));
  await open(first);
  assert.deepEqual(readDrafts(), { new: "original", chat: "older tab" });
  const migrated = local.getItem(browserDataKey(id));
  const replacement = await fresh();
  startedOver("replacement");
  await unlockBrowserData("replacement", async () => replacement, Object.values(STORAGE_KEYS));
  assert.deepEqual(readDrafts(), {});
  assert.equal(local.getItem(browserDataKey(id)), migrated);
  startedOver(id);
  await open(first);
  assert.deepEqual(readDrafts(), { new: "original", chat: "older tab" });

  resetBrowserData("reset");
  assert.equal(local.getItem(browserDataKey(id)), null);
  assert.equal(local.getItem(browserDataKey("replacement")), null);
  const next = await fresh();
  const reopen = () => unlockBrowserData("reset", async () => next, Object.values(STORAGE_KEYS));
  await reopen();
  await editDrafts(["new"], "after reset");
  resetBrowserData("reset");
  await reopen();
  assert.deepEqual(readDrafts(), { new: "after reset" });
});

it("delivers only a proof-wrapped, device-bound browser key to the paired origin and reopens it after pairing again", async t => {
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const harness = startTestBroker();
  t.after(() => harness.close());
  const gate = await import("../server/security/gate.ts");
  const { user } = await import("../server/store/db.ts");
  const { sessionRoutes } = await import("../server/routes/session.ts");
  const app = new Hono();
  app.use("/api/*", gate.sameOriginOnly);
  app.use("/api/*", gate.sessionOnly);
  app.get("/api/bootstrap", c => c.json({ installId: user().installId }));
  app.route("/api", sessionRoutes);
  const origin = "http://127.0.0.1:" + gate.PORT;
  const { localStorage: local } = browser(t, origin);
  const { api, browserStorageKey, clearRequestKey } = await import("../src/lib/api.ts");
  let paired = await pairTestBrowser(app, origin, harness.broker.mintPairingToken());
  const target = "/api/session/browser-storage";
  const device = "a".repeat(64);
  const unsigned = await app.request(origin + target, {
    method: "POST", headers: { origin, host: paired.host, cookie: paired.cookie, "content-type": "application/json" },
    body: JSON.stringify({ device, nonce: "b".repeat(64) }),
  });
  assert.equal(unsigned.status, 401);
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("host", paired.host);
    headers.set("cookie", paired.cookie);
    const response = await app.request(new URL(String(input), origin).href, { ...init, headers });
    if (String(input) === target) {
      assert.equal(response.headers.get("cache-control"), "no-store");
      const reply = await response.clone().json() as Record<string, string>;
      assert.deepEqual(Object.keys(reply), ["wrapped"]);
      assert.equal(Buffer.from(reply.wrapped, "base64").length, 12 + 32 + 16);
    }
    return response;
  };
  t.after(() => { globalThis.fetch = savedFetch; });
  const install = user().installId;
  local.setItem(REQUEST_KEY_STORAGE, paired.requestKey);
  await api.bootstrap();
  const key = await browserStorageKey(install, device);
  assert.equal(key.extractable, false);
  assert.equal(local.getItem(REQUEST_KEY_STORAGE), null, "without IndexedDB proof remains only in this tab");
  const algo = { name: "AES-GCM", iv: crypto.getRandomValues(new Uint8Array(12)) };
  const message = new TextEncoder().encode("test marker");
  const encrypted = await crypto.subtle.encrypt(algo, key, message);
  clearRequestKey();
  await assert.rejects(browserStorageKey(install, device));
  paired = await pairTestBrowser(app, origin, harness.broker.mintPairingToken());
  local.setItem(REQUEST_KEY_STORAGE, paired.requestKey);
  await api.bootstrap();
  const second = await browserStorageKey(install, device);
  assert.deepEqual(new Uint8Array(await crypto.subtle.decrypt(algo, second, encrypted)), message);
  await assert.rejects(browserStorageKey("wrong_install", device));
  const different = await browserStorageKey(install, "b".repeat(64));
  await assert.rejects(crypto.subtle.decrypt(algo, different, encrypted));
  clearRequestKey();
});
