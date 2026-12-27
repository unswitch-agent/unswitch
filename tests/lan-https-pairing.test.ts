import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, X509Certificate } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type tls from "node:tls";
import { after, before, describe, it, type TestContext } from "node:test";
import { createAdaptorServer } from "@hono/node-server";
import { browserRequestText, listenerProofText, REQUEST_KEY_HEADER } from "../shared/brand.ts";
import {
  buildTailscaleOrigin,
  isAllowedTailscaleActionUrl,
  isTailscaleIpv4,
  isTailscaleIpv6,
  isValidIpv4,
  isValidTailscaleHostname,
  parseTailscaleHttpsOrigin,
} from "../server/security/lan-address.ts";
import { createTestTlsCa, issueTestDnsCert } from "./helpers/test-tls.ts";
import { encodeQrMatrix, qrToSvgPath } from "../src/lib/qr.ts";

async function reserveEphemeralPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  if (!port) throw new Error("Failed to reserve ephemeral port");
  return port;
}

const tempDir = mkdtempSync(join(tmpdir(), "unswitch-tailscale-https-"));
const testRuntimePort = await reserveEphemeralPort();
process.env.UNSWITCH_DATA_DIR = tempDir;
process.env.UNSWITCH_PORT = String(testRuntimePort);
process.env.NODE_ENV = "test";

const {
  buildTailscaleCliEnv,
  findTrustedMacApp,
  parseAndValidateTailscalePem,
  parseTailscaleStatus,
  TailscaleHttpsManager,
} = await import("../server/broker/tailscale.ts");
const { isTailscaleDeviceAuthUrl } = await import("../server/broker/tailscale-cli.ts");
const { startLanHttpsProxy } = await import("../server/broker/lan-https.ts");

const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmacHex = (key: string, msg: string) => createHmac("sha256", key).update(msg).digest("hex");

function httpsReq(opts: {
  port: number;
  ca: string;
  servername: string;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  checkServerIdentity?: (hostname: string, cert: tls.PeerCertificate) => Error | undefined;
}): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  peerCert?: X509Certificate;
}> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        path: opts.path,
        method: opts.method ?? "GET",
        ca: opts.ca,
        rejectUnauthorized: true,
        servername: opts.servername,
        ...(opts.checkServerIdentity ? { checkServerIdentity: opts.checkServerIdentity } : {}),
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        const tlsSocket = res.socket as unknown as { getPeerCertificate?: (detailed?: boolean) => { raw?: Buffer } };
        const rawCert = tlsSocket.getPeerCertificate?.(true)?.raw;
        const peerCert = rawCert ? new X509Certificate(rawCert) : undefined;
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
            peerCert,
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

describe("tailscale address, hostname, and origin helpers", () => {
  it("validates Tailscale IPs, *.ts.net hostnames, origins, and setup action URLs", () => {
    assert.equal(isValidIpv4("100.64.0.1"), true);
    assert.equal(isValidIpv4("100.064.0.1"), false);
    assert.equal(isTailscaleIpv4("100.64.0.1"), true);
    assert.equal(isTailscaleIpv4("100.127.255.254"), true);
    assert.equal(isTailscaleIpv4("100.63.255.254"), false);
    assert.equal(isTailscaleIpv4("192.168.1.10"), false);

    assert.equal(isTailscaleIpv6("fd7a:115c:a1e0::1"), true);
    assert.equal(isTailscaleIpv6("fe80::1"), false);
    assert.equal(isTailscaleIpv6("fd7a:115c:a1e0::1%utun4"), false);

    assert.equal(isValidTailscaleHostname("my-mac.tail1234.ts.net"), true);
    assert.equal(isValidTailscaleHostname("My-Mac.tail1234.ts.net"), false);
    assert.equal(isValidTailscaleHostname("ts.net"), false);
    assert.equal(isValidTailscaleHostname("my-mac.evil.example"), false);
    assert.equal(isValidTailscaleHostname("my_mac.tail1234.ts.net"), false);

    assert.equal(buildTailscaleOrigin("my-mac.tail1234.ts.net", 8788), "https://my-mac.tail1234.ts.net:8788");
    assert.deepEqual(parseTailscaleHttpsOrigin("https://my-mac.tail1234.ts.net:8788"), {
      hostname: "my-mac.tail1234.ts.net",
      port: 8788,
    });
    assert.equal(parseTailscaleHttpsOrigin("http://my-mac.tail1234.ts.net:8788"), null);
    assert.equal(parseTailscaleHttpsOrigin("https://192.168.1.10:8788"), null);
    assert.equal(parseTailscaleHttpsOrigin("https://my-mac.tail1234.ts.net:80"), null);
    assert.equal(parseTailscaleHttpsOrigin("https://my-mac.tail1234.ts.net:8788/"), null);

    assert.equal(isAllowedTailscaleActionUrl("https://tailscale.com/download"), true);
    assert.equal(isAllowedTailscaleActionUrl("https://login.tailscale.com/admin/dns"), true);
    assert.equal(isAllowedTailscaleActionUrl("http://login.tailscale.com/admin/dns"), false);
    assert.equal(isAllowedTailscaleActionUrl("https://evil.tailscale.com.attacker.test/"), false);
  });
});

