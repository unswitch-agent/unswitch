import assert from "node:assert/strict";
import { once } from "node:events";
import { createSecureServer } from "node:http2";
import { createServer } from "node:https";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { createServer as createTlsServer } from "node:tls";
import { fileURLToPath } from "node:url";
import { connectAny } from "../server/egress/dispatch.ts";
import { detectProcessSandboxEngine, spawnWrapped, wrapEgressWorkerCommand } from "../server/security/process-sandbox.ts";
import { createTestTlsCa, issueTestDnsCert, type TestTlsCa } from "./helpers/test-tls.ts";

const isolated = {
  timeout: 20_000,
  skip: detectProcessSandboxEngine() === "none" && "Requires Seatbelt or bubblewrap",
};

test("isolated browser retry negotiates HTTP/2 after a TLS HTTP/1 reset and waits for request release", isolated, async t => {
  const host = "redirect.example.test";
  const invite = "/invitation?source=fixture%2Bvalue";
  const location = "/form#/questions";
  const cookies = ["first=1; Path=/; Secure", "second=2; Path=/; Secure; HttpOnly"];
  const document = "<title>Fixture questionnaire</title>";
  const ca = createTestTlsCa();
  const cert = issueTestDnsCert(ca, [host]);
  const requests: string[] = [];
  const server = createSecureServer({ allowHTTP1: true, key: cert.keyPem, cert: cert.certPem }, (req, res) => {
    requests.push(`${req.httpVersionMajor} ${req.method} ${req.headers[":authority"] ?? req.headers.host}${req.url}`);
    if (req.httpVersionMajor === 1) {
      req.socket.destroy();
      return;
    }
    if (req.url === invite) {
      res.writeHead(302, { location, "set-cookie": cookies });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(document);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const run = tlsWorker(t, host, address.port, ca);

  const reset = await run(invite);
  assert.equal(reset.code, 34, reset.errors);
  assert.equal(reset.status, undefined);
  for (const denied of [await run(undefined, { retry: true }), await run(invite, { retry: true, method: "POST" })]) {
    assert.equal(denied.code, 20, denied.errors);
    assert.equal(denied.status, undefined);
  }
  assert.deepEqual(requests, [`1 GET ${host}${invite}`]);

  const redirect = await run(invite, { retry: true });
  assert.equal(redirect.code, 0, redirect.errors);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), location);
  assert.deepEqual(redirect.headers.getSetCookie(), cookies);
  assert.equal(redirect.body, "");
  assert.deepEqual(requests, [`1 GET ${host}${invite}`, `2 GET ${host}${invite}`]);

  const result = await run("/form", { retry: true });
  assert.equal(result.code, 0, result.errors);
  assert.equal(result.status, 200);
  assert.equal(result.body, document);
  assert.deepEqual(requests, [`1 GET ${host}${invite}`, `2 GET ${host}${invite}`, `2 GET ${host}/form`]);
});

test("isolated TLS HTTP/1.1 reads finish after the last body bytes", isolated, async t => {
  const host = "events.example.test";
  const page = "<main>Fixture event</main>";
  const large = page.repeat(8192);
  const buffered = large.slice(0, 160 * 1024);
  const ca = createTestTlsCa();
  const cert = issueTestDnsCert(ca, [host]);
  const server = createServer({ key: cert.keyPem, cert: cert.certPem }, async (req, res) => {
    res.setHeader("connection", "close");
    if (req.url === "/chunked" || req.url === "/buffered") {
      const body = req.url === "/buffered" ? buffered : large;
      res.write(body.slice(0, 32768));
      res.end(body.slice(32768));
    } else if (req.url === "/provider") {
      res.end(JSON.stringify({ method: req.method, payload: await text(req) }));
    } else {
      res.setHeader("content-length", page.length + (req.url === "/truncated" ? 5 : 0));
      res.end(page);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const run = tlsWorker(t, host, address.port, ca);

  await t.test("public GET with Content-Length and Connection: close", async () => {
    const result = await run("/page", { complete: false });
    assert.equal(result.code, 0, result.errors);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("content-length"), String(page.length));
    assert.equal(result.body, page);
  });
  await t.test("chunked response spanning multiple TLS records and stdout buffers", async () => {
    const result = await run("/chunked", { limit: large.length });
    assert.equal(result.code, 0, result.errors);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("transfer-encoding"), "chunked");
    assert.equal(result.body, large);
  });
  await t.test("a clean TLS close cannot discard bytes queued behind a slow reader", async () => {
    // Fill stdout and the HTTP response buffers, leaving the tail in the TLS bridge.
    // Resume on the next turn after close so the worker cannot race ahead of the peer.
    const slowReader = tlsWorker(t, host, address.port, ca, `
      import tls from "node:tls";
      const connect = tls.connect;
      tls.connect = (...args) => {
        const socket = connect(...args);
        process.stdout.cork();
        socket.once("close", () => setImmediate(() => process.stdout.uncork()));
        return socket;
      };
    `);
    const result = await slowReader("/buffered", { limit: buffered.length });
    assert.equal(result.code, 0, result.errors);
    assert.equal(result.body, buffered);
  });
  await t.test("web_fetch can stop at its byte cap without accepting extra data", async () => {
    const limit = 65_537;
    const result = await run("/chunked", { limit, complete: false });
    assert.equal(result.code, 0, result.errors);
    assert.equal(result.status, 200);
    assert.equal(result.body, large.slice(0, limit));
  });
  await t.test("browser retry can negotiate HTTP/1.1 without HTTP/2 support", async () => {
    const result = await run("/page", { retry: true });
    assert.equal(result.code, 0, result.errors);
    assert.equal(result.status, 200);
    assert.equal(result.body, page);
  });
  await t.test("provider POST returns a complete response", async () => {
    const body = JSON.stringify({ operation: "fixture" });
    const result = await run("/provider", { method: "POST", body });
    assert.equal(result.code, 0, result.errors);
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.body), { method: "POST", payload: body });
  });
  await t.test("a premature close after headers still fails", async () => {
    const result = await run("/truncated");
    assert.equal(result.status, 200);
    // Stage 5 is a controlled failure while streaming the response, not a worker crash.
    assert.ok(result.code && result.code >= 60 && result.code < 70, result.errors);
  });
});

