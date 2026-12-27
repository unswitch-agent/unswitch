import assert from "node:assert/strict";
import { type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it, type TestContext } from "node:test";
import { dispatchBrowserRpc } from "../server/broker/rpc/browser.ts";
import { BrowserAuthority } from "../server/broker/browser-authority.ts";
import { BrowserPermissions } from "../server/broker/browser-permissions.ts";
import { validateParsedProxyRequest } from "../server/broker/browser-egress-gate.ts";
import { DirectAccounts } from "../server/broker/direct-accounts.ts";
import { BrokerWebPolicyOwner } from "../server/broker/web-policy-owner.ts";
import { DisclosureReviewer } from "../server/disclosure/service.ts";
import type { BrowserReply } from "../server/egress/dispatch.ts";
import type { CheckedWebRequest } from "../server/egress/request.ts";
import { verifyImageForLaunch, type BrowserGuestHandle } from "../server/guest/browser-launch.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { attachJsonLineReader, encodeJsonLine } from "../server/workers/framing.mjs";
import { deferred } from "./helpers/deferred.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface FakeBrowserRig {
  guestOut: PassThrough;
  guestIn: PassThrough;
  proxyOut: PassThrough;
  proxyIn: PassThrough;
  guestCommands: Record<string, unknown>[];
  cookieSnapshot: unknown;
  storageSnapshot: unknown;
  rejectRestore?: boolean;
  proxyReplies: Record<string, unknown>[];
  killed: boolean;
  sendGuest: (frame: Record<string, unknown>) => void;
  sendProxyRequest: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

function createFakeRig(opts: { sandboxVerified?: boolean; chromiumMajor?: number; delayCommandsMs?: number } = {}): {
  rig: FakeBrowserRig;
  launchGuest: () => BrowserGuestHandle;
  spawnProxyWorker: () => ChildProcess;
} {
  const guestIn = new PassThrough();
  const guestOut = new PassThrough();
  const guestErr = new PassThrough();
  const proxyTunnel = new PassThrough();
  const proxyIn = new PassThrough();
  const proxyOut = new PassThrough();
  const proxyErr = new PassThrough();
  const proxyFd3 = new PassThrough();

  const guestEmitter = new EventEmitter() as ChildProcessWithoutNullStreams;
  Object.assign(guestEmitter, {
    stdin: guestIn,
    stdout: guestOut,
    stderr: guestErr,
    kill: () => {
      rig.killed = true;
      guestEmitter.emit("close", 0, "SIGKILL");
      return true;
    },
  });

  const proxyEmitter = new EventEmitter() as ChildProcess;
  Object.assign(proxyEmitter, {
    stdin: proxyIn,
    stdout: proxyOut,
    stderr: proxyErr,
    stdio: [proxyIn, proxyOut, proxyErr, proxyFd3],
    kill: () => {
      proxyEmitter.emit("close", 0, "SIGKILL");
      return true;
    },
  });

  const pendingProxy = new Map<number, (reply: Record<string, unknown>) => void>();
  let nextProxyId = 1;

  const rig: FakeBrowserRig = {
    guestOut,
    guestIn,
    proxyOut,
    proxyIn,
    guestCommands: [],
    cookieSnapshot: [],
    storageSnapshot: [],
    proxyReplies: [],
    killed: false,
    sendGuest: (frame) => guestOut.write(encodeJsonLine(frame)),
    sendProxyRequest: (req) => {
      const id = nextProxyId++;
      return new Promise((resolve) => {
        pendingProxy.set(id, resolve);
        proxyOut.write(encodeJsonLine({ op: "http_request", id, ...req }));
      });
    },
  };

  attachJsonLineReader(proxyIn, (line) => {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    rig.proxyReplies.push(parsed);
    const id = parsed.id as number;
    const waiter = pendingProxy.get(id);
    if (waiter) {
      pendingProxy.delete(id);
      waiter(parsed);
    }
  });

  attachJsonLineReader(guestIn, (line) => {
    const cmd = JSON.parse(line) as Record<string, unknown>;
    rig.guestCommands.push(cmd);
    if (cmd.op === "boot") {
      rig.sendGuest({
        op: "ready",
        chromiumVersion: `${opts.chromiumMajor ?? 136}.0.0.0`,
        chromiumMajor: opts.chromiumMajor ?? 136,
        sandboxVerified: opts.sandboxVerified ?? true,
        docEpoch: 1,
        viewport: { width: 1280, height: 800 },
      });
      return;
    }
    const respond = () => {
      if (rig.killed) return;
      if (cmd.op === "cookie_checkpoint" || cmd.op === "restore_cookies") {
        rig.sendGuest({ op: "reply", id: cmd.id, ok: cmd.op === "cookie_checkpoint" || !rig.rejectRestore,
          result: cmd.op === "cookie_checkpoint" ? { cookies: rig.cookieSnapshot, storage: rig.storageSnapshot } : true });
      } else if (cmd.op === "open") {
        rig.sendGuest({ op: "reply", id: cmd.id, ok: true, result: { url: cmd.url, title: "Test Portal", docEpoch: 2 } });
      } else if (cmd.op === "snapshot") {
        rig.sendGuest({
          op: "reply",
          id: cmd.id,
          ok: true,
          result: {
            url: "https://portal.example.test/",
            title: "Portal",
            docEpoch: 2,
            readyState: "complete",
            hasPasswordField: true,
            hasCaptchaSignal: false,
            text: "Card 4111-1111-1111-1111 and Bearer synthetic-browser-credential-example",
            elements: [
              { ref: "@e1", tag: "button", role: "button", name: "Continue", inputType: "", isPassword: false, isSubmit: false, isFileInput: false, isDownloadLink: false, formActionOrigin: "", disabled: false, readonly: false, href: "" },
              { ref: "@e2", tag: "input", role: "textbox", name: "Password", inputType: "password", isPassword: true, isSubmit: false, isFileInput: false, isDownloadLink: false, formActionOrigin: "https://portal.example.test", disabled: false, readonly: false, href: "" },
            ],
          },
        });
      } else if (cmd.id !== undefined) {
        rig.sendGuest({ op: "reply", id: cmd.id, ok: true, result: { ok: true, url: "https://portal.example.test/", docEpoch: 2 } });
      }
    };
    if (opts.delayCommandsMs) setTimeout(respond, opts.delayCommandsMs);
    else setImmediate(respond);
  });

  return {
    rig,
    spawnProxyWorker: () => {
      setImmediate(() => {
        proxyOut.write(encodeJsonLine({ op: "ca", pem: "-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n" }));
      });
      return proxyEmitter;
    },
    launchGuest: () => {
      setImmediate(() => {
        guestOut.write("UNSWITCH-BROWSER-GUEST/1\n");
      });
      return {
        child: guestEmitter,
        proxyTunnel,
        shutdownComplete: Promise.resolve(),
        kill: () => { guestEmitter.kill("SIGKILL"); },
      };
    },
  };
}

