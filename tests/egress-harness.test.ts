// Harness 1: Fail-closed broker egress, SDK origin pinning, TLS hostname mismatch in http-worker,
// mail relay, local completion bridge, SSRF non-canonical IPv4 literals, and broker/runtime installedApps drift.
// Covers: F34, F54, F90 (local-completion), F92, F154, F192, F290, F326.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import dns from "node:dns/promises";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { describe, it } from "node:test";
import { installBrokerEgress, SDK_PROVIDER_ORIGINS } from "../server/broker/main.ts";
import { _setProviderPolicyForTest, checkProviderPolicy, dispatchPublic, isolatedFetch } from "../server/egress/dispatch.ts";
import { attachLocalCompletion } from "../server/egress/local-completion.ts";
import { withProviderAuthority } from "../server/broker/provider-authority.ts";
import { once } from "node:events";
import { mailConnection } from "../server/egress/mail.ts";
import { assertSafePublicUrlWithPin } from "../server/security/ssrf.ts";
import { encodeJsonLine } from "../server/workers/framing.mjs";
import { startTestBroker } from "./helpers/broker-harness.ts";

process.env.NODE_ENV = "test";

function canRunLiveSandbox(): boolean {
  if (process.platform === "darwin") {
    const probe = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" });
    return probe.status === 0;
  }
  if (process.platform === "linux") {
    const probe = spawnSync("/usr/bin/bwrap", ["--unshare-all", "--ro-bind", "/", "/", "/bin/true"], { stdio: "ignore" });
    return probe.status === 0;
  }
  return false;
}