test("an answer sent before the whole upload was read is delivered", isolated, async t => {
  const host = "uploads.example.test";
  const refusal = "The file is too large.";
  const ca = createTestTlsCa();
  const cert = issueTestDnsCert(ca, [host]);
  const server = createTlsServer({ key: cert.keyPem, cert: cert.certPem }, socket => {
    socket.on("error", () => {}); // The upload is still arriving when this side closes.
    socket.once("data", () => {
      socket.pause();
      socket.write(`HTTP/1.1 413 Content Too Large\r\nContent-Length: ${refusal.length}\r\nConnection: close\r\n\r\n${refusal}`,
        () => setTimeout(() => socket.destroy(), 250));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  // A slow computer, on which sending all of it takes far longer than this side waits before it closes.
  const run = tlsWorker(t, host, address.port, ca, `
    import { TLSSocket } from "node:tls";
    const { write } = TLSSocket.prototype;
    TLSSocket.prototype.write = function (chunk, ...rest) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, chunk.length / 32_768);
      return write.call(this, chunk, ...rest);
    };
  `);
  const bodyBase64 = Buffer.alloc(24 * 1024 * 1024, "u").toString("base64");
  for (let upload = 1; upload <= 3; upload++) {
    const result = await run("/upload", { method: "POST", bodyBase64 });
    assert.deepEqual([result.code, result.status, result.body], [0, 413, refusal], `Upload ${upload}: ${result.errors}`);
  }
});

function tlsWorker(t: TestContext, host: string, port: number, ca: TestTlsCa, preload = "") {
  const origin = "https://" + host;
  // Only this test worker trusts the ephemeral CA. It still verifies the real
  // certificate chain and DNS name on the broker's inherited loopback socket.
  const setup = `import { setDefaultCACertificates } from "node:tls"; setDefaultCACertificates([${JSON.stringify(ca.caCertPem)}]);` + preload;
  const worker = wrapEgressWorkerCommand(fileURLToPath(new URL("../server/egress/http-worker.mjs", import.meta.url)), {
    nodeArgs: ["--max-old-space-size=128", "--import", "data:text/javascript;base64," + Buffer.from(setup).toString("base64")],
  });

  return async function run(path: string | undefined, options: {
    retry?: boolean; method?: string; body?: string; bodyBase64?: string; limit?: number; complete?: boolean;
  } = {}) {
    const { retry, method = "GET", body: payload, bodyBase64, limit = 65_536, complete = true } = options;
    const socket = await connectAny(["127.0.0.1"], port, t.signal);
    const fd = (socket as typeof socket & { _handle?: { fd: number } })._handle?.fd;
    assert.ok(fd !== undefined && fd >= 0);
    const child = spawnWrapped(worker, { cwd: "/", stdio: ["pipe", "pipe", "pipe", fd, "pipe"] });
    const stop = () => child.kill("SIGKILL");
    t.signal.addEventListener("abort", stop, { once: true });
    try {
      const finished = Promise.all([once(child, "close"), text(child.stdout!), text(child.stderr!)]);
      const channel = child.stdio[4];
      assert.ok(channel instanceof Readable);
      const metadata = channel[Symbol.asyncIterator]();
      child.stdin!.write((retry ? "browser-retry " : "") + origin + "\n");
      const ready = await metadata.next();
      if (ready.done) assert.fail("Worker failed before TLS readiness: " + (await finished)[2]);
      assert.deepEqual(ready.value, Buffer.from([1]));
      if (path) {
        const request = { method, url: origin + path, headers: { accept: "text/html" }, body: payload, bodyBase64 };
        child.stdin!.end(JSON.stringify({ request, limit, complete }));
      } else {
        // Release no request after TLS. The worker must close the socket on its own.
        child.stdin!.end();
      }
      let raw = "";
      for await (const bytes of metadata) raw += bytes.toString("utf8");
      const [[code], body, errors] = await finished;
      const meta: { status: number; headers: string[] } | undefined = raw ? JSON.parse(raw) : undefined;
      const headers = new Headers();
      if (meta) {
        for (let i = 0; i < meta.headers.length; i += 2) headers.append(meta.headers[i], meta.headers[i + 1]);
      }
      return { code, body, errors, status: meta?.status, headers };
    } finally {
      t.signal.removeEventListener("abort", stop);
      if (child.exitCode === null && child.signalCode === null) stop();
      socket.destroy();
    }
  };
}
