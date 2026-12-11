// Shared production startup check for ordinary installs and the Windows release runner.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";

export async function checkPairedSession(origin, pairingKey) {
  const paired = await fetch(origin + "/api/session", { method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ k: pairingKey }) });
  assert.equal(paired.status, 200);
  const { requestKey } = await paired.json();
  const cookie = paired.headers.get("set-cookie")?.split(";")[0];
  const hash = value => createHash("sha256").update(value).digest("hex");
  const sign = value => createHmac("sha256", hash(requestKey)).update(value).digest("hex");
  async function signed(target, method = "GET", body) {
    const nonce = randomBytes(32).toString("hex");
    const res = await fetch(origin + "/api/session/prove", { method: "POST", headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify({ version: 2, nonce }) });
    assert.equal(res.status, 200);
    const { challenge, proofs } = await res.json();
    assert.deepEqual(proofs, [sign("listener:" + hash(nonce + challenge) + ":" + origin)]);
    const digest = hash(body ?? "");
    const mac = sign(JSON.stringify(["unswitch-request-v2", challenge, origin, method, target, digest]));
    const headers = { cookie, origin, "x-unswitch-key": [challenge, digest, mac].join("."), "content-type": "application/json" };
    return fetch(origin + target, { method, headers, body });
  }
  const bootstrap = await signed("/api/bootstrap");
  assert.equal(bootstrap.status, 200);
  const { runtime, folders } = await bootstrap.json();
  assert.equal(runtime.sandbox, "os", runtime.sandboxDetail);
  return { signed, runtime, folders };
}
