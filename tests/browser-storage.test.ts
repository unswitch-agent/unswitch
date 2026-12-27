import assert from "node:assert/strict";
import { it } from "node:test";
import { storageKey } from "../shared/brand.ts";
import { setBrowserValue } from "../src/lib/browserData.ts";
import { forgetLocal, readDrafts, REQUEST_KEY_STORAGE, startedOver, STORAGE_KEYS } from "../src/lib/storage.ts";

it("keeps the authenticated session when bootstrap detects a new install and clears it on explicit reset", (t) => {
  class BrowserStorage {
    [key: string]: unknown;
    getItem(key: string) { return Object.hasOwn(this, key) ? this[key] : null; }
    setItem(key: string, value: string) { this[key] = value; }
    removeItem(key: string) { delete this[key]; }
  }
  const storage = new BrowserStorage();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  assert.equal(startedOver("first-install"), false);
  void setBrowserValue(storageKey("drafts"), JSON.stringify({ chat: "old draft" }));
  storage.setItem(STORAGE_KEYS.theme, "dark");
  storage.setItem(REQUEST_KEY_STORAGE, "newly-issued-key");

  assert.equal(startedOver("second-install"), true);
  assert.equal(storage.getItem(REQUEST_KEY_STORAGE), "newly-issued-key");
  assert.deepEqual(readDrafts(), {});
  assert.equal(startedOver("second-install"), false);

  forgetLocal();
  assert.equal(storage.getItem(REQUEST_KEY_STORAGE), null);
  assert.equal(storage.getItem(STORAGE_KEYS.theme), "dark");
});

