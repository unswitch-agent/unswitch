// Runs a production checkout with disposable data and the normal OS sandbox.
import assert from "node:assert/strict";
import { checkPairedSession } from "./smoke-session.mjs";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// An ordinary vault lives outside the per-process macOS temporary directory.
const home = await realpath(
  await mkdtemp(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "unswitch-smoke-")),
);
const listener = createServer();
listener.listen(0, "127.0.0.1");
await once(listener, "listening");
const { port } = listener.address();
await new Promise((resolve) => listener.close(resolve));
const shared = join(home, "Library", "CloudStorage", "Fixture", "Obsidian Vault");
await mkdir(shared, { recursive: true });
await mkdir(join(shared, ".obsidian"));
await mkdir(join(shared, "Projects"));
await writeFile(join(shared, "Projects", "First note.md"), "# Vault check\n\nA note from disk.\n");
const canonical = await realpath(shared);
const orphan = join(home, "orphan");
await mkdir(orphan);
const dataDir = join(home, "data");
const privateDir = join(dataDir, "broker-private");
const keyringFile = join(home, "smoke-keyring.json");
const keyringFixture = new URL("../tests/disposable-keyring.mjs", import.meta.url).href;
await mkdir(privateDir, { recursive: true, mode: 0o700 });
const recoveryFile = join(home, "smoke-recovery");
await writeFile(recoveryFile, randomBytes(32).toString("hex"), { mode: 0o600 });
const smokeEnv = {
  UNSWITCH_RECOVERY_FILE: recoveryFile,
  ...(process.platform === "win32"
    ? { SystemRoot: process.env.SystemRoot, USERPROFILE: home, TEMP: home, TMP: home }
    : {}),
  HOME: home,
  TMPDIR: home,
  PATH: process.env.PATH,
  NODE_ENV: "production",
  UNSWITCH_DISABLE_HOST_PROMPTS: "1",
  UNSWITCH_PRINT_PAIRING_LINK: "1",
  TSX_DISABLE_CACHE: "1",
  UNSWITCH_DATA_DIR: dataDir,
  UNSWITCH_PORT: String(port),
  UNSWITCH_SMOKE_KEYRING_FILE: keyringFile,
};
// Set up the profile, then seed both owners of a confirmed folder. Leave a second, broker-only grant to
// exercise startup recovery after an interrupted enrollment. Neither path may prompt the host.
execFileSync(
  process.execPath,
  [
    "--import",
    "tsx",
    "--import",
    keyringFixture,
    "--input-type=module",
    "-e",
    `import { hostOptions } from "./server/broker/storage-setup.ts";
   import { EncryptedVaultStore } from "./server/store/credentials.ts";
   import { HostPermissions } from "./server/broker/host-permissions.ts";
   import { addVerifiedFolder } from "./server/files/grants.ts";
   import { flush, LOCAL_USER } from "./server/store/db.ts";
   import { unlockProfile } from "./server/store/profile.ts";
   const dir = process.env.UNSWITCH_DATA_DIR;
   const profile = await unlockProfile(dir, hostOptions(dir));
   const vault = new EncryptedVaultStore(dir, undefined, profile.vaultKey);
   vault.writeBlob("smoke:fixture", { marker: "disposable" });
   const hp = new HostPermissions(dir + "/broker-private", () => {}, async () => {}, async () => {}, (d) => vault.hmacForPurpose("host-permissions", d));
   const verified = await hp.setFolder(process.argv[1], "write");
   addVerifiedFolder(LOCAL_USER, verified, "write");
   await hp.setFolder(process.argv[2], "read");
   flush();
   profile.close();`,
    canonical,
    orphan,
  ],
  { env: smokeEnv, stdio: "inherit" },
);
const backup = join(home, "encrypted-backup");
const restored = join(home, "restored");
const webkitCheck = join(home, "check-webkit-pairing");
function maintenance(...args) {
  execFileSync(
    process.execPath,
    ["--disable-sigusr1", "--import", "tsx", "--import", keyringFixture, "server/storage-command.ts", ...args],
    { env: smokeEnv, stdio: "inherit" },
  );
}
async function runProduction(first) {
  const child = spawn(
    process.execPath,
    ["--disable-sigusr1", "--import", "tsx", "--import", keyringFixture, "server/boot.mjs"],
    {
      env: first ? smokeEnv : { ...smokeEnv, UNSWITCH_RECOVERY_FILE: undefined },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let pairingKey;
  let stderr = "";
  for (const stream of [child.stdout, child.stderr]) {
    let pending = "";
    const handleLine = (line) => {
      pairingKey ??= line.match(/#k=([a-f0-9]{64})\s*$/)?.[1];
      if (stream === child.stderr) stderr = (stderr + line + "\n").slice(-8000);
    };
    stream
      .setEncoding("utf8")
      .on("data", (chunk) => {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) handleLine(line);
      })
      .on("end", () => {
        if (pending) handleLine(pending);
        pending = "";
      });
  }
  const exited = once(child, "exit");
  const closed = once(child, "close");
  try {
    const origin = `http://127.0.0.1:${port}`;
    let ready = false;
    const startupDeadline = Date.now() + 90_000;
    while (Date.now() < startupDeadline) {
      if (child.exitCode !== null || child.signalCode) break;
      const page = await fetch(origin, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (page?.status === 200) {
        assert.ok(page.headers.get("content-security-policy"));
        assert.equal((await fetch(origin + "/api/bootstrap")).status, 401);
        if (!pairingKey) {
          await delay(150);
          continue;
        }
        ready = true;
        break;
      }
      await delay(150);
    }
    if (process.platform === "win32") {
      if (child.exitCode !== null || child.signalCode) await closed;
      assert.equal(ready, false);
      assert.match(stderr, /did not start: its process sandbox is not working/);
      assert.equal(child.exitCode, 77);
      console.log("Unsupported native Windows startup refused.");
    } else {
      assert.ok(ready, stderr.replace(/#k=[^\s]+/g, "#k=[redacted]") || "Timed out waiting for the authenticated UI.");
      const { signed, folders } = await checkPairedSession(origin, pairingKey);
      assert.ok(
        folders.some(
          (folder) => folder.path === canonical && !folder.requiresReauthorization && folder.writePolicy === "ask",
        ),
      );
      const dropped = await signed("/api/folders/browse?path=" + encodeURIComponent(orphan));
      assert.equal(dropped.status, 400, "Startup must revoke the uncommitted host grant.");
      const listing = await signed("/api/folders/browse?path=" + encodeURIComponent(home));
      assert.ok(listing.status >= 400, "The runtime cannot independently enumerate an unenrolled directory.");
      const allowedListing = await signed("/api/folders/browse?path=" + encodeURIComponent(shared));
      assert.equal(allowedListing.status, 200);
      assert.equal((await allowedListing.json()).path, canonical);
      const internal = await signed("/api/notes/config", "PUT", JSON.stringify({ provider: "builtin" }));
      assert.equal(internal.status, 200, internal.ok ? "" : await internal.text());
      const path = "Sealed smoke fixture.md";
      const content = "Verified encrypted Notes roundtrip.";
      if (first) {
        const written = await signed("/api/notes/file", "PUT", JSON.stringify({ path, content }));
        assert.equal(written.status, 200, written.ok ? "" : await written.text());
      }
      const internalNote = await signed("/api/notes/file?path=" + encodeURIComponent(path));
      assert.equal(internalNote.status, 200);
      assert.equal((await internalNote.json()).content, content);
      for (const file of await readdir(join(dataDir, "notes"))) {
        assert.ok(file.endsWith(".enc"));
        const saved = await readFile(join(dataDir, "notes", file));
        assert.ok(!saved.includes(content) && !saved.includes(path));
      }
      const configured = await signed(
        "/api/notes/config",
        "PUT",
        JSON.stringify({ provider: "obsidian", path: shared }),
      );
      assert.equal(configured.status, 200, configured.ok ? "" : await configured.text());
      for (const response of [configured, await signed("/api/notes")]) {
        const { workspace } = await response.json();
        assert.equal(workspace.rootPath, canonical);
        assert.ok(
          workspace.tree.find((n) => n.path === "Projects")?.children.some((n) => n.path === "Projects/First note.md"),
          "The Notes page must list existing Markdown files in the selected Obsidian vault",
        );
      }
      const note = await signed("/api/notes/file?path=" + encodeURIComponent("Projects/First note.md"));
      assert.equal(note.status, 200);
      assert.match((await note.json()).content, /A note from disk/);
      console.log("Production startup, file sandbox, folder reconciliation, UI policy and session gate passed.");
      if (first && process.platform === "darwin") {
        // Exercise the built page in Safari's engine. Node's fetch can't reproduce
        // WebKit applying the document referrer policy to the Origin header.
        const link = await signed("/api/session/pair", "POST", JSON.stringify({ target: "local" }));
        assert.equal(link.status, 200);
        const { url } = await link.json();
        const webkit = spawn(webkitCheck, { stdio: ["pipe", "ignore", "inherit"], timeout: 60_000 });
        webkit.stdin.end(url);
        const [code] = await once(webkit, "exit");
        assert.equal(code, 0, "WebKit must open a fresh pairing link and reach setup");
        console.log("WebKit pairing passed.");
      }
    }
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    await exited;
  }
}
try {
  // Compile before starting the broker so compilation can't outlast a one-time link.
  if (process.platform === "darwin") execFileSync("swiftc", ["tests/WebKitPairing.swift", "-o", webkitCheck]);
  await runProduction(true);
  if (process.platform !== "win32") {
    const keys = await readFile(keyringFile);
    const header = await readFile(join(privateDir, "storage-v2", "profile.json"));
    await runProduction(false);
    assert.ok(keys.equals(await readFile(keyringFile)), "An existing installation must only read its keys.");
    assert.deepEqual(header, await readFile(join(privateDir, "storage-v2", "profile.json")));
    assert.equal((await readFile(join(dataDir, "state.enc"))).includes(canonical), false);
    maintenance("backup", backup);
    maintenance("verify", backup);
    maintenance("restore", backup, restored);
    assert.equal(
      await readFile(join(shared, "Projects", "First note.md"), "utf8"),
      "# Vault check\n\nA note from disk.\n",
    );
    console.log("Reinstall, backup and clean restore passed.");
  }
} finally {
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
