import assert from "node:assert/strict";
import { type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { dispatchBrowserRpc } from "../server/broker/rpc/browser.ts";
import { BrowserAuthority } from "../server/broker/browser-authority.ts";
import { validateParsedProxyRequest } from "../server/broker/browser-egress-gate.ts";
import { DirectAccounts } from "../server/broker/direct-accounts.ts";
import { BrokerWebPolicyOwner } from "../server/broker/web-policy-owner.ts";
import { DisclosureReviewer } from "../server/disclosure/service.ts";
import type { BrowserReply } from "../server/egress/dispatch.ts";
import type { CheckedWebRequest } from "../server/egress/request.ts";
import type { BrowserGuestHandle } from "../server/guest/browser-launch.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { attachJsonLineReader, encodeJsonLine } from "../server/workers/framing.mjs";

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
          result: cmd.op === "cookie_checkpoint" ? rig.cookieSnapshot : true });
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

const cookieKey = "hosted-browser:cookies:v1";
const sessionCookie = {
  name: "demo", value: "synthetic-session-marker", expires: -1, secure: true, path: "/account",
  httpOnly: true, sameSite: "Lax", domain: "portal.example.test",
};

describe("Hosted Browser vault", () => {
  const begin = { chatId: "chat_fixture", initialOrigin: "https://portal.example.test" };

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
    const enabled = authority.setSessionPermission(change);
    assert.deepEqual(enabled.resourceOrigins, [origin]);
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
          return { status: 302, headers: ["location", "https://unapproved.example.test/landing"], bodyBase64: "" };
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

    // Presence expiry pauses browser and blocks egress.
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

  it("returns safe HTML-escaped 502 error page for document navigation failures and text/plain for subresource failures", async () => {
    const { authority, rig } = makeAuthority({
      dispatch: async () => {
        throw new Error('Upstream <script>alert("x")</script> reset (34).');
      },
    });
    await authority.begin({
      chatId: "chat_err",
      initialOrigin: "https://portal.example.test",
      controllerSessionId: "sess_err",
    });

    const navReply = await rig.sendProxyRequest({
      scheme: "https",
      tunnelHost: "portal.example.test",
      tunnelPort: 443,
      tlsServerName: "portal.example.test",
      authorityHost: "portal.example.test",
      method: "GET",
      url: "https://portal.example.test/page",
      headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", accept: "text/html" },
    });
    assert.equal(navReply.status, 502);
    const navHeaders = navReply.headers as string[];
    assert.equal(navHeaders[1], "text/html; charset=utf-8");
    const navHtml = Buffer.from(String(navReply.bodyBase64 ?? ""), "base64").toString("utf8");
    assert.match(navHtml, /Could not load portal\.example\.test/);
    assert.ok(!navHtml.includes("<script>"), "Error text must be HTML-escaped");
    assert.match(navHtml, /&lt;script&gt;/);

    const subReply = await rig.sendProxyRequest({
      scheme: "https",
      tunnelHost: "portal.example.test",
      tunnelPort: 443,
      tlsServerName: "portal.example.test",
      authorityHost: "portal.example.test",
      method: "GET",
      url: "https://portal.example.test/api/data.json",
      headers: { "sec-fetch-mode": "cors", accept: "application/json" },
    });
    assert.equal(subReply.status, 502);
    const subHeaders = subReply.headers as string[];
    assert.equal(subHeaders[1], "text/plain; charset=utf-8");
  });
});