describe("Harness 1: Broker egress, TLS worker, mail relay & local completion", () => {
  it("F34/F92/F154: checkProviderPolicy & isolatedFetch fail closed without policy; installBrokerEgress enforces SDK origins and broker Web Policy denies", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-egress-h1-"));
    const prevFetch = globalThis.fetch;
    const prevPolicy = _setProviderPolicyForTest(undefined);
    t.after(() => {
      globalThis.fetch = prevFetch;
      _setProviderPolicyForTest(prevPolicy);
      rmSync(dir, { recursive: true, force: true });
    });

    // 1. Fail closed when no provider policy is installed.
    assert.throws(
      () => checkProviderPolicy(new URL("https://api.openai.com/v1/models"), "GET"),
      /Web policy is unavailable/i,
    );
    const bare = isolatedFetch(dir, { authorize: () => {} });
    await assert.rejects(() => bare("https://api.openai.com/v1/models"), /Web policy is unavailable/i);

    // 2. Install broker egress against a mock broker policy checker.
    const deniedOrigins = new Set(["https://generativelanguage.googleapis.com"]);
    const seenAuth: string[] = [];
    const bound = installBrokerEgress(dir, {
      authorizeProvider: (url, method) => {
        seenAuth.push(`${method} ${url.origin}`);
        if (deniedOrigins.has(url.origin)) {
          throw new Error("Blocked by Web Policies deny rule.");
        }
      },
    });
    assert.equal(globalThis.fetch, bound);
    assert.ok(SDK_PROVIDER_ORIGINS.has("https://generativelanguage.googleapis.com"));
    assert.ok(SDK_PROVIDER_ORIGINS.has("https://api.anthropic.com"));
    assert.ok(SDK_PROVIDER_ORIGINS.has("https://api.mistral.ai"));
    assert.ok(SDK_PROVIDER_ORIGINS.has("https://api.trustedrouter.com"));

    // 3. Origin outside SDK_PROVIDER_ORIGINS is rejected immediately.
    await assert.rejects(
      () => globalThis.fetch("https://evil.example/v1/exfil"),
      /Unknown model provider destination/i,
    );
    assert.equal(seenAuth.length, 0);

    // 4. Origin inside SDK_PROVIDER_ORIGINS is checked against broker Web Policy deny rules.
    await assert.rejects(
      () => globalThis.fetch("https://generativelanguage.googleapis.com/v1beta/models"),
      /Blocked by Web Policies deny rule/i,
    );
    assert.deepEqual(seenAuth, ["GET https://generativelanguage.googleapis.com"]);
  });

  it("F290: startTestBroker fails closed without a mock fetch and supports providerFetch: null to exercise broker isolatedFetch", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-egress-f290-"));
    const harness = startTestBroker({ dataDir: dir });
    t.after(() => {
      harness.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Default harness without a mock rejects unconfined network attempts instead of falling through to globalThis.fetch.
    await assert.rejects(
      () =>
        harness.client.call("http.elevenlabs", {
          path: "/voices",
          method: "GET",
          apiKeyOverride: "sk-test-elevenlabs-key",
        }),
      /Unexpected network fetch in test broker/i,
    );

    // Opting out with providerFetch: null exercises real isolatedFetch + assertSafeICloudUrl backstop.
    const dir2 = mkdtempSync(join(tmpdir(), "unswitch-egress-f290-real-"));
    const realHarness = startTestBroker({ dataDir: dir2, providerFetch: null });
    t.after(() => {
      realHarness.close();
      rmSync(dir2, { recursive: true, force: true });
    });
    await assert.rejects(
      () =>
        realHarness.client.call("direct.caldavOp", {
          verifyCredentials: { email: "u@icloud.com", password: "app-password" },
          url: "https://attacker.example/calendars/",
          method: "PROPFIND",
        }),
      /iCloud|allowlisted|origin|refused/i,
    );
  });

  it("F92: assertSafePublicUrlWithPin blocks decimal, octal, hex, and short-form IPv4 loopback/private literals", async () => {
    const hostileUrls = [
      "http://2130706433/",       // decimal 127.0.0.1
      "http://0177.0.0.1/",       // octal 127.0.0.1
      "http://0x7f000001/",       // hex 127.0.0.1
      "http://0x7f.0.0.1/",       // dotted hex 127.0.0.1
      "http://127.1/",            // short-form 127.0.0.1
      "http://169.254.169.254/",  // link-local metadata
      "http://2852039166/",       // decimal 169.254.169.254
      "http://0xa9fea9fe/",       // hex 169.254.169.254
      "http://10.0.0.1/",         // RFC1918
      "http://012.0.0.1/",        // octal 10.0.0.1
      "http://[::ffff:127.0.0.1]/",
      "http://[64:ff9b::7f00:1]/",
    ];
    for (const url of hostileUrls) {
      await assert.rejects(() => assertSafePublicUrlWithPin(url), /private|loopback|local|address|blocked|refused|disallowed/i, `expected SSRF refusal for ${url}`);
    }
  });

  it("F92: http-worker.mjs rejects TLS certificate hostname mismatch on a live loopback HTTPS server", async (t) => {
    if (!canRunLiveSandbox()) {
      if (process.env.CI && ["darwin", "linux"].includes(process.platform)) {
        assert.fail("Live sandbox must be available on macOS/Linux CI");
      }
      t.skip("Requires live macOS Seatbelt or Linux bubblewrap");
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "unswitch-tls-mismatch-"));
    const keyPath = join(dir, "key.pem");
    const certPath = join(dir, "cert.pem");
    execFileSync(
      "/usr/bin/openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=wrong-host.example"],
      { stdio: "ignore" },
    );
    const server = https.createServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (_req, res) => {
      res.writeHead(200);
      res.end("secret");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const prevPolicy = _setProviderPolicyForTest(() => {});
    t.after(async () => {
      _setProviderPolicyForTest(prevPolicy);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    });

    let authorized = 0;
    const fetcher = isolatedFetch(dir, { authorize: () => { authorized++; }, loopback: true, timeoutMs: 10_000 });
    await assert.rejects(
      () => fetcher(`https://127.0.0.1:${port}/hello`),
      { message: "The TLS connection could not be established." },
    );
    assert.equal(authorized, 2, "a failed handshake must never request release of the HTTP payload");
  });

  it("F54/F92: mailConnection enforces proton/remote loopback symmetry, Web Policy denies, relays bytes via mail-relay.mjs, and releases worker slots on close and abort", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "unswitch-mail-relay-"));
    let denyHost = false;
    const prevPolicy = _setProviderPolicyForTest((url) => {
      if (denyHost && url.hostname === "imap.mail.me.com") throw new Error("Denied by Web Policy.");
    });
    t.after(() => {
      _setProviderPolicyForTest(prevPolicy);
      rmSync(dir, { recursive: true, force: true });
    });

    // 1. Proton requires loopback; non-proton refuses loopback.
    const read = { protocol: "imap", operation: "read" } as const;
    await assert.rejects(() => mailConnection(dir, "proton-mail", "imap.mail.me.com", 993, undefined, read), /Unexpected mail endpoint/);
    await assert.rejects(() => mailConnection(dir, "icloud-mail", "127.0.0.1", 1143, undefined, read), /Unexpected mail endpoint/);
    await assert.rejects(() => mailConnection(dir, "yahoo-mail", "::1", 993, undefined, read), /Unexpected mail endpoint/);

    // 2. Web Policy deny rule blocks mailConnection before DNS/socket.
    denyHost = true;
    await assert.rejects(() => mailConnection(dir, "icloud-mail", "imap.mail.me.com", 993, undefined, read), /Denied by Web Policy/);
    denyHost = false;

    if (!canRunLiveSandbox()) {
      if (process.env.CI && ["darwin", "linux"].includes(process.platform)) {
        assert.fail("Live sandbox must be available on macOS/Linux CI");
      }
      t.skip("Requires live macOS Seatbelt or Linux bubblewrap for mail-relay.mjs");
      return;
    }

    // 3. Spin up a loopback TCP echo server and relay bytes through the real OS-confined mail-relay.mjs worker.
    const observed: string[] = [];
    const server = net.createServer((sock) => {
      sock.on("error", () => {});
      sock.write("* OK IMAP4rev1 Ready\r\n");
      sock.on("data", (chunk) => { observed.push(chunk.toString()); sock.write(chunk); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    // Exercise sequential connections and cancellation to check that relay slots are released.
    const stream = await mailConnection(dir, "proton-mail", "127.0.0.1", port, undefined, read);
    const greeting = await new Promise<string>((resolve, reject) => {
      stream.once("data", (d) => resolve(d.toString("utf8")));
      stream.once("error", reject);
    });
    assert.match(greeting, /\* OK IMAP4rev1 Ready/);
    const echoed = await new Promise<string>((resolve, reject) => {
      stream.once("data", (d) => resolve(d.toString("utf8")));
      stream.once("error", reject);
      stream.write("A001 NOOP\r\n");
    });
    assert.equal(echoed, "A001 NOOP\r\n");
    stream.destroy();

    let stops = 0;
    for (const channel of [read, { protocol: "imap", operation: "draft" }, { protocol: "smtp", onStop: () => { stops++; } }] as const) {
      let allowed = true;
      const guarded = await withProviderAuthority(async () => {
        if (!allowed) throw new Error("Mail access was withdrawn.");
      }, () => mailConnection(dir, "proton-mail", "127.0.0.1", port, undefined, channel));
      await once(guarded, "data");
      const before = observed.length;
      const good = once(guarded, "data");
      guarded.write("first authorized write");
      await good;
      allowed = false;
      const stopped = once(guarded, "close");
      guarded.write("withdrawn write");
      await stopped;
      assert.deepEqual(observed.slice(before), ["first authorized write"]);
    }
    assert.equal(stops, 1, "a send learns that the app itself stopped it");

    // Abort path also releases worker cleanly.
    const ac = new AbortController();
    const s2 = await mailConnection(dir, "proton-mail", "127.0.0.1", port, ac.signal, read);
    const closed = new Promise<void>((resolve) => s2.once("close", resolve));
    ac.abort();
    await closed;

    // Verify direct-accounts.ts wires mailReader (ImapFlow transport) and mailConnection (nodemailer connection).
    const directAccountsSrc = readFileSync(join(process.cwd(), "server/broker/direct-accounts.ts"), "utf8");
    assert.match(directAccountsSrc, /mailReader\(/, "direct-accounts.ts must use relayed mailReader for IMAP");
    assert.match(
      directAccountsSrc,
      /connection = await mailConnection\([\s\S]{0,500}nodemailer\.createTransport\(\{\s*\.\.\.options,\s*connection\s*\}\)/,
      "direct-accounts.ts must pass relayed connection to nodemailer",
    );
    const mailSrc = readFileSync(join(process.cwd(), "server/egress/mail.ts"), "utf8");
    assert.match(mailSrc, /new ImapFlow\(\{\s*\.\.\.options,\s*transport:\s*\{/, "mailReader must pass relayed transport to ImapFlow");
  });

  it("tries the next address when the first one does not answer", { timeout: 20_000 }, async (t) => {
    if (!canRunLiveSandbox()) {
      if (process.env.CI && ["darwin", "linux"].includes(process.platform)) {
        assert.fail("Live sandbox must be available on macOS/Linux CI");
      }
      t.skip("Requires live macOS Seatbelt or Linux bubblewrap");
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "unswitch-next-address-"));
    const prevPolicy = _setProviderPolicyForTest(() => {});
    const web = http.createServer((req, res) => { res.end(`${req.method} answered`); });
    const mail = net.createServer((sock) => { sock.on("error", () => {}); sock.write("* OK ready\r\n"); });
    for (const server of [web, mail]) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    }
    const loopback = (server: net.Server) => ({ host: "127.0.0.1", port: (server.address() as net.AddressInfo).port });
    const lookup = t.mock.method(dns, "lookup", async () =>
      ["2606:2800:220:1::1", "2606:2800:220:1::2", "93.184.216.34"].map((address) => ({ address, family: net.isIP(address) })));
    syncBuiltinESMExports();
    // Only numeric destinations are mapped to loopback. The IPv6 route swallows every attempt.
    const open = net.createConnection;
    const tried: string[] = [];
    t.mock.method(net, "createConnection", (dest: net.TcpNetConnectOpts) => {
      tried.push(`${dest.host} ${dest.port}`);
      return net.isIP(dest.host!) === 6 ? new net.Socket() : open(loopback(dest.port === 80 ? web : mail));
    });
    const timeout = AbortSignal.timeout;
    // Shorten the wait for one address. The limits for a whole request stay as they are.
    t.mock.method(AbortSignal, "timeout", (ms: number) => timeout.call(AbortSignal, ms < 10_000 ? 50 : ms));
    t.after(() => {
      lookup.mock.restore();
      syncBuiltinESMExports();
      _setProviderPolicyForTest(prevPolicy);
      web.close();
      mail.close();
      rmSync(dir, { recursive: true, force: true });
    });

    let authorized = 0;
    const reply = await dispatchPublic(dir, { url: "http://site.example.test/form", method: "POST", headers: {}, body: "a=1" },
      new AbortController().signal, () => { authorized++; });
    assert.equal(reply.status, 200);
    assert.equal(Buffer.from(reply.bodyBase64, "base64").toString(), "POST answered");
    assert.deepEqual(tried.splice(0), ["2606:2800:220:1::1 80", "93.184.216.34 80"]);
    assert.equal(authorized, 3, "the request is checked again before it is sent");

    const inbox = await mailConnection(dir, "icloud-mail", "imap.mail.me.com", 993, undefined, { protocol: "imap", operation: "read" });
    const [greeting] = await once(inbox, "data");
    assert.equal(String(greeting), "* OK ready\r\n");
    inbox.destroy();
    assert.deepEqual(tried, ["2606:2800:220:1::1 993", "93.184.216.34 993"]);
  });

  it("F192/F90: attachLocalCompletion enforces revision invalidation, redirect refusal, busy teardown, and oversized frame/reply rejection", async (t) => {
    if (!canRunLiveSandbox()) {
      if (process.env.CI && ["darwin", "linux"].includes(process.platform)) {
        assert.fail("Live sandbox must be available on macOS/Linux CI");
      }
      t.skip("Requires live macOS Seatbelt or Linux bubblewrap for isolatedFetch");
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "unswitch-local-comp-"));
    const prevPolicy = _setProviderPolicyForTest(() => {});
    let releaseSlow: (() => void) | null = null;
    const server = http.createServer((req, res) => {
      if (req.url === "/ok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ text: "world!" }] }));
      } else if (req.url === "/redirect") {
        res.writeHead(302, { location: "http://127.0.0.1:9999/evil" });
        res.end();
      } else if (req.url === "/huge") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ text: "x".repeat(70_000) }] }));
      } else if (req.url === "/slow") {
        const p = new Promise<void>((resolve) => {
          releaseSlow = resolve;
        });
        void p.then(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ text: "late" }] }));
        });
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    t.after(async () => {
      releaseSlow?.();
      _setProviderPolicyForTest(prevPolicy);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    });

    const roundTrip = async (pathName: string, current: () => boolean) => {
      const [brokerEnd, observerEnd] = duplexPair();
      attachLocalCompletion(brokerEnd, dir, `http://127.0.0.1:${port}${pathName}`, current);
      const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
        let buf = "";
        observerEnd.on("data", (c) => {
          buf += c.toString("utf8");
          if (buf.includes("\n")) resolve(JSON.parse(buf.split("\n")[0]));
        });
        observerEnd.once("error", reject);
      });
      observerEnd.write(encodeJsonLine({ id: 7, prompt: "hello ", model: "qwen" }));
      const res = await reply;
      observerEnd.destroy();
      brokerEnd.destroy();
      return res;
    };

    // 1. Valid local completion returns suggestion.
    const ok = await roundTrip("/ok", () => true);
    assert.equal(ok.id, 7);
    assert.equal(ok.text, "world!");

    // 2. 3xx redirect is refused (no suggestion returned).
    const redir = await roundTrip("/redirect", () => true);
    assert.equal(redir.text, undefined);

    // 3. Oversized server reply (>65_536 B) is rejected.
    const huge = await roundTrip("/huge", () => true);
    assert.equal(huge.text, undefined);

    // 4. Stale enrollment (`isCurrent() === false`) returns no suggestion.
    const stale = await roundTrip("/ok", () => false);
    assert.equal(stale.text, undefined);

    // 5. Second frame arriving while busy destroys the broker channel.
    {
      const [brokerEnd, observerEnd] = duplexPair();
      attachLocalCompletion(brokerEnd, dir, `http://127.0.0.1:${port}/slow`, () => true);
      const destroyed = new Promise<void>((resolve) => brokerEnd.once("close", resolve));
      observerEnd.write(encodeJsonLine({ id: 1, prompt: "a", model: "m" }));
      observerEnd.write(encodeJsonLine({ id: 2, prompt: "b", model: "m" }));
      await destroyed;
      (releaseSlow as unknown as (() => void) | null)?.();
      observerEnd.destroy();
    }

    // 6. Oversized incoming frame (>32_768 B) destroys the broker channel.
    {
      const [brokerEnd, observerEnd] = duplexPair();
      attachLocalCompletion(brokerEnd, dir, `http://127.0.0.1:${port}/ok`, () => true);
      const destroyed = new Promise<void>((resolve) => brokerEnd.once("close", resolve));
      observerEnd.write(encodeJsonLine({ id: 3, prompt: "p".repeat(40_000), model: "m" }));
      await destroyed;
      observerEnd.destroy();
    }
  });

  it("F326: broker rejects connector-policy edits for apps not enrolled through the broker's installedApps set", async (t) => {
    const { Hono } = await import("hono");
    const { PORT, sameOriginOnly, sessionOnly } = await import("../server/security/gate.ts");
    const { sessionRoutes } = await import("../server/routes/session.ts");
    const { connectionRoutes } = await import("../server/routes/connections.ts");
    const { pairTestBrowser } = await import("./helpers/signed-request.ts");
    const { connectorWebTargets } = await import("../shared/web-policy.ts");
    const dir = mkdtempSync(join(tmpdir(), "unswitch-installed-drift-"));
    const harness = startTestBroker({ dataDir: dir });
    t.after(() => {
      harness.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const app = new Hono();
    app.use("/api/*", sameOriginOnly);
    app.use("/api/*", sessionOnly);
    app.route("/api", sessionRoutes);
    app.route("/api", connectionRoutes);
    const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, harness.broker.mintPairingToken());

    // Broker initializes web policy with an empty installedApps set (even if runtime claims gmail is installed).
    await harness.client.call("web.initialize", { apps: [] });
    const res = await browser.request("/api/connections/built-in/web_fetch/policies", {
      method: "PATCH",
      body: JSON.stringify({ app: "gmail", target: connectorWebTargets.gmail[0], remove: true }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error?: string };
    assert.match(body.error ?? "", /Unknown connector policy/i);
  });
});