describe("TailscaleHttpsManager setup automation, cert verification, and caching", () => {
  const ca = createTestTlsCa("Unswitch Test Tailscale CA");
  const hostname = "studio-mac.tail9999.ts.net";

  it("handles not_installed, Stopped->Running auto-up, needs_login, https_disabled, and operator_required", async () => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-ts-mgr-"));
    try {
      const notInstalled = new TailscaleHttpsManager({
        dataDir: dir,
        runtimePort: 8787,
        httpsPort: 0,
        proxySecret: randomBytes(16).toString("hex"),
        allowLoopbackForTest: true,
        findBinary: () => null,
      });
      const resMissing = await notInstalled.prepare();
      assert.equal(resMissing.ready, false);
      if (!resMissing.ready) {
        assert.equal(resMissing.code, "not_installed");
        assert.equal(resMissing.actionUrl, "https://tailscale.com/download");
      }

      // Stopped -> `tailscale up` transitions to NeedsLogin with stripped untrusted URL or trusted Tailscale AuthURL
      const callsNeedsLogin: string[][] = [];
      let loginStep = 0;
      const needsLogin = new TailscaleHttpsManager({
        dataDir: dir,
        runtimePort: 8787,
        httpsPort: 0,
        proxySecret: randomBytes(16).toString("hex"),
        allowLoopbackForTest: true,
        findBinary: () => "/usr/bin/tailscale",
        runCli: async (_bin, args) => {
          callsNeedsLogin.push(args);
          if (args[0] === "up") {
            loginStep = 1;
            return { code: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "status" && args[1] === "--json") {
            return {
              code: 0,
              stdout: JSON.stringify({
                BackendState: loginStep === 0 ? "Stopped" : "NeedsLogin",
                AuthURL: loginStep === 0 ? "https://evil.example/phish" : "https://login.tailscale.com/a/abc123",
                Self: { DNSName: `${hostname}.`, TailscaleIPs: [] },
                CertDomains: [],
              }),
              stderr: "",
            };
          }
          return { code: 1, stdout: "", stderr: "" };
        },
      });
      const loginRes = await needsLogin.prepare();
      assert.equal(callsNeedsLogin.some((c) => c[0] === "up"), true);
      assert.equal(loginRes.ready, false);
      if (!loginRes.ready) {
        assert.equal(loginRes.code, "needs_login");
        assert.equal(loginRes.actionUrl, "https://login.tailscale.com/a/abc123");
      }

      // Running but CertDomains missing -> https_disabled
      const httpsDisabled = new TailscaleHttpsManager({
        dataDir: dir,
        runtimePort: 8787,
        httpsPort: 0,
        proxySecret: randomBytes(16).toString("hex"),
        allowLoopbackForTest: true,
        findBinary: () => "/usr/bin/tailscale",
        runCli: async () => ({
          code: 0,
          stdout: JSON.stringify({
            BackendState: "Running",
            Self: { DNSName: `${hostname}.`, TailscaleIPs: ["100.70.1.2"] },
            CertDomains: [],
          }),
          stderr: "",
        }),
      });
      const disabledRes = await httpsDisabled.prepare();
      assert.equal(disabledRes.ready, false);
      if (!disabledRes.ready) {
        assert.equal(disabledRes.code, "https_disabled");
        assert.equal(disabledRes.actionUrl, "https://login.tailscale.com/admin/dns");
      }

      // Running + CertDomains enabled, but `tailscale cert` requires operator permission
      const opRequired = new TailscaleHttpsManager({
        dataDir: dir,
        runtimePort: 8787,
        httpsPort: 0,
        proxySecret: randomBytes(16).toString("hex"),
        allowLoopbackForTest: true,
        findBinary: () => "/usr/bin/tailscale",
        runCli: async (_bin, args) => {
          if (args[0] === "status") {
            return {
              code: 0,
              stdout: JSON.stringify({
                BackendState: "Running",
                Self: { DNSName: `${hostname}.`, TailscaleIPs: ["100.70.1.2"] },
                CertDomains: [hostname],
              }),
              stderr: "",
            };
          }
          return {
            code: 1,
            stdout: "",
            stderr: "Access denied: check prefs (run with --operator=$USER)",
          };
        },
      });
      const opRes = await opRequired.prepare();
      assert.equal(opRes.ready, false);
      if (!opRes.ready) {
        assert.equal(opRes.code, "operator_required");
        assert.equal(opRes.command, "sudo tailscale set --operator=$USER");
      }

      const parsedStatus = parseTailscaleStatus(
        JSON.stringify({
          BackendState: "NeedsLogin",
          AuthURL: "https://attacker.invalid/steal",
          Self: { DNSName: `${hostname}.`, TailscaleIPs: ["100.70.1.2", "fd7a:115c:a1e0::2"] },
          CertDomains: [hostname],
        }),
      );
      assert.equal(parsedStatus.authUrl, undefined);
      assert.deepEqual(parsedStatus.tailscaleIps, ["100.70.1.2", "fd7a:115c:a1e0::2"]);

      // Bare root login.tailscale.com URL must be rejected so users aren't sent to a dead-end console login.
      const bareAuthStatus = parseTailscaleStatus(
        JSON.stringify({
          BackendState: "NeedsLogin",
          AuthURL: "https://login.tailscale.com/",
          Self: { DNSName: "", TailscaleIPs: [] },
          CertDomains: [],
        }),
      );
      assert.equal(bareAuthStatus.authUrl, undefined);
      assert.equal(isTailscaleDeviceAuthUrl("https://login.tailscale.com/a/node-123"), true);
      assert.equal(isTailscaleDeviceAuthUrl("https://login.tailscale.com"), false);
      assert.equal(isTailscaleDeviceAuthUrl("https://login.tailscale.com/"), false);
      assert.equal(isTailscaleDeviceAuthUrl("https://tailscale.com/download"), false);

      // Build clean Tailscale CLI env: forces CLI mode even when launched from GUI .app without SHLVL/TERM and strips secrets.
      const guiEnv = buildTailscaleCliEnv({
        HOME: "/Users/example",
        USER: "example",
        PATH: "/usr/bin:/bin",
        LC_ALL: "en_US.UTF-8",
        UNSWITCH_MASTER_KEY: "secret-master-key",
        OPENAI_API_KEY: "sk-secret",
      } as unknown as NodeJS.ProcessEnv);
      assert.equal(guiEnv.TAILSCALE_BE_CLI, "1");
      assert.equal(guiEnv.SHLVL, "1");
      assert.equal(guiEnv.HOME, "/Users/example");
      assert.equal(guiEnv.LC_ALL, "en_US.UTF-8");
      assert.equal("UNSWITCH_MASTER_KEY" in guiEnv, false);
      assert.equal("OPENAI_API_KEY" in guiEnv, false);

      const shellEnv = buildTailscaleCliEnv({
        HOME: "/Users/example",
        SHLVL: "3",
      } as unknown as NodeJS.ProcessEnv);
      assert.equal(shellEnv.TAILSCALE_BE_CLI, "1");
      assert.equal(shellEnv.SHLVL, "3");

      // not_connected and needs_login without a device AuthURL omit actionUrl instead of falling back to login.tailscale.com.
      const noUrlLogin = new TailscaleHttpsManager({
        dataDir: dir,
        runtimePort: 8787,
        httpsPort: 0,
        proxySecret: randomBytes(16).toString("hex"),
        allowLoopbackForTest: true,
        findBinary: () => "/usr/bin/tailscale",
        openMacApp: async () => false,
        runCli: async (_bin, args) => {
          if (args[0] === "status") {
            return {
              code: 0,
              stdout: JSON.stringify({
                BackendState: "NeedsLogin",
                AuthURL: "https://login.tailscale.com/",
                Self: { DNSName: "", TailscaleIPs: [] },
                CertDomains: [],
              }),
              stderr: "",
            };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      const noUrlStatus = await noUrlLogin.status();
      assert.equal(noUrlStatus.code, "needs_login");
      assert.equal(noUrlStatus.actionUrl, undefined);
      const noUrlPrep = await noUrlLogin.prepare();
      assert.equal(noUrlPrep.ready, false);
      if (!noUrlPrep.ready) {
        assert.equal(noUrlPrep.code, "needs_login");
        assert.equal(noUrlPrep.actionUrl, undefined);
      }

      const disconnectedMgr = new TailscaleHttpsManager({
        dataDir: dir,
        runtimePort: 8787,
        httpsPort: 0,
        proxySecret: randomBytes(16).toString("hex"),
        allowLoopbackForTest: true,
        findBinary: () => "/usr/bin/tailscale",
        openMacApp: async () => false,
        runCli: async () => ({ code: 1, stdout: "", stderr: "daemon not running" }),
      });
      const discStatus = await disconnectedMgr.status();
      assert.equal(discStatus.code, "not_connected");
      assert.equal(discStatus.actionUrl, undefined);
      const discPrep = await disconnectedMgr.prepare();
      assert.equal(discPrep.ready, false);
      if (!discPrep.ready) {
        assert.equal(discPrep.code, "not_connected");
        assert.equal(discPrep.actionUrl, undefined);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates cert SAN/expiry/key match, persists 0600 cache, reuses valid cache, and renews near expiry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-ts-cert-"));
    try {
      const validCert = issueTestDnsCert(ca, [hostname], { notAfterMs: Date.now() + 30 * 86_400_000 });
      const wrongHostCert = issueTestDnsCert(ca, ["other.tail9999.ts.net"]);
      const expiredCert = issueTestDnsCert(ca, [hostname], {
        notBeforeMs: Date.now() - 10 * 86_400_000,
        notAfterMs: Date.now() - 60_000,
      });
      const mismatchedKey = issueTestDnsCert(ca, [hostname]);

      assert.throws(() => parseAndValidateTailscalePem(`${wrongHostCert.chainPem}\n${wrongHostCert.keyPem}`, hostname), /hostname/);
      assert.throws(() => parseAndValidateTailscalePem(`${expiredCert.chainPem}\n${expiredCert.keyPem}`, hostname), /expired/);
      assert.throws(() => parseAndValidateTailscalePem(`${validCert.chainPem}\n${mismatchedKey.keyPem}`, hostname), /does not match/);

      const parsed = parseAndValidateTailscalePem(`${validCert.chainPem}\n${validCert.keyPem}`, hostname);
      assert.ok(parsed.notAfter > Date.now());

      // Expiring soon (< 7d) triggers fresh `cert` CLI call after Stopped -> Running
      const expiringSoon = issueTestDnsCert(ca, [hostname], { notAfterMs: Date.now() + 2 * 86_400_000 });
      const freshCert = issueTestDnsCert(ca, [hostname], { notAfterMs: Date.now() + 60 * 86_400_000 });
      let certCalls = 0;
      let stoppedOnce = true;

      const mgr1 = new TailscaleHttpsManager({
        dataDir: dir,
        runtimePort: 65500,
        httpsPort: 0,
        proxySecret: randomBytes(16).toString("hex"),
        allowLoopbackForTest: true,
        findBinary: () => "/usr/bin/tailscale",
        runCli: async (_bin, args) => {
          if (args[0] === "up") {
            stoppedOnce = false;
            return { code: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "status") {
            return {
              code: 0,
              stdout: JSON.stringify({
                BackendState: stoppedOnce ? "Stopped" : "Running",
                Self: { DNSName: `${hostname}.`, TailscaleIPs: ["100.70.1.2"] },
                CertDomains: [hostname],
              }),
              stderr: "",
            };
          }
          if (args[0] === "cert") {
            certCalls += 1;
            const bundle = certCalls === 1 ? expiringSoon : freshCert;
            return { code: 0, stdout: `${bundle.chainPem}\n${bundle.keyPem}`, stderr: "" };
          }
          return { code: 1, stdout: "", stderr: "" };
        },
      });

      const first = await mgr1.prepare();
      assert.equal(first.ready, true);
      assert.equal(certCalls, 1);
      if (process.platform !== "win32") {
        assert.equal(statSync(join(dir, "broker-private", "tailscale-tls.json")).mode & 0o777, 0o600);
      }
      await mgr1.close();

      // Re-open manager: cached cert has < 7d left -> renews cleanly, then third run reuses cache with zero CLI cert call
      const mgr2 = new TailscaleHttpsManager({
        dataDir: dir,
        runtimePort: 65500,
        httpsPort: 0,
        proxySecret: randomBytes(16).toString("hex"),
        allowLoopbackForTest: true,
        findBinary: () => "/usr/bin/tailscale",
        runCli: async (_bin, args) => {
          if (args[0] === "status") {
            return {
              code: 0,
              stdout: JSON.stringify({
                BackendState: "Running",
                Self: { DNSName: `${hostname}.`, TailscaleIPs: ["100.70.1.2"] },
                CertDomains: [hostname],
              }),
              stderr: "",
            };
          }
          if (args[0] === "cert") {
            certCalls += 1;
            return { code: 0, stdout: `${freshCert.chainPem}\n${freshCert.keyPem}`, stderr: "" };
          }
          return { code: 1, stdout: "", stderr: "" };
        },
      });

      const renewed = await mgr2.prepare();
      assert.equal(renewed.ready, true);
      assert.equal(certCalls, 2);

      // Reusing cached 60-day cert requires zero additional `tailscale cert` CLI calls
      const cached = await mgr2.prepare();
      assert.equal(cached.ready, true);
      assert.equal(certCalls, 2);
      await mgr2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects non-Tailscale bind IPs in parseTailscaleStatus/startLanHttpsProxy and untrusted macOS .app bundles", async () => {
    const nonTsStatus = parseTailscaleStatus(
      JSON.stringify({
        BackendState: "Running",
        Self: { DNSName: `${hostname}.`, TailscaleIPs: ["0.0.0.0", "192.168.1.5", "fe80::1", "100.64.0.10"] },
        CertDomains: [hostname],
      }),
    );
    assert.deepEqual(nonTsStatus.tailscaleIps, ["100.64.0.10"]);

    const onlyBadStatus = parseTailscaleStatus(
      JSON.stringify({
        BackendState: "Running",
        Self: { DNSName: `${hostname}.`, TailscaleIPs: ["0.0.0.0", "192.168.1.5"] },
        CertDomains: [hostname],
      }),
    );
    assert.deepEqual(onlyBadStatus.tailscaleIps, []);

    const leaf = issueTestDnsCert(ca, [hostname]);
    for (const badBind of [["0.0.0.0"], ["192.168.1.5"], ["::"], ["127.0.0.1"]]) {
      await assert.rejects(
        () =>
          startLanHttpsProxy({
            runtimePort: 65500,
            httpsPort: 0,
            proxySecret: "sec",
            hostname,
            certPem: leaf.chainPem,
            keyPem: leaf.keyPem,
            bindAddresses: badBind,
          }),
        /Refusing non-Tailscale bind address/,
      );
    }

    if (process.platform !== "win32") {
      const appDir = mkdtempSync(join(tmpdir(), "unswitch-ts-app-"));
      try {
        const fakeApp = join(appDir, "Tailscale.app");
        const macOsDir = join(fakeApp, "Contents", "MacOS");
        const binPath = join(macOsDir, "Tailscale");
        mkdirSync(macOsDir, { recursive: true });
        writeFileSync(binPath, "#!/bin/sh\nexit 0\n");
        chmodSync(binPath, 0o755);
        assert.equal(findTrustedMacApp([fakeApp]), realpathSync(fakeApp));

        chmodSync(binPath, 0o777);
        assert.equal(findTrustedMacApp([fakeApp]), null, "world-writable Tailscale binary must be rejected");
        chmodSync(binPath, 0o755);
        chmodSync(fakeApp, 0o777);
        assert.equal(findTrustedMacApp([fakeApp]), null, "world-writable .app bundle must be rejected");
      } finally {
        chmodSync(join(appDir, "Tailscale.app"), 0o755);
        rmSync(appDir, { recursive: true, force: true });
      }
    }
  });
});

describe("the HTTPS listener for phones", () => {
  const ca = createTestTlsCa();
  const hostname = "listener-mac.tail1234.ts.net";
  const leaf = issueTestDnsCert(ca, [hostname], { notAfterMs: Date.now() + 60 * 86_400_000 });
  const listen = (server: net.Server, port = 0) => new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });

  async function proxyTo(t: TestContext, answer: http.RequestListener, options: Partial<Parameters<typeof startLanHttpsProxy>[0]> = {}) {
    const upstream = http.createServer(answer);
    const runtimePort = await listen(upstream);
    const proxy = await startLanHttpsProxy({
      runtimePort, httpsPort: 0, proxySecret: "fixture", hostname, certPem: leaf.chainPem, keyPem: leaf.keyPem,
      bindAddresses: ["127.0.0.1"], allowLoopbackForTest: true, ...options,
    });
    t.after(async () => { await proxy.close(); upstream.closeAllConnections(); upstream.close(); });
    return (path: string, init: https.RequestOptions = {}) => https.request({
      host: "127.0.0.1", port: proxy.port, path, ca: ca.caCertPem, servername: hostname, agent: false, ...init,
      headers: { host: `${hostname}:${proxy.port}`, ...init.headers },
    });
  }

  it("ends a response for the phone when the local one is cut off", { timeout: 10_000 }, async t => {
    const request = await proxyTo(t, (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: one\n\n", () => res.socket!.end());
    });
    await new Promise<void>((resolve, reject) => {
      request("/api/events").on("error", reject).on("response", res => { res.on("error", () => undefined); res.on("close", resolve); res.resume(); }).end();
    });
  });

  it("lets a slow upload take its time, and ends one that stands still", { timeout: 10_000 }, async t => {
    const created: http.Server[] = [];
    const createServer = https.createServer.bind(https) as (...args: unknown[]) => https.Server;
    t.mock.method(https, "createServer", (...args: unknown[]) => { const server = createServer(...args); created.push(server); return server; });
    const request = await proxyTo(t, (req, res) => {
      let bytes = 0;
      req.on("data", (chunk: Buffer) => { bytes += chunk.length; });
      req.on("end", () => setTimeout(() => res.end(String(bytes)), 450)); // Thinking about the answer is no pause of the phone.
    }, { uploadIdleMs: 300 });
    assert.equal(created[0]!.requestTimeout, 30 * 60_000);

    const answer = new Promise<string>((resolve, reject) => {
      const req = request("/api/chats/chat_1/files", { method: "POST" }).on("error", reject)
        .on("response", res => { let text = ""; res.on("data", part => { text += String(part); }); res.on("end", () => resolve(text)); });
      let sent = 0;
      const more = () => { if (sent++ < 8) { req.write("12345"); setTimeout(more, 100); } else req.end(); };
      more();
    });
    assert.equal(await answer, "40");

    const stalled = request("/api/chats/chat_1/files", { method: "POST" });
    await new Promise<void>(resolve => { stalled.on("error", () => resolve()); stalled.write("12345"); });
  });

  it("starts one listener on the saved port, also when two starts meet, and closes one that is still starting", { timeout: 20_000 }, async t => {
    const dataDir = mkdtempSync(join(tmpdir(), "unswitch-ts-once-"));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const created: https.Server[] = [];
    const createServer = https.createServer.bind(https) as (...args: unknown[]) => https.Server;
    t.mock.method(https, "createServer", (...args: unknown[]) => { const server = createServer(...args); created.push(server); return server; });
    t.after(() => { for (const server of created) server.close(); });
    const listening = () => created.filter(server => server.listening).length;
    const runtimePort = await reserveEphemeralPort();
    const manager = () => new TailscaleHttpsManager({
      dataDir, runtimePort, proxySecret: "fixture", allowLoopbackForTest: true, retryPreferredPortMs: 4_000,
      findBinary: () => "/usr/bin/tailscale",
      runCli: async (_bin, args) => ({ code: 0, stderr: "", stdout: args[0] === "cert" ? `${leaf.chainPem}\n${leaf.keyPem}` : JSON.stringify({
        BackendState: "Running", Self: { DNSName: `${hostname}.`, TailscaleIPs: ["100.70.2.1"] }, CertDomains: [hostname] }) }),
    });
    const first = manager();
    const before = await first.prepare();
    assert.ok(before.ready);
    await first.close();

    const holder = net.createServer();
    t.after(() => holder.close());
    await listen(holder, before.httpsPort);
    const second = manager();
    t.after(() => second.close());
    const starts = Promise.all([second.tryStartOnBoot(), second.prepare()]);
    setTimeout(() => holder.close(), 300);
    const [, after] = await starts;
    assert.ok(after.ready);
    assert.equal(after.httpsPort, before.httpsPort, "paired phones find it where it was");
    assert.equal(listening(), 1);
    await second.close();
    assert.equal(listening(), 0);

    await listen(holder, before.httpsPort);
    const third = manager();
    const starting = third.prepare();
    await new Promise(resolve => setTimeout(resolve, 100));
    setTimeout(() => holder.close(), 200);
    await third.close();
    assert.equal((await starting).ready, false);
    assert.equal(listening(), 0);
    assert.equal(third.activeOrigin(), null);
  });
});

describe("live Tailscale HTTPS proxy, security gate, and launcher pairing integration", () => {
  const launcherSecret = randomBytes(32).toString("hex");
  const proxySecret = randomBytes(32).toString("hex");
  const ca = createTestTlsCa("Unswitch Test Tailscale CA");
  let activeHost = "my-mac.tail1234.ts.net";
  let tsReady = false;
  let tsCliCalls = 0;

  let harness: Awaited<ReturnType<typeof import("./helpers/broker-harness.ts").startTestBroker>>;
  let gate: typeof import("../server/security/gate.ts");
  let tailscale: InstanceType<typeof TailscaleHttpsManager>;
  let httpServer: ReturnType<typeof createAdaptorServer>;
  let runtimeOrigin: string;

  before(async () => {
    const { startTestBroker } = await import("./helpers/broker-harness.ts");
    const { registerBuiltInPlugins } = await import("../plugins/index.ts");
    registerBuiltInPlugins();
    const { createRuntimeApp } = await import("../server/app.ts");
    gate = await import("../server/security/gate.ts");

    tailscale = new TailscaleHttpsManager({
      dataDir: tempDir,
      runtimePort: gate.PORT,
      httpsPort: 0,
      proxySecret,
      allowLoopbackForTest: true,
      findBinary: () => "/usr/bin/tailscale",
      runCli: async (_bin, args) => {
        tsCliCalls += 1;
        if (!tsReady) {
          return {
            code: 0,
            stdout: JSON.stringify({
              BackendState: "NeedsLogin",
              AuthURL: "https://login.tailscale.com/a/login-test",
              Self: { DNSName: "", TailscaleIPs: [] },
              CertDomains: [],
            }),
            stderr: "",
          };
        }
        if (args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { DNSName: `${activeHost}.`, TailscaleIPs: ["100.64.0.99"] },
              CertDomains: [activeHost],
            }),
            stderr: "",
          };
        }
        if (args[0] === "cert") {
          const targetHost = args[args.length - 1];
          const issued = issueTestDnsCert(ca, [targetHost]);
          return { code: 0, stdout: `${issued.chainPem}\n${issued.keyPem}`, stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "" };
      },
    });

    harness = startTestBroker({
      dataDir: tempDir,
      launcherSecret,
      tailscale,
    });

    const app = createRuntimeApp();
    app.get("/api/protected", (c) => c.json({ ok: true, isHttps: gate.resolveRequestOrigin(c).isHttps }));
    app.post("/api/mutate", (c) => c.json({ mutated: true }));
    app.post("/mcp/test", (c) => c.json({ mcp: true }));

    httpServer = createAdaptorServer({ fetch: app.fetch });
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen({ host: "127.0.0.1", port: gate.PORT }, () => resolve());
    });
    runtimeOrigin = `http://127.0.0.1:${gate.PORT}`;
  });

  after(async () => {
    gate?.configureLanHttpsProxy(null);
    await tailscale?.close();
    if (httpServer) {
      if ("closeAllConnections" in httpServer && typeof httpServer.closeAllConnections === "function") {
        httpServer.closeAllConnections();
      }
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
    harness?.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function pairLoopback(): Promise<{ cookie: string; requestKey: string }> {
    const token = harness.broker.mintPairingToken();
    const res = await fetch(`${runtimeOrigin}/api/session`, {
      method: "POST",
      headers: { origin: runtimeOrigin, "content-type": "application/json" },
      body: JSON.stringify({ k: token }),
    });
    assert.equal(res.status, 200);
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    const { requestKey } = (await res.json()) as { requestKey: string };
    return { cookie, requestKey };
  }

  async function loopbackSigned(
    creds: { cookie: string; requestKey: string },
    method: string,
    path: string,
    body = "",
  ) {
    const nonce = randomBytes(32).toString("hex");
    const prove = await fetch(`${runtimeOrigin}/api/session/prove`, {
      method: "POST",
      headers: { origin: runtimeOrigin, cookie: creds.cookie, "content-type": "application/json" },
      body: JSON.stringify({ nonce, version: 2 }),
    });
    assert.equal(prove.status, 200);
    const { challenge } = (await prove.json()) as { challenge: string };
    const keyHash = sha256Hex(creds.requestKey);
    const digest = sha256Hex(body);
    const mac = hmacHex(keyHash, browserRequestText(challenge, runtimeOrigin, method.toUpperCase(), path, digest));
    return fetch(`${runtimeOrigin}${path}`, {
      method,
      headers: {
        origin: runtimeOrigin,
        cookie: creds.cookie,
        "content-type": "application/json",
        [REQUEST_KEY_HEADER]: `${challenge}.${digest}.${mac}`,
      },
      ...(method === "POST" ? { body } : {}),
    });
  }

  it("requires Tailscale for remote pairing without minting on 409, isolates HTTPS/HTTP, rotates certs, and verifies launcher HMAC first", async () => {
    const local = await pairLoopback();

    // 1. When Tailscale is not ready, default POST /api/session/pair returns 409 guidance and mints no pairing token.
    const notReadyRes = await loopbackSigned(local, "POST", "/api/session/pair", "{}");
    assert.equal(notReadyRes.status, 409);
    const notReadyBody = (await notReadyRes.json()) as { code?: string; actionUrl?: string; url?: string };
    assert.equal(notReadyBody.code, "needs_login");
    assert.equal(notReadyBody.actionUrl, "https://login.tailscale.com/a/login-test");
    assert.equal(notReadyBody.url, undefined);

    // Explicit target: "local" still mints a loopback link when Tailscale isn't ready.
    const localPairRes = await loopbackSigned(local, "POST", "/api/session/pair", JSON.stringify({ target: "local" }));
    assert.equal(localPairRes.status, 200);
    const { url: localPairUrl } = (await localPairRes.json()) as { url: string };
    const expectedPrefix = `${gate.appOrigin()}/#k=`;
    assert.equal(localPairUrl.startsWith(expectedPrefix), true);
    assert.match(localPairUrl.slice(expectedPrefix.length), /^[a-f0-9]{64}$/);

    // Bad launcher HMAC is rejected BEFORE Tailscale CLI runs.
    const callsBeforeBadHmac = tsCliCalls;
    const badLauncherRes = await fetch(`${runtimeOrigin}/internal/launcher-pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nonce: Date.now().toString(16).padStart(12, "0") + randomBytes(24).toString("hex"),
        proof: "0".repeat(64),
        mint: true,
        target: "network",
      }),
    });
    assert.equal(badLauncherRes.status, 401);
    assert.equal(tsCliCalls, callsBeforeBadHmac, "invalid launcher HMAC must never trigger tailscale.prepare()");

    // Valid launcher HMAC when Tailscale not ready returns 409 setup guidance with no token.
    const freshNonce = () => Date.now().toString(16).padStart(12, "0") + randomBytes(24).toString("hex");
    const nNotReady = freshNonce();
    const launcherNotReady = await fetch(`${runtimeOrigin}/internal/launcher-pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce: nNotReady, proof: hmacHex(launcherSecret, `pair:${nNotReady}`), mint: true, target: "network" }),
    });
    assert.equal(launcherNotReady.status, 409);
    const launcherErrBody = (await launcherNotReady.json()) as { code?: string; actionUrl?: string; token?: string };
    assert.equal(launcherErrBody.code, "needs_login");
    assert.equal(launcherErrBody.actionUrl, "https://login.tailscale.com/a/login-test");
    assert.equal(launcherErrBody.token, undefined);

    // 2. Enable Tailscale readiness -> POST /api/session/pair mints https://<host>.ts.net:<httpsPort>/#k=...
    tsReady = true;
    const statusRes = await loopbackSigned(local, "POST", "/api/session/pair", "{}");
    assert.equal(statusRes.status, 200);
    const pairBody = (await statusRes.json()) as { url: string; expiresInSeconds: number; hostname?: string };
    assert.equal(pairBody.hostname, activeHost);
    assert.equal(pairBody.expiresInSeconds, 60);
    const parsedPair = new URL(pairBody.url);
    const httpsPort = Number(parsedPair.port);
    assert.equal(parsedPair.protocol, "https:");
    assert.equal(parsedPair.hostname, activeHost);
    const remoteToken = parsedPair.hash.replace(/^#k=/, "");
    assert.match(remoteToken, /^[a-f0-9]{64}$/);

    const tsSummaryRes = await loopbackSigned(local, "GET", "/api/session/tailscale");
    assert.equal(tsSummaryRes.status, 200);
    assert.deepEqual(await tsSummaryRes.json(), {
      ready: true,
      origin: `https://${activeHost}:${httpsPort}`,
      hostname: activeHost,
    });

    const tlsOrigin = `https://${activeHost}:${httpsPort}`;
    const tlsHost = `${activeHost}:${httpsPort}`;

    // 3. Redeem pairing link over live TLS proxy, check leaf SAN + Secure cookie + v2 proof + SSE ticket.
    const opaqueOrigin = await httpsReq({
      port: httpsPort,
      ca: ca.caCertPem,
      servername: activeHost,
      method: "POST",
      path: "/api/session",
      headers: { host: tlsHost, origin: "null", "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: JSON.stringify({ k: remoteToken }),
    });
    assert.equal(opaqueOrigin.status, 403, "a null origin must not redeem even a valid link");
    const redeemRes = await httpsReq({
      port: httpsPort,
      ca: ca.caCertPem,
      servername: activeHost,
      method: "POST",
      path: "/api/session",
      headers: { host: tlsHost, origin: tlsOrigin, "content-type": "application/json" },
      body: JSON.stringify({ k: remoteToken }),
    });
    assert.equal(redeemRes.status, 200);
    assert.equal(redeemRes.peerCert?.checkHost(activeHost), activeHost);
    const rawSetCookie = String(redeemRes.headers["set-cookie"] ?? "");
    assert.match(rawSetCookie, /;\s*Secure\b/i, "HTTPS pairing cookie must carry Secure attribute");
    const remoteCookie = rawSetCookie.split(";")[0];
    const { requestKey: remoteKey } = JSON.parse(redeemRes.body) as { requestKey: string };
    const remoteKeyHash = sha256Hex(remoteKey);

    const httpsSigned = async (method: string, path: string, body = "", hostOverride?: string) => {
      const targetOrigin = hostOverride ? `https://${hostOverride}:${httpsPort}` : tlsOrigin;
      const targetHost = hostOverride ? `${hostOverride}:${httpsPort}` : tlsHost;
      const targetName = hostOverride ?? activeHost;
      const nonce = randomBytes(32).toString("hex");
      const proveRes = await httpsReq({
        port: httpsPort,
        ca: ca.caCertPem,
        servername: targetName,
        method: "POST",
        path: "/api/session/prove",
        headers: { host: targetHost, origin: targetOrigin, cookie: remoteCookie, "content-type": "application/json" },
        body: JSON.stringify({ nonce, version: 2 }),
      });
      assert.equal(proveRes.status, 200);
      const { proofs, challenge } = JSON.parse(proveRes.body) as { proofs: string[]; challenge: string };
      assert.ok(proofs.includes(hmacHex(remoteKeyHash, listenerProofText(sha256Hex(nonce + challenge), targetOrigin))));
      const digest = sha256Hex(body);
      const mac = hmacHex(remoteKeyHash, browserRequestText(challenge, targetOrigin, method.toUpperCase(), path, digest));
      return httpsReq({
        port: httpsPort,
        ca: ca.caCertPem,
        servername: targetName,
        method,
        path,
        headers: {
          host: targetHost,
          origin: targetOrigin,
          cookie: remoteCookie,
          "content-type": "application/json",
          [REQUEST_KEY_HEADER]: `${challenge}.${digest}.${mac}`,
        },
        ...(method === "POST" ? { body } : {}),
      });
    };

    const protectedRes = await httpsSigned("GET", "/api/protected");
    assert.equal(protectedRes.status, 200);
    assert.deepEqual(JSON.parse(protectedRes.body), { ok: true, isHttps: true });

    const ticketRes = await httpsSigned("POST", "/api/events/ticket", "{}");
    assert.equal(ticketRes.status, 200);
    const { ticket } = JSON.parse(ticketRes.body) as { ticket: string };
    assert.match(ticket, /^[a-f0-9]{64}$/);

    // 4. Security blocks: wrong hostname fails TLS & proxy host check, spoofed proxy headers rejected, cross-transport isolated.
    await assert.rejects(
      () =>
        httpsReq({
          port: httpsPort,
          ca: ca.caCertPem,
          servername: "evil.example",
          method: "GET",
          path: "/api/session",
          headers: { host: `evil.example:${httpsPort}` },
        }),
      (err: NodeJS.ErrnoException) => err.code === "ERR_TLS_CERT_ALTNAME_INVALID",
    );

    const badHostRes = await httpsReq({
      port: httpsPort,
      ca: ca.caCertPem,
      servername: activeHost,
      method: "GET",
      path: "/api/session",
      headers: { host: `evil.example:${httpsPort}` },
    });
    assert.equal(badHostRes.status, 403);

    const spoofedProxyRes = await fetch(`${runtimeOrigin}/api/session`, {
      headers: { "x-unswitch-proxy-auth": "a".repeat(64), "x-unswitch-https-host": tlsHost },
    });
    assert.equal(spoofedProxyRes.status, 403);

    const httpProveOverHttps = await httpsReq({
      port: httpsPort,
      ca: ca.caCertPem,
      servername: activeHost,
      method: "POST",
      path: "/api/session/prove",
      headers: { host: tlsHost, origin: tlsOrigin, cookie: local.cookie, "content-type": "application/json" },
      body: JSON.stringify({ nonce: randomBytes(32).toString("hex"), version: 2 }),
    });
    assert.equal(httpProveOverHttps.status, 401);

    const httpsProveOverHttp = await fetch(`${runtimeOrigin}/api/session/prove`, {
      method: "POST",
      headers: { origin: runtimeOrigin, cookie: remoteCookie, "content-type": "application/json" },
      body: JSON.stringify({ nonce: randomBytes(32).toString("hex"), version: 2 }),
    });
    assert.equal(httpsProveOverHttp.status, 401);

    const crossTicketRes = await fetch(`${runtimeOrigin}/api/protected?ticket=${ticket}`, {
      headers: { cookie: remoteCookie },
    });
    assert.equal(crossTicketRes.status, 401);

    for (const blockedPath of ["/internal/launcher-pair", "/mcp/test", "/api/session/recover/start", "/api/session/recover/complete"]) {
      const blocked = await httpsReq({
        port: httpsPort,
        ca: ca.caCertPem,
        servername: activeHost,
        method: "POST",
        path: blockedPath,
        headers: { host: tlsHost, origin: tlsOrigin, "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(blocked.status, 403, `${blockedPath} must be blocked over HTTPS proxy`);
    }

    // 5. Launcher endpoint strips proxyConfig, returns origin-bound proof for target: "network", and updates cert if node renames.
    activeHost = "renamed-mac.tail1234.ts.net";
    const n1 = freshNonce();
    const rNet = await fetch(`${runtimeOrigin}/internal/launcher-pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce: n1, proof: hmacHex(launcherSecret, `pair:${n1}`), mint: true, target: "network" }),
    });
    assert.equal(rNet.status, 200);
    const netBody = (await rNet.json()) as { ok: boolean; token: string; origin?: string; proof: string; proxyConfig?: unknown };
    assert.equal("proxyConfig" in netBody, false, "proxyConfig secret must never be returned over /internal/launcher-pair");
    assert.equal(netBody.origin, `https://renamed-mac.tail1234.ts.net:${httpsPort}`);
    assert.equal(netBody.proof, hmacHex(launcherSecret, `reply:${n1}:${netBody.token}:${netBody.origin}`));

    const rotatedRes = await httpsReq({
      port: httpsPort,
      ca: ca.caCertPem,
      servername: activeHost,
      method: "GET",
      path: "/api/session",
      headers: { host: `${activeHost}:${httpsPort}`, origin: `https://${activeHost}:${httpsPort}`, cookie: remoteCookie },
    });
    assert.equal(rotatedRes.status, 200);
    assert.equal(rotatedRes.peerCert?.checkHost(activeHost), activeHost);

    const n2 = freshNonce();
    const rLocal = await fetch(`${runtimeOrigin}/internal/launcher-pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce: n2, proof: hmacHex(launcherSecret, `pair:${n2}`), mint: true }),
    });
    assert.equal(rLocal.status, 200);
    const localBody = (await rLocal.json()) as { ok: boolean; token: string; origin?: string; proof: string };
    assert.equal(localBody.origin, undefined);
    assert.equal(localBody.proof, hmacHex(launcherSecret, `reply:${n2}:${localBody.token}`));
  });

  it("pairs under WebKit's referrer rules, honors 90s cert TTL, and maps expired commits to 409", async (t) => {
    // Single-source-of-truth invariant for route-owned signed commits.
    assert.equal(gate.isRouteOwnedSignedCommit("POST", "/api/session/pair"), true);
    assert.equal(gate.isRouteOwnedSignedCommit("POST", "/api/reset"), true);
    assert.equal(gate.isRouteOwnedSignedCommit("POST", "/api/chats/chat_1/decisions"), true);
    assert.equal(gate.isRouteOwnedSignedCommit("DELETE", "/api/connections/gmail/installation"), true);
    assert.equal(gate.isRouteOwnedSignedCommit("PATCH", "/api/connections/built-in/web_fetch/policies"), false);
    assert.equal(gate.isRouteOwnedSignedCommit("POST", "/api/settings/disclosure-model"), false);
    assert.equal(gate.isRouteOwnedSignedCommit("GET", "/api/session/pair"), false);

    const { startTestBroker } = await import("./helpers/broker-harness.ts");
    const freshDir = mkdtempSync(join(tmpdir(), "unswitch-tailscale-e2e-"));
    let freshReady = false;
    let delayMs = 0;
    let fakeNow = Date.now();
    t.mock.method(Date, "now", () => fakeNow);

    const freshTailscale = new TailscaleHttpsManager({
      dataDir: freshDir,
      runtimePort: gate.PORT,
      httpsPort: 0,
      proxySecret: randomBytes(32).toString("hex"),
      allowLoopbackForTest: true,
      findBinary: () => "/usr/bin/tailscale",
      runCli: async (_bin, args) => {
        if (!freshReady) {
          return {
            code: 0,
            stdout: JSON.stringify({
              BackendState: "NeedsLogin",
              AuthURL: "https://login.tailscale.com/a/e2e-login",
              Self: { DNSName: "", TailscaleIPs: [] },
              CertDomains: [],
            }),
            stderr: "",
          };
        }
        if (args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { DNSName: `${activeHost}.`, TailscaleIPs: ["100.64.0.99"] },
              CertDomains: [activeHost],
            }),
            stderr: "",
          };
        }
        if (args[0] === "cert") {
          if (delayMs > 0) fakeNow += delayMs;
          const issued = issueTestDnsCert(ca, [args[args.length - 1]]);
          return { code: 0, stdout: `${issued.chainPem}\n${issued.keyPem}`, stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "" };
      },
    });

    const freshHarness = startTestBroker({
      dataDir: freshDir,
      launcherSecret: randomBytes(32).toString("hex"),
      tailscale: freshTailscale,
    });

    const origFetch = globalThis.fetch;
    const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const storage = new Map<string, string>();
    let cookieJar = "";
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { origin: runtimeOrigin },
        localStorage: {
          getItem: (k: string) => storage.get(k) ?? null,
          setItem: (k: string, v: string) => {
            storage.set(k, String(v));
          },
          removeItem: (k: string) => {
            storage.delete(k);
          },
        },
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });
    globalThis.fetch = async (input, init = {}) => {
      const target =
        input instanceof URL
          ? input
          : new URL(typeof input === "string" ? input : input.url, runtimeOrigin);
      const headers = new Headers(init.headers);
      assert.equal(init.mode, "same-origin");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.redirect, "error");
      const policy = init.referrerPolicy || "no-referrer";
      assert.ok(policy === "strict-origin" || policy === "no-referrer", "never send the page path or query to the API");
      headers.set("sec-fetch-site", "same-origin");
      // WebKit applies the page's no-referrer policy to Origin on same-origin POSTs.
      if (init.method === "POST") headers.set("origin", policy === "no-referrer" ? "null" : runtimeOrigin);
      if (cookieJar) headers.set("cookie", cookieJar);
      const { mode: _mode, credentials: _creds, ...rest } = init;
      const res = await origFetch(target.toString(), { ...rest, headers });
      const setCookies =
        typeof (res.headers as { getSetCookie?: () => string[] }).getSetCookie === "function"
          ? (res.headers as { getSetCookie: () => string[] }).getSetCookie()
          : res.headers.get("set-cookie")
            ? [res.headers.get("set-cookie")!]
            : [];
      for (const sc of setCookies) {
        const pair = sc.split(";")[0]?.trim();
        if (pair && !pair.endsWith("=")) cookieJar = pair;
      }
      return res;
    };

    const { ApiError, api, clearRequestKey } = await import("../src/lib/api.ts");
    try {
      await api.openSession(freshHarness.broker.mintPairingToken());
      const st = await api.tailscaleStatus();
      assert.equal(st.ready, false);
      assert.equal(st.code, "needs_login");
      assert.equal(st.actionUrl, "https://login.tailscale.com/a/e2e-login");

      // Needs-login returns 409 without corrupting state, and local target still works cleanly.
      await assert.rejects(
        () => api.createPairingLink(),
        (err: unknown) => err instanceof ApiError && err.status === 409 && err.code === "needs_login",
      );
      const localRes = await api.createPairingLink("local");
      assert.equal(localRes.url.startsWith(`${gate.appOrigin()}/#k=`), true);

      // Slow first-time cert issuance (45s > old 30s limit, within 90s TTL) succeeds on-demand.
      freshReady = true;
      delayMs = 45_000;
      const remote1 = await api.createPairingLink();
      assert.equal(remote1.hostname, activeHost);
      const u1 = new URL(remote1.url);
      assert.equal(u1.protocol, "https:");
      assert.equal(u1.hostname, activeHost);
      assert.match(u1.hash.replace(/^#k=/, ""), /^[a-f0-9]{64}$/);

      // Immediate repeat click also mints a fresh one-time token over the active proxy.
      delayMs = 0;
      const remote2 = await api.createPairingLink();
      assert.notEqual(remote2.url, remote1.url);
      assert.match(new URL(remote2.url).hash.replace(/^#k=/, ""), /^[a-f0-9]{64}$/);

      // Exceeding 90s signed-commit TTL surfaces a clean 409 approval_expired (never 500).
      const activeCfg = freshTailscale.activeProxyConfig()!;
      const activeOrig = freshTailscale.activeOrigin()!;
      t.mock.method(freshTailscale, "prepare", async () => {
        fakeNow += 95_000;
        return { ready: true as const, origin: activeOrig, hostname: activeHost, httpsPort: activeCfg.httpsPort, proxyConfig: activeCfg };
      });
      await assert.rejects(
        () => api.createPairingLink(),
        (err: unknown) =>
          err instanceof ApiError &&
          err.status === 409 &&
          err.code === "approval_expired" &&
          /expired|withdrawn/i.test(err.message),
      );
    } finally {
      clearRequestKey();
      globalThis.fetch = origFetch;
      if (origWindow) Object.defineProperty(globalThis, "window", origWindow);
      else delete (globalThis as Record<string, unknown>).window;
      gate.configureLanHttpsProxy(tailscale.activeProxyConfig());
      await freshTailscale.close();
      freshHarness.close();
      rmSync(freshDir, { recursive: true, force: true });
    }
  });

  it("keeps paired phones working across late Tailscale boot recovery, port reuse, 90+ days idle, 30 local pairings, and transient errors", async (t) => {
    const { startTestBroker } = await import("./helpers/broker-harness.ts");
    const { createRuntimeApp } = await import("../server/app.ts");
    const { EncryptedVaultStore } = await import("../server/store/credentials.ts");
    const { BrowserSessions } = await import("../server/broker/browser-sessions.ts");

    // 1. Persisted HTTPS port + retryPreferredPortMs prevents port drift across fast restarts.
    const persistDir = mkdtempSync(join(tmpdir(), "unswitch-ts-persist-"));
    const basePort = await reserveEphemeralPort();
    const expectedPort = basePort < 65500 ? basePort + 1 : basePort - 1;
    const persistHost = "persist-mac.tail1234.ts.net";
    const persistCert = issueTestDnsCert(ca, [persistHost], { notAfterMs: Date.now() + 60 * 86_400_000 });
    const makePersistCli = () => async (_bin: string, args: string[]) => {
      if (args[0] === "status") {
        return {
          code: 0,
          stdout: JSON.stringify({
            BackendState: "Running",
            Self: { DNSName: `${persistHost}.`, TailscaleIPs: ["100.70.2.1"] },
            CertDomains: [persistHost],
          }),
          stderr: "",
        };
      }
      if (args[0] === "cert") {
        return { code: 0, stdout: `${persistCert.chainPem}\n${persistCert.keyPem}`, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    };

    // Hold `expectedPort` briefly during restart #2 to confirm retryPreferredPortMs waits for it instead of drifting.
    const mgrA = new TailscaleHttpsManager({
      dataDir: persistDir,
      runtimePort: basePort,
      proxySecret: randomBytes(32).toString("hex"),
      allowLoopbackForTest: true,
      findBinary: () => "/usr/bin/tailscale",
      runCli: makePersistCli(),
    });
    let mgrB: InstanceType<typeof TailscaleHttpsManager> | null = null;
    let tempBlocker: net.Server | null = null;
    try {
      const prepA = await mgrA.prepare();
      assert.equal(prepA.ready, true, JSON.stringify(prepA));
      if (!prepA.ready) throw new Error("expected prepA ready");
      const firstBoundPort = prepA.httpsPort;
      await mgrA.close();

      tempBlocker = net.createServer();
      await new Promise<void>((resolve, reject) => {
        tempBlocker!.once("error", reject);
        tempBlocker!.listen(firstBoundPort, "127.0.0.1", () => resolve());
      });
      const releaseTimer = setTimeout(() => {
        tempBlocker?.close();
        tempBlocker = null;
      }, 250);
      releaseTimer.unref();

      mgrB = new TailscaleHttpsManager({
        dataDir: persistDir,
        runtimePort: basePort,
        proxySecret: randomBytes(32).toString("hex"),
        allowLoopbackForTest: true,
        retryPreferredPortMs: 4_000,
        findBinary: () => "/usr/bin/tailscale",
        runCli: makePersistCli(),
      });
      const prepB = await mgrB.prepare();
      assert.equal(prepB.ready, true, JSON.stringify(prepB));
      if (!prepB.ready) throw new Error("expected prepB ready");
      assert.equal(prepB.httpsPort, firstBoundPort, "restart must rebind the persisted HTTPS port once it frees");
      assert.equal(firstBoundPort >= 1024 && expectedPort >= 1024, true);
    } finally {
      tempBlocker?.close();
      await mgrB?.close().catch(() => undefined);
      await mgrA.close().catch(() => undefined);
      rmSync(persistDir, { recursive: true, force: true });
    }

    // 2. Non-expiring sessions (>90d idle) + independent local/remote pools (30 desktop pairings never evict a phone).
    const poolDir = mkdtempSync(join(tmpdir(), "unswitch-session-pool-"));
    try {
      let fakeNow = Date.now();
      t.mock.method(Date, "now", () => fakeNow);
      const remoteOrigin = "https://phone-mac.tail1234.ts.net:8788";
      const vault1 = new EncryptedVaultStore(poolDir).markBrokerOwned();
      const sessions1 = new BrowserSessions(vault1, null, [8787], undefined, 0, {
        getHttpsOrigin: () => remoteOrigin,
      });
      const phone = sessions1.exchangePairingToken(sessions1.mintPairingToken(), "iPhone Safari", remoteOrigin);
      assert.equal(phone.ok, true);
      if (!phone.ok) throw new Error("phone pair failed");
      assert.equal(phone.maxAgeSeconds, 400 * 24 * 60 * 60);
      assert.equal(sessions1.hasRemoteSessions(), true);

      // Pair 30 local desktop browsers over the next 90 days while the phone is completely idle.
      for (let i = 0; i < 30; i += 1) {
        fakeNow += 3 * 86_400_000;
        const localRes = sessions1.exchangePairingToken(
          sessions1.mintPairingToken(),
          `Desktop ${i}`,
          "http://127.0.0.1:8787",
        );
        assert.equal(localRes.ok, true);
      }

      // Reload from a fresh vault instance (simulating restart/update 90 days later): phone session must survive!
      const vault2 = new EncryptedVaultStore(poolDir).markBrokerOwned();
      const sessions2 = new BrowserSessions(vault2, null, [8787], undefined, 0, {
        getHttpsOrigin: () => remoteOrigin,
      });
      assert.equal(sessions2.hasRemoteSessions(), true);
      assert.equal(sessions2.verifyCookie(phone.rawToken, "https").valid, true);
      const nonce = randomBytes(32).toString("hex");
      const ch = sessions2.issueChallenge([phone.rawToken], nonce, remoteOrigin);
      assert.ok(ch, "phone session must remain valid after 90 days idle and 30 local pairings");
      const digest = sha256Hex("");
      const mac = hmacHex(
        sha256Hex(phone.requestKey),
        browserRequestText(ch.challenge, remoteOrigin, "GET", "/api/protected", digest),
      );
      const ver = sessions2.verifyRequest(phone.rawToken, ch.challenge, remoteOrigin, "GET", "/api/protected", digest, mac, "https");
      assert.equal(ver.valid, true);
      assert.equal(ver.extended, true, "reconnecting phone must trigger a fresh 400-day Set-Cookie refresh");
    } finally {
      t.mock.restoreAll();
      rmSync(poolDir, { recursive: true, force: true });
    }

    // 3. Late Tailscale boot recovery pushes `lan_proxy_config` to the runtime so an already-paired
    //    phone authenticates automatically after restart without clicking Pair on desktop; plus
    //    `challenge-expired` on GET /api/session and locked-vault 503 never clear `requestKey`.
    const bootDir = mkdtempSync(join(tmpdir(), "unswitch-ts-boot-push-"));
    const bootHost = "reboot-mac.tail1234.ts.net";
    const bootNotAfter = Date.now() + 60 * 86_400_000;
    const bootCert = issueTestDnsCert(ca, [bootHost], { notAfterMs: bootNotAfter });
    const bootProxySecret = randomBytes(32).toString("hex");
    let bootTailscaleUp = false;

    const bootMgr = new TailscaleHttpsManager({
      dataDir: bootDir,
      runtimePort: gate.PORT,
      httpsPort: 0,
      proxySecret: bootProxySecret,
      allowLoopbackForTest: true,
      bootRetryDelaysMs: [25, 40],
      findBinary: () => "/usr/bin/tailscale",
      runCli: async (_bin, args) => {
        if (!bootTailscaleUp) {
          return { code: 1, stdout: "", stderr: "tailscaled starting" };
        }
        if (args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { DNSName: `${bootHost}.`, TailscaleIPs: ["100.70.3.1"] },
              CertDomains: [bootHost],
            }),
            stderr: "",
          };
        }
        if (args[0] === "cert") {
          return { code: 0, stdout: `${bootCert.chainPem}\n${bootCert.keyPem}`, stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "" };
      },
    });

    // Seed a previously-cached cert so boot retry knows Tailscale was configured before restart.
    mkdirSync(join(bootDir, "broker-private"), { recursive: true });
    writeFileSync(
      join(bootDir, "broker-private", "tailscale-tls.json"),
      JSON.stringify({ hostname: bootHost, certPem: bootCert.chainPem, keyPem: bootCert.keyPem, notAfter: bootNotAfter }),
    );

    const bootHarness = startTestBroker({
      dataDir: bootDir,
      launcherSecret: randomBytes(32).toString("hex"),
      tailscale: bootMgr,
    });
    const pushedConfigs: Array<{ httpsPort: number; proxySecret: string; hostname: string } | null> = [];
    const unsubscribePush = bootHarness.client.onLanProxyConfig((cfg) => {
      pushedConfigs.push(cfg);
      gate.configureLanHttpsProxy(cfg);
    });

    const bootApp = createRuntimeApp();
    bootApp.get("/api/protected", (c) => c.json({ ok: true, isHttps: gate.resolveRequestOrigin(c).isHttps }));

    try {
      // Simulate runtime booting while Tailscale is still down: initial RPC returns null.
      gate.configureLanHttpsProxy(null);
      await bootMgr.tryStartOnBoot();
      const initialCfg = await bootHarness.client.call<{ httpsPort: number; proxySecret: string; hostname: string } | null>(
        "runtime.lanProxyConfig",
      );
      assert.equal(initialCfg, null);

      // Now Tailscale finishes starting in the background: boot retry starts the proxy and pushes config live!
      bootTailscaleUp = true;
      const waitDeadline = Date.now() + 3_000;
      while (!pushedConfigs.some((c) => c !== null) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const pushed = pushedConfigs.find((c) => c !== null);
      assert.ok(pushed, "broker must push lan_proxy_config to runtime automatically once Tailscale comes up");
      assert.equal(pushed.hostname, bootHost);
      const bootOrigin = `https://${bootHost}:${pushed.httpsPort}`;

      // Pair a remote session over the pushed origin and confirm GET /api/session returns 401 challenge-expired (not 200 ok:false).
      const token = bootHarness.broker.mintPairingToken();
      const redeem = await bootApp.request(`http://127.0.0.1:${gate.PORT}/api/session`, {
        method: "POST",
        headers: {
          host: `${bootHost}:${pushed.httpsPort}`,
          origin: bootOrigin,
          "content-type": "application/json",
          "x-unswitch-proxy-auth": pushed.proxySecret,
          "x-unswitch-https-host": `${bootHost}:${pushed.httpsPort}`,
        },
        body: JSON.stringify({ k: token }),
      });
      assert.equal(redeem.status, 200);
      const phoneCookie = (redeem.headers.get("set-cookie") ?? "").split(";")[0];
      const { requestKey: phoneKey } = (await redeem.json()) as { requestKey: string };

      // Sending an expired/unknown challenge to GET /api/session must yield 401 challenge-expired (never 200 { ok: false }).
      const staleChallenge = "f".repeat(64);
      const emptyDigest = sha256Hex("");
      const staleMac = hmacHex(
        sha256Hex(phoneKey),
        browserRequestText(staleChallenge, bootOrigin, "GET", "/api/session", emptyDigest),
      );
      const sessionExpiredRes = await bootApp.request(`http://127.0.0.1:${gate.PORT}/api/session`, {
        method: "GET",
        headers: {
          host: `${bootHost}:${pushed.httpsPort}`,
          origin: bootOrigin,
          cookie: phoneCookie,
          "x-unswitch-proxy-auth": pushed.proxySecret,
          "x-unswitch-https-host": `${bootHost}:${pushed.httpsPort}`,
          [REQUEST_KEY_HEADER]: `${staleChallenge}.${emptyDigest}.${staleMac}`,
        },
      });
      assert.equal(sessionExpiredRes.status, 401);
      assert.equal(((await sessionExpiredRes.json()) as { code?: string }).code, "challenge-expired");

      // And `isUnauthorizedError` in src/lib/api.ts must NEVER classify challenge-expired as a session revocation.
      const { ApiError, isUnauthorizedError } = await import("../src/lib/api.ts");
      assert.equal(isUnauthorizedError(new ApiError("expired", 401, "challenge-expired")), false);
      assert.equal(isUnauthorizedError(new ApiError("body invalid", 401, "body-invalid")), false);
      assert.equal(isUnauthorizedError(new ApiError("locked", 503, "vault-locked")), false);
      assert.equal(isUnauthorizedError(new ApiError("revoked", 401, "no-session")), true);

      // When vault is locked, /api/session/prove and GET /api/session must return 503 vault-locked (never 401 no-session).
      const lockedVault = new EncryptedVaultStore(mkdtempSync(join(bootDir, "locked-vault-")), {
        requireOsKeyring: true,
        driver: {
          backend: "macos-keychain",
          label: "Test Keychain",
          available: () => true,
          loadKey: () => ({ status: "error", detail: "Keychain locked" }),
          saveKey: () => false,
          deleteKey: () => {},
        },
      }).markBrokerOwned();
      assert.equal(lockedVault.locked, true);
      const lockedHarness = startTestBroker({
        dataDir: bootDir,
        vault: lockedVault,
        tailscale: bootMgr,
      });
      try {
        const proveLocked = await bootApp.request(`http://127.0.0.1:${gate.PORT}/api/session/prove`, {
          method: "POST",
          headers: {
            host: `${bootHost}:${pushed.httpsPort}`,
            origin: bootOrigin,
            cookie: phoneCookie,
            "content-type": "application/json",
            "x-unswitch-proxy-auth": pushed.proxySecret,
            "x-unswitch-https-host": `${bootHost}:${pushed.httpsPort}`,
          },
          body: JSON.stringify({ nonce: randomBytes(32).toString("hex"), version: 2 }),
        });
        assert.equal(proveLocked.status, 503);
        assert.equal(((await proveLocked.json()) as { code?: string }).code, "vault-locked");
      } finally {
        lockedHarness.close();
      }
    } finally {
      unsubscribePush();
      gate.configureLanHttpsProxy(tailscale.activeProxyConfig());
      await bootMgr.close();
      bootHarness.close();
      rmSync(bootDir, { recursive: true, force: true });
    }
  });
});

describe("pure TypeScript QR encoder (src/lib/qr.ts)", () => {
  // Independent ISO/IEC 18004 Version 1–10 Level M verifier (no shared internals with src/lib/qr.ts).
  const LEVEL_M_SPECS: Record<
    number,
    { total: number; ec: number; g1Blocks: number; g1Data: number; g2Blocks: number; g2Data: number; align: number[] }
  > = {
    1: { total: 26, ec: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0, align: [] },
    2: { total: 44, ec: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0, align: [6, 18] },
    3: { total: 70, ec: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0, align: [6, 22] },
    4: { total: 100, ec: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0, align: [6, 26] },
    5: { total: 134, ec: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0, align: [6, 30] },
    6: { total: 172, ec: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0, align: [6, 34] },
    7: { total: 196, ec: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0, align: [6, 22, 38] },
    8: { total: 242, ec: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39, align: [6, 24, 42] },
    9: { total: 292, ec: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37, align: [6, 26, 46] },
    10: { total: 346, ec: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44, align: [6, 28, 50] },
  };

  function bchRemainder(value: number, poly: number, polyDeg: number): number {
    let rem = value;
    for (let bit = 17; bit >= polyDeg; bit -= 1) {
      if ((rem >>> bit) & 1) rem ^= poly << (bit - polyDeg);
    }
    return rem;
  }

  function qrMaskBit(mask: number, r: number, c: number): boolean {
    if (mask === 0) return (r + c) % 2 === 0;
    if (mask === 1) return r % 2 === 0;
    if (mask === 2) return c % 3 === 0;
    if (mask === 3) return (r + c) % 3 === 0;
    if (mask === 4) return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    if (mask === 5) return ((r * c) % 2) + ((r * c) % 3) === 0;
    if (mask === 6) return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }

  function verifyAndDecodeQr(matrix: boolean[][]): { version: number; mask: number; text: string } {
    const n = matrix.length;
    const version = (n - 17) / 4;
    const spec = LEVEL_M_SPECS[version];
    assert.ok(spec, `unexpected QR version ${version}`);

    // Top-left and split format info copies (ISO/IEC 18004 Figure 25)
    let fmtTopLeft = 0;
    for (let i = 0; i < 15; i += 1) {
      const bit =
        i < 6
          ? matrix[i][8]
          : i === 6
            ? matrix[7][8]
            : i === 7
              ? matrix[8][8]
              : i === 8
                ? matrix[8][7]
                : matrix[8][14 - i];
      if (bit) fmtTopLeft |= 1 << i;
    }
    let fmtSplit = 0;
    for (let i = 0; i < 15; i += 1) {
      const bit = i < 8 ? matrix[8][n - 1 - i] : matrix[n - 15 + i][8];
      if (bit) fmtSplit |= 1 << i;
    }
    assert.equal(fmtTopLeft, fmtSplit, "format info copies must match");

    const unmaskedFmt = fmtTopLeft ^ 0x5412;
    assert.equal(bchRemainder(unmaskedFmt, 0b10100110111, 10), 0, "BCH(15,5) format check must pass");
    assert.equal((unmaskedFmt >>> 13) & 0b11, 0b00, "EC level must be M (0b00)");
    const mask = (unmaskedFmt >>> 10) & 0b111;

    if (version >= 7) {
      let verBL = 0;
      let verTR = 0;
      for (let i = 0; i < 18; i += 1) {
        const a = Math.floor(i / 3);
        const b = n - 11 + (i % 3);
        if (matrix[b][a]) verBL |= 1 << i;
        if (matrix[a][b]) verTR |= 1 << i;
      }
      assert.equal(verBL, verTR, "version info blocks must match");
      assert.equal(bchRemainder(verBL, 0b1111100100101, 12), 0, "BCH(18,6) version check must pass");
      assert.equal(verBL >>> 12, version);
    }

    // Build independent function-pattern mask
    const fn = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
    for (const [r0, c0] of [
      [0, 0],
      [0, n - 7],
      [n - 7, 0],
    ] as const) {
      for (let dr = -1; dr <= 7; dr += 1) {
        for (let dc = -1; dc <= 7; dc += 1) {
          if (r0 + dr >= 0 && r0 + dr < n && c0 + dc >= 0 && c0 + dc < n) {
            fn[r0 + dr][c0 + dc] = true;
          }
        }
      }
    }
    for (let i = 8; i <= n - 9; i += 1) {
      fn[6][i] = true;
      fn[i][6] = true;
    }
    for (const r of spec.align) {
      for (const c of spec.align) {
        if ((r < 9 && c < 9) || (r < 9 && c > n - 10) || (r > n - 10 && c < 9)) continue;
        for (let dr = -2; dr <= 2; dr += 1) {
          for (let dc = -2; dc <= 2; dc += 1) fn[r + dr][c + dc] = true;
        }
      }
    }
    fn[4 * version + 9][8] = true;
    for (let i = 0; i <= 8; i += 1) {
      fn[8][i] = true;
      fn[i][8] = true;
    }
    for (let i = n - 8; i < n; i += 1) fn[8][i] = true;
    for (let i = n - 7; i < n; i += 1) fn[i][8] = true;
    if (version >= 7) {
      for (let i = 0; i < 6; i += 1) {
        for (let j = n - 11; j <= n - 9; j += 1) {
          fn[j][i] = true;
          fn[i][j] = true;
        }
      }
    }

    // Extract zigzag bits + unmask
    const bits: number[] = [];
    let upward = true;
    for (let right = n - 1; right >= 1; right -= 2) {
      if (right === 6) right -= 1;
      for (let step = 0; step < n; step += 1) {
        const r = upward ? n - 1 - step : step;
        for (let dx = 0; dx < 2; dx += 1) {
          const c = right - dx;
          if (fn[r][c]) continue;
          const val = matrix[r][c] !== qrMaskBit(mask, r, c) ? 1 : 0;
          bits.push(val);
        }
      }
      upward = !upward;
    }

    const totalBits = spec.total * 8;
    assert.ok(bits.length >= totalBits);
    for (let i = totalBits; i < bits.length; i += 1) {
      assert.equal(bits[i], 0, "remainder bits must be 0");
    }

    const cw = new Uint8Array(spec.total);
    for (let i = 0; i < spec.total; i += 1) {
      let byte = 0;
      for (let b = 0; b < 8; b += 1) byte = (byte << 1) | bits[i * 8 + b];
      cw[i] = byte;
    }

    // De-interleave blocks
    const numBlocks = spec.g1Blocks + spec.g2Blocks;
    const dataBlocks: number[][] = Array.from({ length: numBlocks }, () => []);
    const ecBlocks: number[][] = Array.from({ length: numBlocks }, () => []);
    const blockSizes = [
      ...Array<number>(spec.g1Blocks).fill(spec.g1Data),
      ...Array<number>(spec.g2Blocks).fill(spec.g2Data),
    ];
    let pos = 0;
    const maxData = Math.max(spec.g1Data, spec.g2Data);
    for (let col = 0; col < maxData; col += 1) {
      for (let b = 0; b < numBlocks; b += 1) {
        if (col < blockSizes[b]) dataBlocks[b].push(cw[pos++]);
      }
    }
    for (let col = 0; col < spec.ec; col += 1) {
      for (let b = 0; b < numBlocks; b += 1) ecBlocks[b].push(cw[pos++]);
    }
    assert.equal(pos, spec.total);

    // Independent GF(256) Reed-Solomon syndrome verification at alpha^0 .. alpha^(ec-1)
    const exp = new Uint8Array(512);
    const log = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 255; i += 1) {
      exp[i] = x;
      log[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i += 1) exp[i] = exp[i - 255];
    const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : exp[log[a] + log[b]]);

    for (let b = 0; b < numBlocks; b += 1) {
      const fullBlock = [...dataBlocks[b], ...ecBlocks[b]];
      for (let rootIdx = 0; rootIdx < spec.ec; rootIdx += 1) {
        const z = exp[rootIdx];
        let acc = 0;
        for (const coef of fullBlock) {
          acc = gfMul(acc, z) ^ coef;
        }
        assert.equal(acc, 0, `RS syndrome mismatch at block ${b}, root ${rootIdx}`);
      }
    }

    // Reassemble data bitstream and decode Byte mode
    const stream = dataBlocks.flat();
    const readBits = (offset: number, len: number) => {
      let v = 0;
      for (let i = 0; i < len; i += 1) {
        const bit = (stream[(offset + i) >> 3] >>> (7 - ((offset + i) & 7))) & 1;
        v = (v << 1) | bit;
      }
      return v;
    };
    assert.equal(readBits(0, 4), 0b0100, "mode indicator must be Byte (0100)");
    const ccLen = version >= 10 ? 16 : 8;
    const byteCount = readBits(4, ccLen);
    const raw = new Uint8Array(byteCount);
    for (let i = 0; i < byteCount; i += 1) {
      raw[i] = readBits(4 + ccLen + i * 8, 8);
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    return { version, mask, text };
  }

  it("encodes Versions 1–10 with valid ISO/IEC 18004 format/version BCH, RS syndromes, and SVG roundtrip", () => {
    const samples = [
      { payload: "https://a.ts.n", expectedVersion: 1 }, // 14 bytes -> Version 1 (0 alignments)
      { payload: "https://t.ts.net", expectedVersion: 2 }, // 16 bytes -> Version 2 (v1 max 14)
      { payload: `https://my-mac.tail1234.ts.net:8788/#k=${"a".repeat(64)}`, expectedVersion: 6 },
      { payload: `https://my-mac.tail1234.ts.net:8788/#k=${"c".repeat(78)}`, expectedVersion: 7 }, // version >= 7 BCH + 6 alignments
      { payload: `https://${"m".repeat(55)}.${"t".repeat(55)}.ts.net:65535/#k=${"d".repeat(64)}`, expectedVersion: 10 }, // 16-bit byte count
    ];

    for (const { payload, expectedVersion } of samples) {
      const matrix = encodeQrMatrix(payload);
      const n = matrix.length;
      const version = (n - 17) / 4;
      assert.equal(version, expectedVersion, `expected Version ${expectedVersion} for ${payload.length} bytes`);

      // Finder corners + dark module + timing pattern
      for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]] as const) {
        assert.equal(matrix[r0][c0], true);
        assert.equal(matrix[r0 + 3][c0 + 3], true);
        assert.equal(matrix[r0 + 1][c0 + 1], false);
      }
      assert.equal(matrix[4 * version + 9][8], true);
      for (let c = 8; c <= n - 9; c += 1) {
        assert.equal(matrix[6][c], c % 2 === 0);
      }

      const decoded = verifyAndDecodeQr(matrix);
      assert.equal(decoded.version, version);
      assert.equal(decoded.text, payload);

      const svg = qrToSvgPath(matrix);
      assert.equal(svg.viewBox, `0 0 ${n + 8} ${n + 8}`);
      assert.ok(svg.path.startsWith("M") && svg.path.includes("h") && svg.path.endsWith("z"));
    }

    assert.throws(() => encodeQrMatrix("x".repeat(220)), /exceeds/);
  });
});
