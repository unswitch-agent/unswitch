// Shared v2 browser session pairing & per-request HMAC-SHA256 signing helper for Hono tests.
// Matches `src/lib/api.ts` and `server/security/gate.ts` (v2 proof only, no raw requestKey).

import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Hono } from "hono";
import { browserRequestText, listenerProofText, REQUEST_KEY_HEADER } from "../../shared/brand.ts";

export interface PairedTestBrowser {
  host: string;
  origin: string;
  cookie: string;
  requestKey: string;
  /** Performs an authenticated request using real v2 `/api/session/prove` + `challenge.digest.mac` signing. */
  request: (path: string, init?: RequestInit) => Promise<Response>;
  /** Builds signed headers for a single request (`POST /api/session/prove` + HMAC). */
  signHeaders: (method: string, path: string, body?: BodyInit | null, extra?: Record<string, string>) => Promise<Record<string, string>>;
}

export const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
export const hmacHex = (key: string, msg: string) => createHmac("sha256", key).update(msg).digest("hex");
export const listenerProofFor = (requestKey: string, nonce: string, origin: string) =>
  hmacHex(sha256Hex(requestKey), listenerProofText(nonce, origin));

export async function pairTestBrowser(
  app: Hono,
  origin: string,
  launchKey: string,
): Promise<PairedTestBrowser> {
  const host = new URL(origin).host;
  const res = await app.request(`${origin}/api/session`, {
    method: "POST",
    headers: { host, origin, "content-type": "application/json" },
    body: JSON.stringify({ k: launchKey }),
  });
  assert.equal(res.status, 200, "pairing should succeed");
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  const { requestKey } = (await res.clone().json()) as { requestKey: string };
  assert.match(requestKey, /^[a-f0-9]{64}$/);

  const keyHash = sha256Hex(requestKey);

  const signHeaders = async (
    method: string,
    path: string,
    body?: BodyInit | null,
    extra: Record<string, string> = {},
  ): Promise<Record<string, string>> => {
    const nonce = randomBytes(32).toString("hex");
    const proveRes = await app.request(`${origin}/api/session/prove`, {
      method: "POST",
      headers: { host, origin, cookie, "content-type": "application/json" },
      body: JSON.stringify({ nonce, version: 2 }),
    });
    assert.equal(proveRes.status, 200, `v2 /api/session/prove failed (${proveRes.status})`);
    const { proofs, challenge } = (await proveRes.json()) as { proofs: string[]; challenge: string };
    assert.match(challenge, /^[a-f0-9]{64}$/);
    const combined = sha256Hex(nonce + challenge);
    const expected = hmacHex(keyHash, listenerProofText(combined, origin));
    assert.ok(Array.isArray(proofs) && proofs.includes(expected), "listener proof must match origin-bound HMAC");

    const url = new URL(path.startsWith("http") ? path : `${origin}${path}`);
    const target = `${url.pathname}${url.search}`;
    const bytes = new Uint8Array(await new Response(body ?? null).arrayBuffer());
    const digest = sha256Hex(bytes);
    const mac = hmacHex(keyHash, browserRequestText(challenge, origin, method.toUpperCase(), target, digest));
    return {
      host,
      origin,
      cookie,
      [REQUEST_KEY_HEADER]: `${challenge}.${digest}.${mac}`,
      ...extra,
    };
  };

  const request = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const method = (init.method ?? "GET").toUpperCase();
    const extra: Record<string, string> = {};
    if (init.headers) {
      new Headers(init.headers).forEach((v, k) => {
        extra[k] = v;
      });
    }
    const headers = await signHeaders(method, path, init.body ?? null, extra);
    const fullUrl = path.startsWith("http") ? path : `${origin}${path}`;
    return app.request(fullUrl, { ...init, method, headers });
  };

  return { host, origin, cookie, requestKey, request, signHeaders };
}
