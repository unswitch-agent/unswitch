// Runs a production checkout with disposable data and the normal OS sandbox.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// An ordinary vault lives outside the per-process macOS temporary directory.
const home = await realpath(await mkdtemp(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "unswitch-smoke-")));
const listener = createServer();
listener.listen(0, "127.0.0.1");
await once(listener, "listening");
const { port } = listener.address();
await new Promise(resolve => listener.close(resolve));
const shared = join(home, "Library", "CloudStorage", "Fixture", "Obsidian Vault");
await mkdir(shared, { recursive: true });
await mkdir(join(shared, ".obsidian"));
await mkdir(join(shared, "Projects"));
await writeFile(join(shared, "Projects", "First note.md"), "# Vault check\n\nA note from disk.\n");
const canonical = await realpath(shared);
const dataDir = join(home, "data");
const privateDir = join(dataDir, "broker-private");
const keyringFile = join(home, "smoke-keyring.json");
const keyringFixture = new URL("../tests/disposable-keyring.mjs", import.meta.url).href;
await mkdir(privateDir, { recursive: true, mode: 0o700 });
const smokeEnv = {
  ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, USERPROFILE: home, TEMP: home, TMP: home } : {}),
  HOME: home, TMPDIR: home, PATH: process.env.PATH, NODE_ENV: "production",
  UNSWITCH_DISABLE_HOST_PROMPTS: "1", UNSWITCH_PRINT_PAIRING_LINK: "1", TSX_DISABLE_CACHE: "1",
  UNSWITCH_DATA_DIR: dataDir, UNSWITCH_PORT: String(port), UNSWITCH_SMOKE_KEYRING_FILE: keyringFile,
};
// Pre-enroll `shared` through the real vault-HMAC-authenticated HostPermissions store.
execFileSync(process.execPath, [
  "--import", "tsx", "--import", keyringFixture, "--input-type=module", "-e",
  `import { EncryptedVaultStore } from "./server/store/credentials.ts";
   import { HostPermissions } from "./server/broker/host-permissions.ts";
   const vault = new EncryptedVaultStore(process.env.UNSWITCH_DATA_DIR);
   const hp = new HostPermissions(process.env.UNSWITCH_DATA_DIR + "/broker-private", () => {}, async () => {}, async () => {}, (d) => vault.hmacForPurpose("host-permissions", d));
   await hp.setFolder(process.argv[1], "write");`,
  canonical,
], { env: smokeEnv, stdio: "inherit" });
const child = spawn(process.execPath, ["--disable-sigusr1", "--import", "tsx", "--import", keyringFixture, "server/boot.mjs"], {
  env: smokeEnv,
  stdio: ["ignore", "pipe", "pipe"],
});
let pairingKey;
let stderr = "";
for (const stream of [child.stdout, child.stderr]) {
  let pending = "";
  const handleLine = (line) => {
    pairingKey ??= line.match(/#k=([a-f0-9]{64})\s*$/)?.[1];
    if (stream === child.stderr) stderr = (stderr + line + "\n").slice(-8000);
  };
  stream.setEncoding("utf8").on("data", chunk => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) handleLine(line);
  }).on("end", () => {
    if (pending) handleLine(pending);
    pending = "";
  });
}
const exited = once(child, "exit");
const closed = once(child, "close");
try {
  const origin = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null || child.signalCode) break;
    const page = await fetch(origin, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (page?.status === 200) {
      assert.ok(page.headers.get("content-security-policy"));
      assert.equal((await fetch(origin + "/api/bootstrap")).status, 401);
      if (!pairingKey) { await delay(150); continue; }
      ready = true;
      break;
    }
    await delay(150);
  }
  if (process.platform === "win32") {
    if (child.exitCode !== null || child.signalCode) await closed;
    assert.equal(ready, false);
    assert.match(stderr, /did not start: its process sandbox is not working/);
    assert.equal(child.exitCode, 1);
    console.log("Unsupported native Windows startup refused.");
  } else {
    assert.ok(ready, stderr.replace(/#k=[^\s]+/g, "#k=[redacted]"));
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
    const { runtime } = await bootstrap.json();
    assert.equal(runtime.sandbox, "os", runtime.sandboxDetail);
    const listing = await signed("/api/folders/browse?path=" + encodeURIComponent(home));
    assert.ok(listing.status >= 400, "The runtime cannot independently enumerate an unenrolled directory.");
    const allowedListing = await signed("/api/folders/browse?path=" + encodeURIComponent(shared));
    assert.equal(allowedListing.status, 200);
    assert.equal((await allowedListing.json()).path, canonical);
    const enrolled = await signed("/api/folders", "POST", JSON.stringify({ path: shared, mode: "write" }));
    assert.equal(enrolled.status, 200);
    assert.ok((await enrolled.json()).some(folder => folder.path === canonical && folder.writePolicy === "ask"));
    const configured = await signed("/api/notes/config", "PUT", JSON.stringify({ provider: "obsidian", path: shared }));
    assert.equal(configured.status, 200, configured.ok ? "" : await configured.text());
    for (const response of [configured, await signed("/api/notes")]) {
      const { workspace } = await response.json();
      assert.equal(workspace.rootPath, canonical);
      assert.ok(workspace.tree.find(n => n.path === "Projects")?.children.some(n => n.path === "Projects/First note.md"),
        "The Notes page must list existing Markdown files in the selected Obsidian vault");
    }
    const note = await signed("/api/notes/file?path=" + encodeURIComponent("Projects/First note.md"));
    assert.equal(note.status, 200);
    assert.match((await note.json()).content, /A note from disk/);
    console.log("Production startup, file sandbox, folder enrollment, UI policy and session gate passed.");
  }
} finally {
  if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
  await exited;
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