function makeAuthority(opts: {
  rigOpts?: Parameters<typeof createFakeRig>[0];
  onImageCheck?: () => void;
  presenceTtlMs?: number;
  maxBandwidthBps?: number;
  dispatch?: (url: string) => Promise<BrowserReply>;
  installedApps?: string[];
  denyOrigin?: string;
} = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-browser-auth-"));
  const vault = new EncryptedVaultStore(tmpDir, { requireOsKeyring: false }).markBrokerOwned();
  const direct = new DirectAccounts(vault, tmpDir, fetch);
  const reviewer = new DisclosureReviewer(tmpDir, () => {});
  const webPolicy = new BrokerWebPolicyOwner(tmpDir, vault, direct, reviewer, () => {});
  webPolicy.handleInitialize({ apps: opts.installedApps ?? ["gmail", "slack"] });
  if (opts.denyOrigin) {
    webPolicy.commitWebPolicy({
      webRules: [{ target: opts.denyOrigin, scope: "site", access: "read", decision: "deny" }],
    });
  }
  const fake = createFakeRig(opts.rigOpts);
  const dispatched: string[] = [];
  const authority = new BrowserAuthority(tmpDir, webPolicy, vault, {
    launchGuest: fake.launchGuest,
    getImageStatus: () => {
      opts.onImageCheck?.();
      return { installed: true, ready: true, disabled: false, imageDir: null,
        hardwareAccel: { available: true, engine: "hvf" } };
    },
    spawnProxyWorker: fake.spawnProxyWorker,
    presenceTtlMs: opts.presenceTtlMs ?? 15_000,
    maxBandwidthBps: opts.maxBandwidthBps ?? 1_500_000,
    dispatchBrowser: async (_dir, req: CheckedWebRequest, signal, authorize) => {
      await authorize();
      signal.throwIfAborted();
      dispatched.push(req.url);
      if (opts.dispatch) return opts.dispatch(req.url);
      return { status: 200, headers: ["content-type", "text/html"], bodyBase64: Buffer.from("<h1>ok</h1>").toString("base64") };
    },
  });
  cleanups.push(async () => {
    await authority.stopAll();
    reviewer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { authority, rig: fake.rig, dispatched, webPolicy, vault, tmpDir };
}

/** An installed image with small files, a count of how often its largest file is read, and a real authority over it. */
function installedImage(t: TestContext) {
  const { webPolicy, vault, tmpDir } = makeAuthority();
  const dir = path.join(tmpDir, "browser-guest", process.platform + "-" + process.arch);
  const file = (name: string) => path.join(dir, name);
  const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
  const rootfs = Buffer.alloc(3 * 1024 * 1024, "r");
  const assets: Record<string, Buffer> = { "vmlinuz-virt": Buffer.from("fixture kernel"), "rootfs.ext4": rootfs };
  const manifest = JSON.stringify({ assets: { kernel: "vmlinuz-virt", rootfs: "rootfs.ext4" },
    checksums: { kernel: sha256(assets["vmlinuz-virt"]!), rootfs: sha256(rootfs) } });
  fs.mkdirSync(file("image"), { recursive: true });
  for (const [name, data] of Object.entries(assets)) fs.writeFileSync(file("image/" + name), data);
  fs.writeFileSync(file("image/manifest.json"), manifest);
  fs.writeFileSync(file("release.json"), JSON.stringify({ version: 11, platform: process.platform, arch: process.arch,
    chromiumVersion: "145.0.0.0", sums: { "image/manifest.json": sha256(manifest),
      ...Object.fromEntries(Object.entries(assets).map(([name, data]) => ["image/" + name, sha256(data)])) } }));
  const reads = { count: 0 };
  const counted = <T extends (...args: never[]) => unknown>(open: T) => (...args: Parameters<T>) => {
    if (String(args[0]).endsWith("rootfs.ext4") && args[1] !== "w") reads.count++;
    return open(...args) as ReturnType<T>;
  };
  t.mock.method(fs, "openSync", counted(fs.openSync));
  t.mock.method(fs, "createReadStream", counted(fs.createReadStream));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return { authority: new BrowserAuthority(tmpDir, webPolicy, vault), dir, file, rootfs, reads };
}

const cookieKey = "hosted-browser:cookies:v1";
const storageKey = "hosted-browser:storage:v1";
const sessionCookie = {
  name: "demo", value: "synthetic-session-marker", expires: -1, secure: true, path: "/account",
  httpOnly: true, sameSite: "Lax", domain: "portal.example.test",
};

describe("Hosted Browser vault", () => {
  const begin = { chatId: "chat_fixture", initialOrigin: "https://portal.example.test" };
  const storage = { origin: begin.initialOrigin, local: [["device", "synthetic-device"]], session: [["login", "synthetic-login"]] };

  it("reports the launch image on focus and during startup without repeated disk verification", async () => {
    let checks = 0;
    const { authority } = makeAuthority({ onImageCheck: () => { checks++; } });
    const pending = authority.begin(begin);
    assert.equal(authority.status().install.state, "ready");
    await pending;
    for (let i = 0; i < 10; i++) assert.equal(authority.status().image.ready, true);
    assert.equal(checks, 1);
    await authority.stop();
    assert.equal(authority.status().active, null);
    assert.equal(checks, 2, "one fresh check for the idle status and installer display together");
    await authority.begin(begin);
    assert.equal(checks, 3, "a new launch always rechecks its image");
  });

  it("reads an installed image again only when one of its files changed, and never trusts a failed check", t => {
    const { authority, file, rootfs, reads } = installedImage(t);
    for (let i = 0; i < 3; i++) assert.equal(authority.status().image.version, 11);
    assert.equal(reads.count, 1);
    for (const [i, name] of ["release.json", "image/manifest.json", "image/vmlinuz-virt", "image/rootfs.ext4"].entries()) {
      const copy = file(name) + ".copy";
      fs.copyFileSync(file(name), copy);
      fs.renameSync(copy, file(name));
      for (let n = 0; n < 2; n++) assert.equal(authority.status().image.version, 11);
      assert.equal(reads.count, i + 2, name + " was replaced with the same content");
    }
    // Same size and same modification time.
    const { atime, mtime } = fs.statSync(file("image/rootfs.ext4"));
    fs.writeFileSync(file("image/rootfs.ext4"), Buffer.alloc(rootfs.length, "x"));
    fs.utimesSync(file("image/rootfs.ext4"), atime, mtime);
    for (let n = 1; n <= 2; n++) {
      const { image, install } = authority.status();
      assert.equal(image.ready, false);
      assert.match(image.reason ?? "", /checksum mismatch for rootfs\.ext4/);
      assert.notEqual(install.state, "ready");
      assert.equal(reads.count, 5 + n, "a failed check is repeated");
    }
    fs.writeFileSync(file("image/rootfs.ext4"), rootfs);
    assert.equal(authority.status().image.version, 11);
  });

  it("checks the whole image once more for a launch while the broker keeps running", async t => {
    const { authority, dir, file, rootfs, reads } = installedImage(t);
    assert.equal(authority.status().image.version, 11);
    let turns = 0;
    const timer = setInterval(() => { turns++; }, 0);
    await verifyImageForLaunch(dir);
    clearInterval(timer);
    assert.ok(turns > 0, "other work ran during the check");
    assert.equal(reads.count, 2, "a launch does not rely on the earlier result");
    assert.equal(authority.status().image.version, 11);
    assert.equal(reads.count, 2, "the status reuses the launch check");

    const changing = verifyImageForLaunch(dir);
    fs.appendFileSync(file("image/vmlinuz-virt"), "");
    fs.utimesSync(file("image/vmlinuz-virt"), 1, 1);
    await assert.rejects(changing, /changed while it was being checked/);
    fs.writeFileSync(file("image/rootfs.ext4"), Buffer.alloc(rootfs.length, "x"));
    await assert.rejects(verifyImageForLaunch(dir), /checksum mismatch/);
    assert.equal(authority.status().image.ready, false);
  });

  it("stops a browser that was cancelled while its image was being checked", async () => {
    const fake = createFakeRig();
    const { webPolicy, vault, tmpDir } = makeAuthority();
    const checked = deferred<void>();
    const checking = deferred<void>();
    const authority = new BrowserAuthority(tmpDir, webPolicy, vault, {
      spawnProxyWorker: fake.spawnProxyWorker,
      launchGuest: async () => { checking.resolve(); await checked.promise; return fake.launchGuest(); },
      getImageStatus: () => ({ installed: true, ready: true, disabled: false, imageDir: null, hardwareAccel: { available: true, engine: "hvf" } }),
    });
    const abort = new AbortController();
    const started = authority.begin({ ...begin, signal: abort.signal });
    await checking.promise;
    abort.abort();
    checked.resolve();
    await assert.rejects(started, /cancelled/);
    assert.equal(fake.rig.killed, true);
    assert.equal(authority.status().active, null);
  });

  it("saves first-party Web Storage encrypted and lists and clears sites even without cookies", async () => {
    const { authority, rig, vault, tmpDir } = makeAuthority();
    const other = { ...storage, origin: "https://outside.example.org" };
    vault.writeBlob(storageKey, [other]);
    await authority.begin({ ...begin, savedResources: [begin.initialOrigin] });
    rig.storageSnapshot = [storage, { ...storage, origin: "https://assets.example.test" }, { ...other, local: [] }];
    await authority.stop();
    assert.ok(!fs.readFileSync(path.join(tmpDir, "broker-private", "vault.enc")).includes("synthetic-login"));
    const reopened = new EncryptedVaultStore(tmpDir, { requireOsKeyring: false }).markBrokerOwned();
    assert.deepEqual(reopened.readBlob(storageKey), [other, storage]);
    assert.deepEqual(authority.cookieSettings(), { sites: ["example.org", "example.test"], scopeId: null });
    authority.clearCookies("example.test");
    assert.deepEqual(vault.readBlob(storageKey), [other]);
    authority.clearCookies(null);
    assert.equal(vault.readBlob(storageKey), undefined);
  });

  it("restores Web Storage once per approved HTTPS origin and preserves deletion across reapproval", async () => {
    const { authority, rig, vault } = makeAuthority();
    const sibling = { ...storage, origin: "https://accounts.example.test" };
    vault.writeBlob(storageKey, [storage, sibling]);
    const { scopeId } = await authority.begin({ ...begin, initialOrigin: "http://portal.example.test" });
    const restored = () => rig.guestCommands.filter(cmd => cmd.op === "restore_cookies").map(cmd => cmd.storage);
    assert.deepEqual(restored(), []);
    authority.approveOrigin({ scopeId, origin: storage.origin });
    await authority.runAgentAction({ scopeId, action: { op: "open", url: storage.origin } });
    assert.deepEqual(restored(), [[storage]]);
    assert.ok(!JSON.stringify(authority.status()).includes("synthetic-login"));
    authority.updateSavedOrigin(storage.origin, false);
    authority.updateSavedOrigin(storage.origin, true);
    assert.deepEqual(restored(), [[storage]]);
    rig.storageSnapshot = [{ origin: storage.origin, local: [], session: [] }];
    await authority.stop();
    assert.deepEqual(vault.readBlob(storageKey), [sibling]);
  });

  it("missing, damaged, oversized or revoked Web Storage cannot erase a login or resurrect one after reset", async () => {
    for (const snapshot of [[], null, [{ ...storage, session: [[1, "bad"]] }],
      [{ ...storage, session: [["key", "x".repeat(1024 * 1024)]] }], "revoke", "reset"]) {
      const { authority, rig, vault } = makeAuthority();
      vault.writeBlob(storageKey, [storage]);
      await authority.begin(begin);
      if (snapshot === "reset") vault.clearKeepKeysState();
      if (snapshot === "revoke") authority.updateSavedOrigin(storage.origin, false);
      rig.storageSnapshot = typeof snapshot === "string" ? [{ ...storage, session: [] }] : snapshot;
      await authority.stop();
      assert.deepEqual(vault.readBlob(storageKey), snapshot === "reset" ? undefined : [storage]);
    }
  });

  it("saves accepted session cookies encrypted, filters unrelated origins and survives vault reopen", async () => {
    const { authority, rig, vault, tmpDir } = makeAuthority();
    const unrelated = { ...sessionCookie, domain: "outside.example.org" };
    vault.writeBlob(cookieKey, [unrelated]);
    const { scopeId } = await authority.begin(begin);
    assert.equal(rig.guestCommands.filter(cmd => cmd.op === "restore_cookies").length, 0);
    for (const op of ["cookie_checkpoint", "restore_cookies"]) {
      await assert.rejects(() => dispatchBrowserRpc(authority, "browser.action", { scopeId, action: { op } },
        { abort: new AbortController(), emitEvent: () => assert.fail("unexpected browser event") }), /unknown browser action/i);
    }
    rig.cookieSnapshot = [
      { ...sessionCookie, url: "https://outside.example.org" },
      { ...unrelated, value: "unapproved" },
      { ...sessionCookie, name: "expired", expires: 1 },
    ];
    assert.throws(() => authority.clearCookies(null), /stop hosted browser/i);
    await authority.stop();
    assert.ok(!fs.readFileSync(path.join(tmpDir, "broker-private", "vault.enc")).includes(sessionCookie.value));
    const reopened = new EncryptedVaultStore(tmpDir, { requireOsKeyring: false }).markBrokerOwned();
    assert.deepEqual(reopened.readBlob(cookieKey), [unrelated, sessionCookie]);
    assert.deepEqual(authority.cookieSettings(), { sites: ["example.org", "example.test"], scopeId: null });
    authority.clearCookies("example.test");
    assert.deepEqual(vault.readBlob(cookieKey), [unrelated]);
    authority.clearCookies(null);
    assert.equal(vault.readBlob(cookieKey), undefined);
  });

  it("restores each matching scope once, preserving host, domain, Secure and partition boundaries", async () => {
    const { authority, rig, vault } = makeAuthority();
    const shared = { ...sessionCookie, domain: ".example.test" };
    const partitioned = { ...shared, partitionKey: "https://example.test", _crHasCrossSiteAncestor: false };
    const thirdParty = { ...partitioned, partitionKey: "https://example.org" };
    const saved = [shared, partitioned, thirdParty, sessionCookie];
    vault.writeBlob(cookieKey, [...saved, { ...sessionCookie, name: "old", expires: 1 }]);
    const { scopeId } = await authority.begin({ ...begin, initialOrigin: "http://portal.example.test" });
    const restored = () => rig.guestCommands.filter(cmd => cmd.op === "restore_cookies").map(cmd => cmd.cookies);
    assert.deepEqual(restored(), []);
    authority.approveOrigin({ scopeId, origin: "https://assets.example.test" });
    authority.approveOrigin({ scopeId, origin: begin.initialOrigin });
    authority.approveOrigin({ scopeId, origin: "https://store.example.org" });
    authority.approveOrigin({ scopeId, origin: begin.initialOrigin });
    assert.deepEqual(restored(), [[shared, partitioned], [sessionCookie], [thirdParty]]);
    assert.ok(!JSON.stringify(authority.status()).includes(sessionCookie.value));
    await authority.runAgentAction({ scopeId, action: { op: "open", url: begin.initialOrigin } });
    const rotated = { ...sessionCookie, value: "rotated" };
    rig.cookieSnapshot = [rotated];
    await authority.stop();
    assert.deepEqual(vault.readBlob(cookieKey), [rotated], "propagate rotation and removal of domain cookies");
  });

  it("keeps the last good jar on failed restore or corrupt checkpoint, and invalidates stale writers on reset", async () => {
    for (const failure of ["restore", "snapshot", "reset"]) {
      const { authority, rig, vault } = makeAuthority();
      vault.writeBlob(cookieKey, [sessionCookie]);
      if (failure === "restore") {
        rig.rejectRestore = true;
        await assert.rejects(() => authority.begin(begin), /saved cookies/);
      } else {
        await authority.begin(begin);
        if (failure === "reset") {
          vault.clearKeepKeysState();
          rig.cookieSnapshot = [sessionCookie];
        } else {
          rig.cookieSnapshot = [{ ...sessionCookie, domain: ".com" }];
        }
        await authority.stop();
      }
      assert.deepEqual(vault.readBlob(cookieKey), failure === "reset" ? undefined : [sessionCookie]);
    }
  });
});

describe("BrowserAuthority security invariants (Gate 1)", () => {
  it("preserves complete multi-cookie login headers and rejects oversized credentials", () => {
    const host = "portal.example.test";
    const request = { id: 1, scheme: "https", tunnelHost: host, tunnelPort: 443, tlsServerName: host, authorityHost: host,
      method: "GET", url: "https://" + host + "/" };
    const cookie = [0, 1, 2].map(n => "chunk" + n + "=" + "x".repeat(3000)).join("; ");
    assert.equal(validateParsedProxyRequest({ ...request, headers: { cookie } })?.headers.cookie, cookie);
    assert.equal(validateParsedProxyRequest({ ...request, headers: { cookie: cookie.repeat(2) } }), null);
  });

  it("validates strict agreement across tunnelHost, tlsServerName, authorityHost, and URL", () => {
    assert.ok(
      validateParsedProxyRequest({
        id: 1,
        scheme: "https",
        tunnelHost: "portal.example.test",
        tunnelPort: 443,
        tlsServerName: "portal.example.test",
        authorityHost: "portal.example.test",
        method: "GET",
        url: "https://portal.example.test/home",
        headers: {},
      }),
    );
    assert.equal(
      validateParsedProxyRequest({
        id: 1,
        scheme: "https",
        tunnelHost: "portal.example.test",
        tunnelPort: 443,
        tlsServerName: "evil.example.test",
        authorityHost: "portal.example.test",
        method: "GET",
        url: "https://portal.example.test/home",
        headers: {},
      }),
      null,
    );
    assert.equal(
      validateParsedProxyRequest({
        id: 1,
        scheme: "https",
        tunnelHost: "portal.example.test",
        tunnelPort: 443,
        tlsServerName: "portal.example.test",
        authorityHost: "evil.example.test",
        method: "GET",
        url: "https://portal.example.test/home",
        headers: {},
      }),
      null,
    );
  });

  it("fails closed when Chromium sandbox verification fails or version is below minimum", async () => {
    const a1 = makeAuthority({ rigOpts: { sandboxVerified: false } });
    await assert.rejects(
      () => a1.authority.begin({ chatId: "chat_1", initialOrigin: "https://portal.example.test" }),
      /sandbox verification failed/i,
    );

    const a2 = makeAuthority({ rigOpts: { chromiumMajor: 100 } });
    await assert.rejects(
      () => a2.authority.begin({ chatId: "chat_1", initialOrigin: "https://portal.example.test" }),
      /below minimum safe version/i,
    );
  });

  it("loads saved origins for fresh VMs and revokes immediately without overriding Web Policies", async () => {
    const { authority, rig } = makeAuthority({ denyOrigin: "https://blocked.example.test" });
    const saved = "https://assets.example.test";
    const other = "https://other.assets.example.test";
    const initial = await authority.begin({
      chatId: "chat_saved", initialOrigin: "https://portal.example.test", savedResources: [saved, other],
      savedOrigins: [saved, "https://blocked.example.test", "http://127.0.0.1", "not-a-site"],
    });
    assert.deepEqual(initial.approvedOrigins, ["https://portal.example.test", saved]);
    assert.deepEqual(initial.resourceOrigins, [saved], "A resource grant activates only after site access is approved.");
    assert.equal(initial.sessionActions, false);
    const request = (host: string) => rig.sendProxyRequest({
      scheme: "https", tunnelHost: host, tunnelPort: 443, tlsServerName: host, authorityHost: host,
      method: "GET", url: "https://" + host + "/assets.js", headers: {},
    });
    assert.equal((await request("assets.example.test")).status, 200);
    assert.equal((await request("other.assets.example.test")).status, 403);
    const approved = await authority.begin({ chatId: "chat_saved", initialOrigin: other });
    assert.deepEqual(approved.resourceOrigins, [saved, other]);
    assert.equal((await request("blocked.example.test")).status, 403);
    authority.updateSavedOrigin(saved, false);
    assert.equal((await request("assets.example.test")).status, 403);
    authority.updateSavedOrigin(saved, true);
    assert.equal((await request("assets.example.test")).status, 200);
    await authority.stop();
  });

  it("remembers resource consent from the opening card across fresh scopes, without granting session actions", async () => {
    const { registerBuiltInPlugins } = await import("../plugins/index.ts");
    const { browserTools } = await import("../plugins/browser/tools.ts");
    const { browserBridge } = await import("../plugins/browser/session-bridge.ts");
    const { RunSession } = await import("../server/engine/session.ts");
    const { _setBrokerClientForTest } = await import("../server/broker/client.ts");
    const { _reloadFromDiskForTest, LOCAL_USER, user } = await import("../server/store/db.ts");
    registerBuiltInPlugins();
    let { authority } = makeAuthority();
    const previous = _setBrokerClientForTest({ call: async (method: string, params: Record<string, unknown>) => {
      if (method === "disclosure.assess") return "uncertain";
      const result = await dispatchBrowserRpc(authority, method, params, { abort: new AbortController(), emitEvent: () => {} });
      if (!result.handled) throw new Error("Unexpected call: " + method);
      return result.result;
    } } as import("../server/broker/client.ts").BrokerClient);
    cleanups.push(() => { browserBridge.updateSnapshot(null); _setBrokerClientForTest(previous); });
    const origin = "https://portal.example.test";
    const start = (id: string) => {
      const state = user(LOCAL_USER);
      state.enabledExtensions.browser = true;
      const chat = { id, title: "Review browser", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false,
        memoryPaused: false, running: false, waiting: null, preview: "" };
      state.chats.push(chat);
      return new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-5", name: "GPT-5" }, browserTools());
    };
    const session = start("chat_first");
    const open = session.callTool("first", "browser_open", { url: origin });
    await new Promise(resolve => setImmediate(resolve));
    const card = session.current.parts?.find(p => p.type === "approval");
    assert.ok(card?.type === "approval" && card.browserSession?.resources);
    const choice = { partId: card.id, decision: "approve" as const, rememberBrowserResources: true as const };
    assert.equal(session.decide({ ...choice, via: "click" }), false);
    assert.equal(session.decide({ ...choice, via: "voice", browserSession: { resources: true } }), false);
    assert.ok(session.decide({ ...choice, via: "click", always: true, browserSession: { resources: true, actions: true } }));
    const first = await open;
    assert.equal(first.isError, false, first.text);
    assert.equal(authority.status().active?.sessionActions, true);
    session.stop();
    await browserBridge.stopAll();
    _reloadFromDiskForTest();
    authority = makeAuthority().authority;
    const next = start("chat_next");
    const second = next.callTool("second", "browser_open", { url: origin });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(!next.current.parts?.some(p => p.type === "approval"), "the saved site should not prompt again");
    const result = await second;
    assert.equal(result.isError, false, result.text);
    assert.deepEqual(authority.status().active?.resourceOrigins, [origin]);
    assert.equal(authority.status().active?.sessionActions, false);
    next.stop();
    await browserBridge.stopAll();
  });

  it("retries a page with saved resources without stale prompts, session conflicts or earlier page grants", async () => {
    const origin = "https://portal.example.test";
    const cdn = "assets.example.test";
    const assetUrl = "https://" + cdn + "/app.js";
    const { authority, rig } = makeAuthority();
    const { scopeId } = await authority.begin({
      chatId: "chat_saved_page", initialOrigin: origin,
      grant: { scopeId: null, origin, revision: 0, choice: { resources: true, actions: true } },
    });
    const open = () => authority.runAgentAction({ scopeId, action: { op: "open", url: origin + "/sign-in" }, sessionRevision: 2 });
    const request = () => rig.sendProxyRequest({
      scheme: "https", tunnelHost: cdn, tunnelPort: 443, tlsServerName: cdn, authorityHost: cdn,
      method: "GET", url: assetUrl, headers: { "sec-fetch-dest": "script" },
    });
    const note = () => rig.sendGuest({ op: "page_resource", parent: origin, method: "GET", url: assetUrl });
    authority.updateSavedResources(origin, true);
    await open();
    assert.equal((await request()).status, 403);
    assert.equal(authority.status().active?.blockedOrigins.length, 1);
    note();
    await open();
    assert.deepEqual(authority.status().active?.blockedOrigins, []);
    assert.equal((await request()).status, 403, "a previous document’s resource must not authorize a new request");
    await open();
    note();
    assert.equal((await request()).status, 200);
    assert.deepEqual(authority.status().active?.blockedOrigins, []);
    await authority.stop();
  });

  it("waits for a delayed frame signal without accepting a late or revoked one", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const parent = "https://portal.example.test";
    const page = { currentUrl: parent, approvedOrigins: new Set([parent]), stopped: false };
    const permissions = new BrowserPermissions([parent]);
    const req = { method: "GET", url: "https://assets.example.test/script.js", headers: { "sec-fetch-dest": "script" } };
    const pending = permissions.match(page, req);
    t.mock.timers.tick(600);
    permissions.note(page, { parent, ...req });
    const authorized = await pending;
    assert.equal(authorized?.live(), true);
    const next = permissions.match(page, req);
    t.mock.timers.tick(1_100);
    assert.equal(await next, undefined);
    permissions.update("resources", parent, false);
    assert.equal(authorized?.live(), false);
    permissions.note(page, { parent, ...req });
    assert.equal(await permissions.match(page, req), undefined);
  });

  it("allows a queued dependency once and discards completed or cancelled requests before they reach the proxy", async t => {
    const parent = "https://portal.example.test";
    const cdn = "assets.example.test";
    const url = "https://" + cdn + "/app.js";
    const { authority, rig, dispatched } = makeAuthority();
    await authority.begin({ chatId: "chat_queue", initialOrigin: parent, savedResources: [parent] });
    rig.sendGuest({ op: "state", url: parent + "/connect", docEpoch: 2 });
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const note = (requestId: number) => rig.sendGuest({ op: "page_resource", requestId, parent, method: "GET", url });
    const request = async () => {
      const reply = rig.sendProxyRequest({
        scheme: "https", tunnelHost: cdn, tunnelPort: 443, tlsServerName: cdn, authorityHost: cdn,
        method: "GET", url, headers: { "sec-fetch-dest": "script", referer: parent + "/" },
      });
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(1_000);
      return (await reply).status;
    };
    note(1);
    note(2);
    rig.sendGuest({ op: "page_resource_end", requestId: 1 });
    t.mock.timers.tick(6_000);
    assert.equal(await request(), 200, "ending a cached request leaves the other identical URL queued");
    assert.equal(await request(), 403, "a live ID cannot authorize the same request twice");
    rig.sendGuest({ op: "page_resource_end", requestId: 2 });
    note(2);
    note(3);
    rig.sendGuest({ op: "page_resource_end", requestId: 3 });
    assert.equal(await request(), 403, "ended and reused IDs cannot authorize a request");
    assert.deepEqual(dispatched, [url]);
    assert.deepEqual(authority.status().active?.approvedOrigins, [parent]);
    await authority.stop();
  });

  it("ties queued preflight and send grants to the same live request and document", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const parent = "https://portal.example.test";
    const page = { currentUrl: parent, approvedOrigins: new Set([parent]), stopped: false };
    const permissions = new BrowserPermissions([parent]);
    const url = "https://api.example.test/connect";
    const post = { method: "POST", url, headers: { origin: parent } };
    const options = { method: "OPTIONS", url, headers: { origin: parent, "access-control-request-method": "POST" } };
    const note = (requestId: number) => permissions.note(page, { parent, requestId, ...post });
    const pending = permissions.match(page, options);
    note(1);
    const cancelled = await pending;
    assert.ok(cancelled?.preflightSucceeded);
    permissions.endRequest(1);
    assert.equal(cancelled.live(), false);
    cancelled.preflightSucceeded();
    const stale = permissions.match(page, post);
    t.mock.timers.tick(1_000);
    assert.equal(await stale, undefined);
    note(2);
    t.mock.timers.tick(5_000);
    const grant = await permissions.match(page, options);
    assert.ok(grant?.preflightSucceeded);
    grant.preflightSucceeded();
    t.mock.timers.tick(5_000);
    const send = await permissions.match(page, post);
    assert.ok(send && send.live());
    permissions.endRequest(2);
    assert.equal(send.live(), false, "cancellation also revokes a matched request awaiting dispatch");
    note(3);
    permissions.beginDocument(page, parent);
    permissions.updateUrl(page, parent);
    const navigated = permissions.match(page, post);
    t.mock.timers.tick(1_000);
    assert.equal(await navigated, undefined);
    note(4);
    permissions.update("resources", parent, false);
    permissions.update("resources", parent, true);
    const revoked = permissions.match(page, post);
    t.mock.timers.tick(1_000);
    assert.equal(await revoked, undefined);
  });

  it("bounds the queued request window and evicts the oldest outstanding IDs", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const parent = "https://portal.example.test";
    const page = { currentUrl: parent, approvedOrigins: new Set([parent]), stopped: false };
    const permissions = new BrowserPermissions([parent]);
    const request = (id: number) => ({ method: "GET", url: "https://assets.example.test/" + id, headers: {} });
    const match = async (id: number) => {
      const result = permissions.match(page, request(id));
      t.mock.timers.tick(1_000);
      return result;
    };
    for (let requestId = 1; requestId <= 513; requestId++) permissions.note(page, { parent, requestId, ...request(requestId) });
    assert.equal(await match(1), undefined);
    assert.ok((await match(2))?.live());
    permissions.note(page, { parent, ...request(514) });
    t.mock.timers.tick(3_000);
    assert.equal(await match(514), undefined, "a signal without lifecycle tracking keeps its short deadline");
    t.mock.timers.tick(20_000);
    assert.equal(await match(513), undefined, "a missing end event cannot leave a queued request authorized indefinitely");
  });

  it("keeps an approved SPA's fetch through history edits and nested-frame CORS without trusting those hosts", async () => {
    const parent = "https://portal.example.test";
    const frame = "https://signin.example.test";
    const { authority, rig } = makeAuthority();
    const { scopeId } = await authority.begin({ chatId: "chat_spa", initialOrigin: parent, savedResources: [parent] });
    const url = "https://api.example.test/redeem";
    const resource = (source = parent) => rig.sendGuest({ op: "page_resource", parent, source, method: "POST", url });
    const request = (origin: string, method: "POST" | "OPTIONS", dest = "empty") => rig.sendProxyRequest({
      scheme: "https", tunnelHost: "api.example.test", tunnelPort: 443, tlsServerName: "api.example.test", authorityHost: "api.example.test",
      method, url, headers: { origin, "sec-fetch-dest": dest, ...(method === "OPTIONS" ? { "access-control-request-method": "POST" } : {}) },
    });
    rig.sendGuest({ op: "page_navigation", origin: parent });
    const early = request(parent, "OPTIONS");
    await new Promise(resolve => setImmediate(resolve));
    rig.sendGuest({ op: "state", url: parent + "/?fixture=demo#/survey", docEpoch: 2 });
    resource();
    assert.equal((await early).status, 200);
    rig.sendGuest({ op: "state", url: parent + "/welcome#/survey", docEpoch: 3 });
    assert.equal((await request(parent, "POST")).status, 200);
    resource(frame);
    assert.equal((await request(frame, "OPTIONS")).status, 200);
    // A snapshot also reports the page's latest URL, independent of state events.
    await authority.runAgentAction({ scopeId, action: { op: "snapshot" } });
    assert.equal((await request(frame, "POST")).status, 200);
    assert.deepEqual(authority.status().active?.approvedOrigins, [parent]);
    assert.deepEqual(authority.status().active?.blockedOrigins, []);
    resource(frame);
    assert.equal((await request(frame, "POST", "document")).status, 403);
    const stale = request(parent, "POST");
    await new Promise(resolve => setImmediate(resolve));
    rig.sendGuest({ op: "page_navigation", origin: parent });
    rig.sendGuest({ op: "state", url: parent + "/new", docEpoch: 4 });
    assert.equal((await stale).status, 403);
    assert.deepEqual(authority.status().active?.blockedOrigins, [], "a stale dependency cannot prompt on the next document");
    resource(frame);
    const controller = { scopeId, controllerSessionId: "sess_spa" };
    await authority.setMode({ ...controller, mode: "paused" });
    resource(frame);
    await authority.setMode({ ...controller, mode: "agent" });
    assert.equal((await request(frame, "POST")).status, 403, "resuming needs fresh frame attribution");
    await authority.stop();
  });

  it("waits up to the frame signal lifetime only for a CORS preflight", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const parent = "https://portal.example.test";
    const page = { currentUrl: parent + "/return", approvedOrigins: new Set([parent]), stopped: false };
    const url = "https://auth.example.org/data";
    const preflight = { method: "OPTIONS", url, headers: { "access-control-request-method": "POST", origin: parent } };
    const frame = { parent, source: parent, method: "POST", url };
    const permissions = new BrowserPermissions([parent]);
    const pending = permissions.match(page, preflight);
    t.mock.timers.tick(2_499);
    permissions.updateUrl(page, parent + "/return#/survey");
    permissions.note(page, frame);
    const grant = await pending;
    assert.ok(grant?.live() && grant.preflightSucceeded);

    const plain = permissions.match(page, { method: "OPTIONS", url, headers: { origin: parent } });
    t.mock.timers.tick(1_000);
    permissions.note(page, { ...frame, method: "OPTIONS" });
    assert.equal(await plain, undefined);

    const expired = permissions.match(page, preflight);
    // A busy event loop can process the frame before its overdue timer callback.
    t.mock.timers.setTime(Date.now() + 2_500);
    permissions.note(page, frame);
    t.mock.timers.tick(1);
    assert.equal(await expired, undefined);
  });

  it("starts the follow-up window after successful OPTIONS and discards stale signals on document changes", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const parent = "https://portal.example.test";
    const source = "https://embed.example.test";
    const page = { currentUrl: parent, approvedOrigins: new Set([parent]), stopped: false };
    const permissions = new BrowserPermissions([parent]);
    const url = "https://api.example.test/submit";
    const preflight = { method: "OPTIONS", url, headers: { "access-control-request-method": "POST", origin: source } };
    const post = { method: "POST", url, headers: { origin: source } };
    const note = () => permissions.note(page, { parent, source, ...post });
    const forged = permissions.match(page, { ...preflight, headers: { ...preflight.headers, origin: parent } });
    t.mock.timers.tick(1_100);
    note();
    t.mock.timers.tick(1_400);
    assert.equal(await forged, undefined, "even the top-level origin cannot use a different frame's preflight");
    const options = await permissions.match(page, preflight);
    assert.ok(options?.preflightSucceeded);
    permissions.updateUrl(page, parent + "/next?tab=fixture#results");
    t.mock.timers.tick(7_500);
    assert.ok(options.live());
    options.preflightSucceeded();
    const grant = await permissions.match(page, post);
    assert.ok(grant && grant.live());
    const replay = permissions.match(page, post);
    t.mock.timers.tick(1_100);
    assert.equal(await replay, undefined);
    note();
    const failed = await permissions.match(page, preflight);
    assert.ok(failed?.live());
    const afterFailure = permissions.match(page, post);
    t.mock.timers.tick(1_100);
    assert.equal(await afterFailure, undefined, "failed OPTIONS cannot prime a POST");
    permissions.beginDocument(page, parent);
    permissions.updateUrl(page, parent + "/next");
    assert.equal(grant.live(), false, "a fresh same-site document revokes old grants");
    note();
    const onSite = await permissions.match(page, post);
    assert.ok(onSite && onSite.live());
    permissions.updateUrl(page, "https://other.example.test/");
    permissions.updateUrl(page, parent);
    assert.equal(onSite.live(), false, "returning to the parent does not revive an old grant");
  });

  it("limits automatic resources to live, frame-owned requests under an approved parent", async () => {
    const origin = "https://portal.example.test";
    const { authority, rig } = makeAuthority({ denyOrigin: "https://blocked.example.test" });
    const { scopeId } = await authority.begin({ chatId: "chat_resources", initialOrigin: origin, controllerSessionId: "sess_owner" });
    const change = { scopeId, controllerSessionId: "sess_owner", kind: "resources" as const, origin, enabled: true, revision: 0 };
    const cdn = "assets.example.test";
    const note = (host = cdn, parent = origin) => rig.sendGuest({ op: "page_resource", parent, method: "GET", url: "https://" + host + "/app.js" });
    const get = (host = cdn, dest = "script") => rig.sendProxyRequest({
      scheme: "https", tunnelHost: host, tunnelPort: 443, tlsServerName: host, authorityHost: host,
      method: "GET", url: "https://" + host + "/app.js", headers: { "sec-fetch-dest": dest, referer: origin + "/" },
    });
    rig.sendGuest({ op: "state", url: origin + "/sign-in", docEpoch: 2 });
    await new Promise(resolve => setImmediate(resolve));
    assert.throws(() => authority.setSessionPermission({ ...change, controllerSessionId: "sess_other" }), /Another paired/);
    assert.throws(() => authority.setSessionPermission({ ...change, origin: "https://other.example.test" }), /page changed/);
    note();
    assert.equal((await get()).status, 403);
    assert.equal((await get("api.example.test", "empty")).status, 403);
    assert.equal((await get("different.example.test", "document")).status, 403);
    assert.equal((await get("blocked.example.test")).status, 403);
    const enabled = authority.setSessionPermission(change);
    assert.deepEqual(enabled.resourceOrigins, [origin]);
    assert.deepEqual(enabled.blockedOrigins.map(row => row.origin), ["https://different.example.test", "https://blocked.example.test"]);
    assert.deepEqual(enabled.approvedOrigins, [origin], "retiring old notices never grants site access");
    assert.equal((await get("background.example.test", "empty")).status, 403);
    assert.deepEqual(authority.status().active?.blockedOrigins, enabled.blockedOrigins,
      "browser background traffic cannot create per-host approval prompts");
    assert.equal((await get("background.example.test", "document")).status, 403);
    assert.equal(authority.status().active?.blockedOrigins.at(-1)?.origin, "https://background.example.test");
    assert.throws(() => authority.setSessionPermission(change), /permissions changed/);
    note(cdn, "https://other.example.test");
    assert.equal((await get()).status, 403);
    note();
    assert.equal((await get(cdn, "document")).status, 403);
    assert.equal((await get()).status, 200);
    assert.equal((await get()).status, 403, "each request needs fresh attribution");
    const pending = get();
    await new Promise(resolve => setTimeout(resolve, 15));
    note();
    assert.equal((await pending).status, 200);
    for (const host of ["blocked.example.test", "mail.google.com", "127.0.0.1"]) {
      note(host);
      assert.equal((await get(host)).status, 403);
    }
    note();
    const revoked = authority.setSessionPermission({ ...change, enabled: false, revision: 1 });
    assert.deepEqual(revoked.approvedOrigins, [origin]);
    const actions = { ...change, kind: "actions" as const, revision: 2 };
    assert.equal(authority.setSessionPermission(actions).sessionActions, true);
    assert.equal(authority.setSessionPermission({ ...actions, revision: 3, enabled: false }).sessionActions, false);
    await assert.rejects(authority.runAgentAction({ scopeId, action: { op: "press", key: "Enter" }, sessionRevision: 3 }),
      /Session permission changed/);
    await assert.rejects(authority.begin({ chatId: "chat_resources", initialOrigin: origin, expectedScope: scopeId, expectedRevision: 3 }),
      /Permissions changed/);
    assert.equal((await get()).status, 403);
    await authority.stop();
  });

  it("enforces max 1 browser VM globally, connector hard denies, exact approved origins, and redirect blocking", async () => {
    const { authority, rig, dispatched } = makeAuthority({
      denyOrigin: "https://blocked.example.test",
      dispatch: async (url) => {
        if (url.endsWith("/redir-evil")) {
          return { status: 302, headers: ["location", "https://unapproved.example.test/landing",
            "Set-Cookie", "fixture=one; Secure; HttpOnly", "set-cookie", "fixture2=two; Secure",
            "refresh", "0;url=https://unapproved.example.test/landing"], bodyBase64: "" };
        }
        if (url.endsWith("/redir-connector")) {
          return { status: 302, headers: ["location", "https://mail.google.com/mail/u/0/"], bodyBase64: "" };
        }
        return { status: 200, headers: ["content-type", "text/html"], bodyBase64: Buffer.from("ok").toString("base64") };
      },
    });

    // Connector web target refused before booting VM.
    await assert.rejects(
      () => authority.begin({ chatId: "chat_1", initialOrigin: "https://mail.google.com" }),
      /connector/i,
    );

    const snap = await authority.begin({
      chatId: "chat_1",
      initialOrigin: "https://portal.example.test",
      controllerSessionId: "sess_1",
    });
    assert.equal(snap.metrics.sandboxVerified, true);

    // Second chat cannot start a second concurrent VM (max 1 globally).
    await assert.rejects(
      () => authority.begin({ chatId: "chat_2", initialOrigin: "https://other.example.test" }),
      /already active/i,
    );

    // Approved origin request succeeds.
    const okRes = await rig.sendProxyRequest({
      scheme: "https",
      tunnelHost: "portal.example.test",
      tunnelPort: 443,
      tlsServerName: "portal.example.test",
      authorityHost: "portal.example.test",
      method: "GET",
      url: "https://portal.example.test/app",
      headers: {},
    });
    assert.equal(okRes.status, 200);
    assert.equal(dispatched.length, 1);

    // Unapproved third-party subresource is blocked (no implicit grants) and recorded in blockedOrigins.
    const thirdParty = await rig.sendProxyRequest({
      scheme: "https",
      tunnelHost: "cdn.example.test",
      tunnelPort: 443,
      tlsServerName: "cdn.example.test",
      authorityHost: "cdn.example.test",
      method: "GET",
      url: "https://cdn.example.test/script.js",
      headers: {},
    });
    assert.equal(thirdParty.status, 403);
    assert.equal(dispatched.length, 1);

    // Explicit approval allows that exact origin.
    authority.approveOrigin({ scopeId: snap.scopeId, origin: "https://cdn.example.test", controllerSessionId: "sess_1" });
    const cdnOk = await rig.sendProxyRequest({
      scheme: "https",
      tunnelHost: "cdn.example.test",
      tunnelPort: 443,
      tlsServerName: "cdn.example.test",
      authorityHost: "cdn.example.test",
      method: "GET",
      url: "https://cdn.example.test/script.js",
      headers: {},
    });
    assert.equal(cdnOk.status, 200);

    // User Web Policy deny rule cannot be approved.
    assert.throws(
      () => authority.approveOrigin({ scopeId: snap.scopeId, origin: "https://blocked.example.test", controllerSessionId: "sess_1" }),
      /Web Policies blocks/i,
    );

    // Unapproved cross-origin redirect and connector redirect are intercepted and replaced with 403.
    const redirEvil = await rig.sendProxyRequest({
      scheme: "https",
      tunnelHost: "portal.example.test",
      tunnelPort: 443,
      tlsServerName: "portal.example.test",
      authorityHost: "portal.example.test",
      method: "GET",
      url: "https://portal.example.test/redir-evil",
      headers: {},
    });
    assert.equal(redirEvil.status, 403);
    assert.deepEqual((redirEvil.headers as string[]).slice(-4),
      ["set-cookie", "fixture=one; Secure; HttpOnly", "set-cookie", "fixture2=two; Secure"]);
    assert.doesNotMatch(JSON.stringify(redirEvil.headers), /unapproved\.example|refresh|location/i);

    const redirConn = await rig.sendProxyRequest({
      scheme: "https",
      tunnelHost: "portal.example.test",
      tunnelPort: 443,
      tlsServerName: "portal.example.test",
      authorityHost: "portal.example.test",
      method: "GET",
      url: "https://portal.example.test/redir-connector",
      headers: {},
    });
    assert.equal(redirConn.status, 403);

    // Background egress after turn ends (outside takeover) is denied.
    authority.setTurnActive("chat_1", false);
    const afterTurn = await rig.sendProxyRequest({
      scheme: "https",
      tunnelHost: "portal.example.test",
      tunnelPort: 443,
      tlsServerName: "portal.example.test",
      authorityHost: "portal.example.test",
      method: "GET",
      url: "https://portal.example.test/bg-poll",
      headers: {},
    });
    assert.equal(afterTurn.status, 403);
  });

  it("treats blocked resource hints as display-only and binds reload and text to the controlling page", async () => {
    const { authority, rig, dispatched } = makeAuthority();
    const session = await authority.begin({
      chatId: "chat_login", initialOrigin: "https://portal.example.test", controllerSessionId: "sess_owner",
    });
    const owner = { scopeId: session.scopeId, controllerSessionId: "sess_owner" };
    const url = "https://portal.example.test/sign-in";
    rig.sendGuest({ op: "state", url, docEpoch: 3 });
    for (const dest of ["style", "style", "script", "empty"]) {
      const blocked = await rig.sendProxyRequest({
        scheme: "https", tunnelHost: "assets.example.test", tunnelPort: 443, tlsServerName: "assets.example.test",
        authorityHost: "assets.example.test", method: "GET", url: "https://assets.example.test/file",
        headers: { "sec-fetch-dest": dest },
      });
      assert.equal(blocked.status, 403);
      assert.ok((blocked.headers as string[]).includes("no-store"));
    }
    assert.deepEqual(dispatched, []);
    assert.deepEqual(authority.status().active?.blockedOrigins[0]?.resources, ["style", "script"]);
    await assert.rejects(authority.navigatePage({ ...owner, modeEpoch: session.modeEpoch, docEpoch: 3, navigation: { direction: "reload" } }), /Take control/);
    authority.setTurnActive("chat_login", false);
    const takeover = await authority.setMode({ ...owner, mode: "takeover" });
    const current = { ...owner, modeEpoch: takeover.modeEpoch, docEpoch: takeover.docEpoch, navigation: { direction: "reload" } } as const;
    await assert.rejects(authority.navigatePage({ ...current, controllerSessionId: "sess_other" }), /Another paired/);
    await assert.rejects(authority.navigatePage({ ...current, modeEpoch: session.modeEpoch }), /Take control/);
    await assert.rejects(authority.navigatePage({ ...current, docEpoch: 1 }), /Take control/);
    const stale = await authority.sendTakeoverInput({
      ...current, docEpoch: 1, seq: 1, events: [{ kind: "text", text: "stale" }],
    });
    assert.equal(stale.droppedReason, "page-changed");
    assert.ok(!rig.guestCommands.some(cmd => cmd.op === "takeover_input" || cmd.op === "open"));
    assert.ok(rig.guestCommands.some(cmd => cmd.op === "capture_frame"));
    const open = (url: string, approvedOrigin?: string) => authority.navigatePage({
      ...current, navigation: { direction: "open", url, approvedOrigin },
    });
    await assert.rejects(open("https://other.example.test/", "https://wrong.example.test"), /approval/);
    await assert.rejects(open("https://mail.google.com/mail/", "https://mail.google.com"), /connector/i);
    await assert.rejects(open("http://127.0.0.1/", "http://127.0.0.1"), /private/i);
    await assert.rejects(open("file:///tmp/hello"), /invalid/i);
    await assert.rejects(open("https://user:pass@other.example.test/"), /invalid/i);
    await assert.rejects(open("https://other.example.test:81/"), /invalid/i);
    assert.deepEqual(authority.getActiveForChat("chat_login")?.approvedOrigins, ["https://portal.example.test"]);
    const reloaded = await authority.navigatePage(current);
    assert.equal(reloaded.mode, "takeover");
    assert.equal(rig.guestCommands.at(-1)?.op, "open");
    assert.equal(rig.guestCommands.at(-1)?.url, url);
    rig.sendGuest({ op: "state", url: "https://mail.google.com/mail/", docEpoch: 4 });
    await assert.rejects(authority.navigatePage({ ...current, docEpoch: 4 }), /connector/i);
    assert.equal(rig.guestCommands.filter(cmd => cmd.op === "open").length, 1);
    const next = await authority.navigatePage({
      ...current, docEpoch: 4,
      navigation: { direction: "open", url: "other.example.test/path#next", approvedOrigin: "https://other.example.test" },
    });
    assert.equal(next.currentUrl, "https://other.example.test/path#next");
    assert.deepEqual(next.approvedOrigins, ["https://portal.example.test", "https://other.example.test"]);
    const paused = authority.heartbeat({ ...owner, visible: false });
    assert.equal(paused.resumeTakeover, true, "Switching to a password manager should preserve manual control on resume");
    await assert.rejects(authority.navigatePage({ ...current, docEpoch: 4 }), /Take control/);
  });

  it("enforces single controlling session, modeEpoch fencing, ref invalidation, password refusal, and presence expiry", async () => {
    const { authority, rig } = makeAuthority({ presenceTtlMs: 80 });
    const snap = await authority.begin({
      chatId: "chat_1",
      initialOrigin: "https://portal.example.test",
      controllerSessionId: "sess_owner",
    });

    // Another paired session cannot hijack heartbeat or takeover.
    assert.throws(
      () => authority.heartbeat({ scopeId: snap.scopeId, controllerSessionId: "sess_other", visible: true }),
      /Another paired browser session/i,
    );
    await assert.rejects(
      () => authority.setMode({ scopeId: snap.scopeId, controllerSessionId: "sess_other", mode: "takeover" }),
      /Another paired browser session/i,
    );

    // Take snapshot -> verifies scrubbing and populates refs.
    const snapshot = await authority.runAgentAction({
      scopeId: snap.scopeId,
      action: { op: "snapshot" },
    });
    assert.ok(!String(snapshot.text).includes("4111-1111-1111-1111"));
    assert.ok(!String(snapshot.text).includes("synthetic-browser-credential-example"));

    // Password ref hard-refused for agent typing.
    await assert.rejects(
      () => authority.runAgentAction({ scopeId: snap.scopeId, action: { op: "type", ref: "@e2", text: "secret" } }),
      /password fields is disabled/i,
    );

    // Document change invalidates refs immediately.
    rig.sendGuest({ op: "state", reason: "framenavigated", url: "https://portal.example.test/next", docEpoch: 9 });
    await new Promise((r) => setTimeout(r, 15));
    await assert.rejects(
      () => authority.runAgentAction({ scopeId: snap.scopeId, action: { op: "click", ref: "@e1" } }),
      /invalidated|missing/i,
    );

    // Mode transition to takeover increments modeEpoch and accepts sequenced input only for current epoch.
    const inTakeover = await authority.setMode({
      scopeId: snap.scopeId,
      controllerSessionId: "sess_owner",
      mode: "takeover",
    });
    assert.equal(inTakeover.mode, "takeover");
    const staleEpochRes = await authority.sendTakeoverInput({
      scopeId: snap.scopeId,
      controllerSessionId: "sess_owner",
      modeEpoch: inTakeover.modeEpoch - 1,
      seq: 1,
      events: [{ kind: "mouse", action: "down", nx: 0.5, ny: 0.5 }],
    });
    assert.equal(staleEpochRes.accepted, false);
    assert.equal(staleEpochRes.droppedReason, "stale-mode-epoch");

    const okInput = await authority.sendTakeoverInput({
      scopeId: snap.scopeId,
      controllerSessionId: "sess_owner",
      modeEpoch: inTakeover.modeEpoch,
      seq: 1,
      events: [{ kind: "mouse", action: "down", nx: 0.5, ny: 0.5 }],
    });
    assert.equal(okInput.accepted, true);

    // Returning to agent mode rejects delayed human input cleanly.
    const backAgent = await authority.setMode({
      scopeId: snap.scopeId,
      controllerSessionId: "sess_owner",
      mode: "agent",
    });
    const lateInput = await authority.sendTakeoverInput({
      scopeId: snap.scopeId,
      controllerSessionId: "sess_owner",
      modeEpoch: inTakeover.modeEpoch,
      seq: 2,
      events: [{ kind: "text", text: "late" }],
    });
    assert.equal(lateInput.accepted, false);
    assert.equal(lateInput.modeEpoch, backAgent.modeEpoch);

    // Agent mode stays live across presence TTL during an active turn, while ending the turn blocks egress.
    await new Promise((r) => setTimeout(r, 110));
    const duringActiveTurn = await rig.sendProxyRequest({
      scheme: "https",
      tunnelHost: "portal.example.test",
      tunnelPort: 443,
      tlsServerName: "portal.example.test",
      authorityHost: "portal.example.test",
      method: "GET",
      url: "https://portal.example.test/active-turn",
      headers: {},
    });
    assert.equal(duringActiveTurn.status, 200);
    assert.equal(authority.getActiveForChat("chat_1")?.mode, "agent");

    authority.setTurnActive("chat_1", false);
    const afterTurnEnd = await rig.sendProxyRequest({
      scheme: "https",
      tunnelHost: "portal.example.test",
      tunnelPort: 443,
      tlsServerName: "portal.example.test",
      authorityHost: "portal.example.test",
      method: "GET",
      url: "https://portal.example.test/idle",
      headers: {},
    });
    assert.equal(afterTurnEnd.status, 403);
    assert.equal(authority.getActiveForChat("chat_1")?.mode, "agent");

    // Takeover presence expiry pauses browser, preserves resumeTakeover, and blocks egress.
    await authority.setMode({
      scopeId: snap.scopeId,
      controllerSessionId: "sess_owner",
      mode: "takeover",
    });
    await new Promise((r) => setTimeout(r, 110));
    const afterExpiry = await rig.sendProxyRequest({
      scheme: "https",
      tunnelHost: "portal.example.test",
      tunnelPort: 443,
      tlsServerName: "portal.example.test",
      authorityHost: "portal.example.test",
      method: "GET",
      url: "https://portal.example.test/expired",
      headers: {},
    });
    assert.equal(afterExpiry.status, 403);
    assert.equal(authority.getActiveForChat("chat_1")?.mode, "paused");
    assert.equal(authority.getActiveForChat("chat_1")?.pauseReason, "presence-expired");
    assert.equal(authority.getActiveForChat("chat_1")?.resumeTakeover, true);
  });

  it("repaints a static page after switching away without resuming control, network access or navigation", async t => {
    const { authority, rig, dispatched } = makeAuthority({ maxBandwidthBps: 500 });
    const { scopeId } = await authority.begin({ chatId: "chat_switch", initialOrigin: "https://portal.example.test" });
    const owner = { scopeId, controllerSessionId: "sess_owner" };
    const url = "https://portal.example.test/form";
    rig.sendGuest({ op: "state", url, docEpoch: 3 });
    const manual = await authority.setMode({ ...owner, mode: "takeover" });
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const frame = { op: "frame", docEpoch: 3, jpegBase64: "A".repeat(300) };
    rig.sendGuest(frame);
    const paused = authority.heartbeat({ ...owner, visible: false });
    assert.equal(paused.resumeTakeover, true);
    const controller = new AbortController();
    const events: Record<string, unknown>[] = [];
    const before = rig.guestCommands.length;
    const subscription = authority.subscribe({ ...owner, signal: controller.signal, send: event => events.push(event) });
    assert.deepEqual(events.map(e => e.type), ["state"]);
    assert.deepEqual(rig.guestCommands.slice(before).map(c => c.op), ["capture_frame"]);
    // The first capture can still be over budget after a quick switch.
    rig.sendGuest(frame);
    assert.equal(authority.status().active?.metrics.framesDropped, 1);
    t.mock.timers.tick(1_100);
    assert.equal(rig.guestCommands.at(-1)?.op, "capture_frame");
    assert.equal(rig.guestCommands.slice(before).filter(c => c.op === "capture_frame").length, 2);
    rig.sendGuest({ ...frame, jpegBase64: "BBBB" });
    assert.deepEqual(events.map(e => e.type), ["state", "frame"]);
    assert.partialDeepStrictEqual(events.at(-1), {
      type: "frame", frame: { docEpoch: 3, modeEpoch: paused.modeEpoch, jpegBase64: "BBBB" },
    });
    const restored = authority.heartbeat({ ...owner, visible: true });
    assert.equal(restored.currentUrl, url);
    assert.equal(restored.mode, "paused");
    assert.equal(restored.modeEpoch, paused.modeEpoch);
    assert.equal(restored.resumeTakeover, true);
    const result = await authority.sendTakeoverInput({
      ...owner, modeEpoch: manual.modeEpoch, docEpoch: manual.docEpoch, seq: 1, events: [{ kind: "text", text: "late" }],
    });
    assert.equal(result.accepted, false);
    await assert.rejects(authority.runAgentAction({ scopeId, action: { op: "snapshot" } }), /paused/i);
    const request = await rig.sendProxyRequest({
      scheme: "https", tunnelHost: "portal.example.test", tunnelPort: 443, tlsServerName: "portal.example.test",
      authorityHost: "portal.example.test", method: "GET", url, headers: {},
    });
    assert.equal(request.status, 403);
    assert.deepEqual(dispatched, []);
    assert.ok(rig.guestCommands.slice(before).every(c => c.op === "capture_frame" || c.op === "set_quality"));
    controller.abort();
    await subscription;
    t.mock.timers.reset();
  });

  it("retries a missing screenshot only for a visible, paired subscriber and coalesces repeated requests", async () => {
    const { authority, rig } = makeAuthority();
    const { scopeId } = await authority.begin({ chatId: "chat_recover", initialOrigin: "https://portal.example.test" });
    const owner = { scopeId, controllerSessionId: "sess_owner" };
    const recover = { ...owner, visible: true, requestFrame: true };
    const captures = () => rig.guestCommands.filter(cmd => cmd.op === "capture_frame").length;
    authority.heartbeat(recover);
    assert.equal(captures(), 0);
    const controller = new AbortController();
    const subscription = authority.subscribe({ ...owner, signal: controller.signal, send: () => {} });
    assert.equal(captures(), 1);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.throws(() => authority.heartbeat({ ...recover, controllerSessionId: "sess_other" }), /Another paired/);
    authority.heartbeat({ ...recover, visible: false });
    assert.equal(captures(), 1);
    assert.equal(authority.heartbeat(recover).mode, "agent");
    authority.heartbeat(recover);
    assert.equal(captures(), 2);
    await new Promise<void>(resolve => setImmediate(resolve));
    await authority.setMode({ ...owner, mode: "paused" });
    assert.equal(authority.heartbeat(recover).mode, "paused");
    assert.equal(captures(), 3);
    controller.abort();
    await subscription;
  });

  it("enforces JPEG bandwidth budget and priority Stop under load", async () => {
    const { authority, rig } = makeAuthority({ maxBandwidthBps: 500, rigOpts: { delayCommandsMs: 5_000 } });
    const snap = await authority.begin({
      chatId: "chat_1",
      initialOrigin: "https://portal.example.test",
      controllerSessionId: "sess_1",
    });

    // Send three 300-byte frames in 1s -> exceeds 500 B/s ceiling, triggers drop and quality step-down.
    const payload = "A".repeat(300);
    rig.sendGuest({ op: "frame", docEpoch: 1, capturedAt: Date.now(), width: 1280, height: 800, quality: 60, jpegBase64: payload });
    rig.sendGuest({ op: "frame", docEpoch: 1, capturedAt: Date.now(), width: 1280, height: 800, quality: 60, jpegBase64: payload });
    rig.sendGuest({ op: "frame", docEpoch: 1, capturedAt: Date.now(), width: 1280, height: 800, quality: 60, jpegBase64: payload });
    await new Promise((r) => setTimeout(r, 20));
    const status = authority.status();
    assert.ok(status.active && status.active.metrics.framesDropped >= 1);
    assert.ok(rig.guestCommands.some((c) => c.op === "set_quality" && c.quality === 35));

    // Kick off a slow 5s agent action and verify priority Stop aborts immediately.
    const slowAction = authority.runAgentAction({ scopeId: snap.scopeId, action: { op: "scroll", dx: 0, dy: 200 } });
    const cancelled = assert.rejects(() => slowAction, /stopped|cancelled/i);
    const t0 = Date.now();
    const stopped = await authority.stop(snap.scopeId);
    const elapsed = Date.now() - t0;
    assert.equal(stopped.stopped, true);
    assert.ok(elapsed < 1_000, `Priority stop took ${elapsed}ms`);
    await cancelled;
    assert.equal(rig.killed, true);
    assert.equal(authority.status().active, null);
  });

  it("recognizes plain HTTP navigation hints on blocked requests and redirects without granting access", async () => {
    const host = "links.example.test";
    const origin = "http://" + host;
    const denied = "https://denied.example.test";
    const { authority, rig, dispatched } = makeAuthority({
      denyOrigin: denied,
      dispatch: async url => ({
        status: 302, headers: ["location", (url.endsWith("/denied") ? denied : "https://next.example.test") + "/form"], bodyBase64: "",
      }),
    });
    const { scopeId } = await authority.begin({ chatId: "chat_http", initialOrigin: origin, controllerSessionId: "sess_http" });
    rig.sendGuest({ op: "state", url: origin + "/", docEpoch: 2 });
    const html = { accept: "text/html,application/xhtml+xml" };
    const request = async (target: string, headers: Record<string, string>, path = "/") => {
      const result = await rig.sendProxyRequest({
        scheme: "http", tunnelHost: target, tunnelPort: 80, tlsServerName: null, authorityHost: target,
        method: "GET", url: "http://" + target + path, headers,
      });
      assert.equal(result.status, 403);
    };
    await request("direct.example.test", html);
    await request("mode.example.test", { "sec-fetch-mode": "navigate" });
    await request(host, html, "/redirect");
    await request(host, html, "/denied");
    await request("frame.example.test", { ...html, "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" });
    await request("fetch.example.test", { ...html, "sec-fetch-mode": "cors" });
    await request("script.example.test", { ...html, "sec-fetch-dest": "script" });
    await request("api.example.test", { accept: "application/json" });
    const notices = authority.status().active!.blockedOrigins;
    assert.equal(notices.length, 8);
    assert.deepEqual(notices.filter(row => row.navigation).map(row => row.origin), [
      "http://direct.example.test", "http://mode.example.test", "https://next.example.test", denied,
    ]);
    assert.equal(notices.find(row => row.origin === denied)?.hardDenied, true);
    const enabled = authority.setSessionPermission({
      scopeId, controllerSessionId: "sess_http", kind: "resources", origin, enabled: true, revision: 0,
    });
    assert.equal(enabled.blockedOrigins.filter(row => row.navigation).length, 4);
    assert.deepEqual(enabled.approvedOrigins, [origin]);
    assert.deepEqual(dispatched, [origin + "/redirect", origin + "/denied"]);
  });

  it("keeps a failed HTTP invitation private on the 502 page and retries only from the toolbar with its fragment intact", async () => {
    const { authority, rig, dispatched } = makeAuthority({
      dispatch: async () => { throw new Error("The upstream server closed the connection before sending headers (34)."); },
    });
    const host = "links.example.test";
    const origin = "http://" + host;
    const url = origin + "/invite?token=fixture_secret";
    const fullUrl = url + "#/form?project=fixture";
    const snap = await authority.begin({ chatId: "chat_err", initialOrigin: origin, controllerSessionId: "sess_err" });
    const owner = { scopeId: snap.scopeId, controllerSessionId: "sess_err" };
    // Plain HTTP may omit Sec-Fetch headers. The proxy never receives the fragment.
    const request = { scheme: "http", tunnelHost: host, tunnelPort: 80, tlsServerName: null, authorityHost: host,
      method: "GET", url, headers: { accept: "text/html,application/xhtml+xml" } };
    const navReply = await rig.sendProxyRequest(request);
    assert.equal(navReply.status, 502);
    const navHeaders = navReply.headers as string[];
    assert.equal(navHeaders[1], "text/html; charset=utf-8");
    assert.ok(navHeaders.includes("no-store") && navHeaders.includes("no-referrer"));
    assert.ok(navHeaders.includes("nosniff") && navHeaders.some(value => value.includes("default-src 'none'")));
    assert.doesNotMatch(JSON.stringify(navHeaders), /location|refresh|fixture_secret/i);
    const navHtml = Buffer.from(String(navReply.bodyBase64 ?? ""), "base64").toString("utf8");
    assert.ok(navHtml.includes(origin));
    assert.match(navHtml, /Take control.*Reload page.*one-time link/);
    assert.match(navHtml, /width=device-width/);
    assert.doesNotMatch(navHtml, /invite|token|fixture_secret|https:|upstream|\(34\)|approv|<script|href=|refresh/i);
    assert.deepEqual(authority.status().active?.blockedOrigins, []);
    const denied = await rig.sendProxyRequest({ ...request, scheme: "https", tunnelPort: 443, tlsServerName: host,
      url: url.replace("http:", "https:") });
    assert.equal(denied.status, 403);
    assert.ok((denied.headers as string[]).includes("x-unswitch-blocked"));
    assert.deepEqual(dispatched, [url]);
    assert.ok(!rig.guestCommands.some(cmd => cmd.op === "open"));
    rig.sendGuest({ op: "state", url: fullUrl, docEpoch: 3 });
    const takeover = await authority.setMode({ ...owner, mode: "takeover" });
    await authority.navigatePage({ ...owner, modeEpoch: takeover.modeEpoch, docEpoch: takeover.docEpoch, navigation: { direction: "reload" } });
    assert.equal(rig.guestCommands.at(-1)?.op, "open");
    assert.equal(rig.guestCommands.at(-1)?.url, fullUrl);
  });

  it("keeps 502 details out of HTTPS documents and subresources, with no retry prompt after a submission", async () => {
    const { authority, rig, dispatched } = makeAuthority({
      dispatch: async () => { throw new Error('Upstream <script>alert("x")</script> Bearer fixture_private'); },
    });
    const host = "portal.example.test";
    const origin = "https://" + host;
    await authority.begin({ chatId: "chat_err", initialOrigin: origin, controllerSessionId: "sess_err" });
    const request = { scheme: "https", tunnelHost: host, tunnelPort: 443, tlsServerName: host, authorityHost: host,
      method: "GET", url: origin + "/private?token=fixture_secret", headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } };
    const page = await rig.sendProxyRequest(request);
    assert.equal(page.status, 502);
    assert.ok(Buffer.from(String(page.bodyBase64), "base64").toString().includes(origin));
    const posted = await rig.sendProxyRequest({ ...request, method: "POST", bodyBase64: Buffer.from("fixture_form").toString("base64") });
    assert.equal(posted.status, 502);
    const html = Buffer.from(String(posted.bodyBase64), "base64").toString();
    assert.match(html, /may have received your request/);
    assert.doesNotMatch(html, /script|fixture|private|token|Bearer|upstream|reload|retry|refresh|href=/i);
    assert.deepEqual(dispatched, [request.url, request.url]);
    assert.ok(!rig.guestCommands.some(cmd => cmd.op === "open"));
    for (const headers of [
      { "sec-fetch-mode": "cors", accept: "application/json" },
      { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", accept: "text/html" },
      { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe", accept: "text/html" },
    ]) {
      const sub = await rig.sendProxyRequest({ ...request, headers });
      assert.equal(sub.status, 502);
      assert.equal((sub.headers as string[])[1], "text/plain; charset=utf-8");
      assert.ok((sub.headers as string[]).includes("no-store"));
      assert.doesNotMatch(Buffer.from(String(sub.bodyBase64), "base64").toString(), /script|fixture|private|token|Bearer|upstream|reload|</i);
    }
  });

  it("passes through a site's own 502 and reports a lost grant during dispatch as a policy denial", async () => {
    const upstream = { status: 502, headers: ["content-type", "text/plain"], bodyBase64: Buffer.from("Site maintenance").toString("base64") };
    const { authority, rig } = makeAuthority({
      dispatch: async url => {
        if (url.endsWith("/gateway")) return upstream;
        authority.setTurnActive("chat_err", false);
        return { status: 302, headers: ["location", "https://other.example.test/", "set-cookie", "fixture=yes"], bodyBase64: "" };
      },
    });
    const host = "portal.example.test";
    const origin = "https://" + host;
    await authority.begin({ chatId: "chat_err", initialOrigin: origin, controllerSessionId: "sess_err" });
    const request = { scheme: "https", tunnelHost: host, tunnelPort: 443, tlsServerName: host, authorityHost: host,
      method: "GET", headers: { "sec-fetch-dest": "document" } };
    const page = await rig.sendProxyRequest({ ...request, url: origin + "/gateway" });
    assert.equal(page.status, upstream.status);
    assert.deepEqual(page.headers, upstream.headers);
    assert.equal(page.bodyBase64, upstream.bodyBase64);
    const denied = await rig.sendProxyRequest({ ...request, url: origin + "/redirect" });
    assert.equal(denied.status, 403);
    assert.ok((denied.headers as string[]).includes("x-unswitch-blocked"));
    assert.doesNotMatch(JSON.stringify(denied.headers), /location|cookie/i);
    assert.equal(authority.status().active?.metrics.requestsFailed, 0);
    assert.equal(authority.status().active?.metrics.requestsDenied, 1);
  });

  it("keeps agent mode active across visibility loss and disconnects while auto-resuming transient pauses only", async () => {
    const { authority, rig } = makeAuthority({ presenceTtlMs: 60 });
    const snap = await authority.begin({
      chatId: "chat_agent_pause",
      initialOrigin: "https://portal.example.test",
      controllerSessionId: "sess_owner",
    });
    const owner = { scopeId: snap.scopeId, controllerSessionId: "sess_owner" };

    // Populate refs, subscribe, then hide tab, disconnect SSE, and let presence TTL elapse.
    await authority.runAgentAction({ scopeId: snap.scopeId, action: { op: "snapshot" } });
    const stream = new AbortController();
    const sub = authority.subscribe({ ...owner, signal: stream.signal, send: () => {} });
    const hidden = authority.heartbeat({ ...owner, visible: false });
    assert.equal(hidden.mode, "agent");
    stream.abort();
    await sub;
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(authority.getActiveForChat("chat_agent_pause")?.mode, "agent");
    // Refs stay valid and actions plus active-turn egress continue without pausing.
    await authority.runAgentAction({ scopeId: snap.scopeId, action: { op: "click", ref: "@e1" } });
    const proxyReq = {
      scheme: "https", tunnelHost: "portal.example.test", tunnelPort: 443,
      tlsServerName: "portal.example.test", authorityHost: "portal.example.test",
      method: "GET", url: "https://portal.example.test/ok", headers: {},
    };
    assert.equal((await rig.sendProxyRequest(proxyReq)).status, 200);
    authority.setTurnActive("chat_agent_pause", false);
    assert.equal((await rig.sendProxyRequest(proxyReq)).status, 403);
    assert.equal(authority.getActiveForChat("chat_agent_pause")?.mode, "agent");
    authority.setTurnActive("chat_agent_pause", true);

    // Transient non-user pauses recover automatically on agent action, heartbeat, subscribe, and begin.
    const pausedVis = await authority.setMode({ ...owner, mode: "paused", reason: "visibility-lost" });
    assert.equal(pausedVis.mode, "paused");
    const resumedSnap = await authority.runAgentAction({ scopeId: snap.scopeId, action: { op: "snapshot" } });
    assert.equal(authority.getActiveForChat("chat_agent_pause")?.mode, "agent");
    assert.equal(resumedSnap.modeEpoch, authority.getActiveForChat("chat_agent_pause")?.modeEpoch);

    await authority.setMode({ ...owner, mode: "paused", reason: "presence-expired" });
    assert.equal(authority.heartbeat({ ...owner, visible: true }).mode, "agent");

    await authority.setMode({ ...owner, mode: "paused", reason: "disconnected" });
    const resub = new AbortController();
    const resubDone = authority.subscribe({ ...owner, signal: resub.signal, send: () => {} });
    assert.equal(authority.getActiveForChat("chat_agent_pause")?.mode, "agent");
    resub.abort();
    await resubDone;

    await authority.setMode({ ...owner, mode: "paused", reason: "stale-frames" });
    const begun = await authority.begin({ chatId: "chat_agent_pause", initialOrigin: "https://portal.example.test" });
    assert.equal(begun.mode, "agent");

    // Explicit user-paused is never overridden by heartbeat, subscribe, begin, or agent actions.
    await authority.setMode({ ...owner, mode: "paused" });
    assert.equal(authority.heartbeat({ ...owner, visible: true }).mode, "paused");
    const userSub = new AbortController();
    const userSubDone = authority.subscribe({ ...owner, signal: userSub.signal, send: () => {} });
    assert.equal(authority.getActiveForChat("chat_agent_pause")?.mode, "paused");
    userSub.abort();
    await userSubDone;
    assert.equal((await authority.begin({ chatId: "chat_agent_pause", initialOrigin: "https://portal.example.test" })).mode, "paused");
    await assert.rejects(() => authority.runAgentAction({ scopeId: snap.scopeId, action: { op: "snapshot" } }), /user-paused/);

    // Takeover still pauses on disconnect and never auto-resumes into agent control.
    await authority.setMode({ ...owner, mode: "takeover" });
    const takeoverSub = new AbortController();
    const takeoverSubDone = authority.subscribe({ ...owner, signal: takeoverSub.signal, send: () => {} });
    takeoverSub.abort();
    await takeoverSubDone;
    const pausedTakeover = authority.getActiveForChat("chat_agent_pause");
    assert.equal(pausedTakeover?.mode, "paused");
    assert.equal(pausedTakeover?.pauseReason, "disconnected");
    assert.equal(pausedTakeover?.resumeTakeover, true);
    assert.equal(authority.heartbeat({ ...owner, visible: true }).mode, "paused");
    assert.equal((await authority.begin({ chatId: "chat_agent_pause", initialOrigin: "https://portal.example.test" })).mode, "paused");
    await assert.rejects(() => authority.runAgentAction({ scopeId: snap.scopeId, action: { op: "snapshot" } }), /paused/i);
  });
});