it("does not log out concurrent requests when a sibling request aborts or hits a network error", { timeout: 10_000 }, async (t) => {
  const { createHash, createHmac } = await import("node:crypto");
  const { listenerProofText } = await import("../shared/brand.ts");

  const origin = "http://localhost:8787";
  const key = "a".repeat(64);
  const keyHash = createHash("sha256").update(key).digest("hex");
  const storageMap = new Map<string, string>([[REQUEST_KEY_STORAGE, key]]);
  const fakeWindow = {
    location: { origin },
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
      removeItem: (k: string) => { storageMap.delete(k); },
    },
    addEventListener: () => undefined,
  };
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });

  let unauthorizedCalls = 0;
  let markFirstProveEntered!: () => void;
  const firstProveEntered = new Promise<void>(resolve => { markFirstProveEntered = resolve; });
  let releaseSecondProve!: () => void;
  let markSecondProveEntered!: () => void;
  const secondProveEntered = new Promise<void>((r) => { markSecondProveEntered = r; });
  let proveCallCount = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/session/prove") {
      const idx = ++proveCallCount;
      const body = JSON.parse(String(init?.body ?? "{}")) as { nonce: string };
      if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (idx === 1) {
        markFirstProveEntered();
        return await new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      if (idx === 2) {
        markSecondProveEntered();
        await new Promise<void>((r) => { releaseSecondProve = r; });
      }
      const challenge = "b".repeat(64);
      const combined = createHash("sha256").update(body.nonce + challenge).digest("hex");
      const proof = createHmac("sha256", keyHash).update(listenerProofText(combined, origin)).digest("hex");
      return new Response(JSON.stringify({ challenge, proofs: [proof] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const { apiRequest, setOnUnauthorized } = await import("../src/lib/api.ts");
  setOnUnauthorized(() => { unauthorizedCalls++; });
  t.after(() => {
    setOnUnauthorized(null);
    globalThis.fetch = origFetch;
    if (origWindow) Object.defineProperty(globalThis, "window", origWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });

  const ac = new AbortController();
  const reqA = apiRequest("GET", "/chats", undefined, ac.signal);
  await firstProveEntered;
  const reqB = apiRequest<{ ok: boolean }>("GET", "/settings");
  // Wait deterministically until request B has entered prove() before aborting request A.
  await secondProveEntered;
  ac.abort();
  await assert.rejects(() => reqA, /Abort/);
  releaseSecondProve();
  const resB = await reqB;
  assert.deepEqual(resB, { ok: true });
  assert.equal(unauthorizedCalls, 0, "aborting request A must NEVER log out healthy concurrent request B");
  assert.equal(storageMap.get(REQUEST_KEY_STORAGE), key, "request key must remain intact");
});

it("treats benign proof-epoch shifts as non-401, blocks /api/../ traversal, and materializes FormData consistently", async (t) => {
  const { createHash, createHmac } = await import("node:crypto");
  const { listenerProofText, REQUEST_KEY_HEADER } = await import("../shared/brand.ts");

  const origin = "http://localhost:8787";
  const key = "c".repeat(64);
  const keyHash = createHash("sha256").update(key).digest("hex");
  const storageMap = new Map<string, string>([[REQUEST_KEY_STORAGE, key]]);
  const fakeWindow = {
    location: { origin },
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
      removeItem: (k: string) => { storageMap.delete(k); },
    },
    addEventListener: () => undefined,
  };
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });

  const { apiFetch, ApiError, clearRequestKey, invalidateListenerProof, isUnauthorizedError, setOnUnauthorized } = await import("../src/lib/api.ts");
  let unauthorizedCalls = 0;
  setOnUnauthorized(() => { unauthorizedCalls++; });

  let shiftEveryProve = true;
  let clearKeyOnProve = false;
  const captured: { headers: Headers | null; body: ArrayBuffer | null } = { headers: null, body: null };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/session/prove") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { nonce: string };
      if (clearKeyOnProve) { clearKeyOnProve = false; clearRequestKey(); }
      else if (shiftEveryProve) invalidateListenerProof();
      const challenge = "d".repeat(64);
      const combined = createHash("sha256").update(body.nonce + challenge).digest("hex");
      const proof = createHmac("sha256", keyHash).update(listenerProofText(combined, origin)).digest("hex");
      return new Response(JSON.stringify({ challenge, proofs: [proof] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    captured.headers = new Headers(init?.headers);
    captured.body = init?.body instanceof ArrayBuffer ? init.body : null;
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  t.after(() => {
    setOnUnauthorized(null);
    globalThis.fetch = origFetch;
    if (origWindow) Object.defineProperty(globalThis, "window", origWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });

  // 1. Path traversal out of /api/ must be rejected before touching fetch.
  await assert.rejects(() => apiFetch("/api/../etc/passwd"), TypeError);

  // 2. Repeated benign epoch shifts throw non-401 proof-stale and never trigger logout.
  await assert.rejects(
    () => apiFetch("/api/settings"),
    (err: unknown) => err instanceof ApiError && err.status === 0 && err.code === "proof-stale" && !isUnauthorizedError(err),
  );
  assert.equal(unauthorizedCalls, 0, "benign proof-stale shift must never trigger unauthorized logout");

  // 2b. Key change/logout mid-prove throws structured ApiError (never a raw Symbol).
  clearKeyOnProve = true;
  await assert.rejects(
    () => apiFetch("/api/settings"),
    (err: unknown) => err instanceof ApiError && err.status === 0 && err.code === "session-changed" && !isUnauthorizedError(err),
  );
  storageMap.set(REQUEST_KEY_STORAGE, key);

  // 3. FormData is materialized once so the signed SHA-256 digest matches the transmitted bytes & boundary.
  shiftEveryProve = false;
  const fd = new FormData();
  fd.append("field", "hello-multipart");
  const res = await apiFetch("/api/voice/transcribe", { method: "POST", body: fd });
  assert.equal(res.status, 200);
  assert.ok(captured.body instanceof ArrayBuffer, "FormData must be materialized to stable bytes");
  assert.match(captured.headers?.get("content-type") ?? "", /^multipart\/form-data; boundary=/);
  const sentProof = captured.headers?.get(REQUEST_KEY_HEADER) ?? "";
  const [, signedDigest] = sentProof.split(".");
  const actualDigest = createHash("sha256").update(Buffer.from(captured.body)).digest("hex");
  assert.equal(signedDigest, actualDigest, "signed digest must exactly match transmitted FormData bytes");
});
