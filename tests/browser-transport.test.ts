import assert from "node:assert/strict";
import { once } from "node:events";
import { createSecureServer } from "node:http2";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { connectPinned } from "../server/egress/dispatch.ts";
import { detectProcessSandboxEngine, spawnWrapped, wrapEgressWorkerCommand } from "../server/security/process-sandbox.ts";
import { createTestTlsCa, issueTestDnsCert } from "./helpers/test-tls.ts";

test("isolated browser retry negotiates HTTP/2 after a TLS HTTP/1 reset and waits for request release", {
  timeout: 20_000,
  skip: detectProcessSandboxEngine() === "none" && "Requires Seatbelt or bubblewrap",
}, async t => {
  const host = "redirect.example.test";
  const origin = "https://" + host;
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
  const port = address.port;

  // Only this test worker trusts the ephemeral CA. It still verifies the real
  // certificate chain and DNS name on the broker's inherited loopback socket.
  const setup = `import { setDefaultCACertificates } from "node:tls"; setDefaultCACertificates([${JSON.stringify(ca.caCertPem)}]);`;
  const worker = wrapEgressWorkerCommand(fileURLToPath(new URL("../server/egress/http-worker.mjs", import.meta.url)), {
    nodeArgs: ["--max-old-space-size=128", "--import", "data:text/javascript;base64," + Buffer.from(setup).toString("base64")],
  });

  async function run(retry: boolean, path?: string, method = "GET") {
    const socket = await connectPinned("127.0.0.1", port, t.signal);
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
        const request = { method, url: origin + path, headers: { accept: "text/html" } };
        child.stdin!.end(JSON.stringify({ request, limit: 65_536, complete: true }));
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
  }

  const reset = await run(false, invite);
  assert.equal(reset.code, 34, reset.errors);
  assert.equal(reset.status, undefined);
  for (const denied of [await run(true), await run(true, invite, "POST")]) {
    assert.equal(denied.code, 20, denied.errors);
    assert.equal(denied.status, undefined);
  }
  assert.deepEqual(requests, [`1 GET ${host}${invite}`]);

  const redirect = await run(true, invite);
  assert.equal(redirect.code, 0, redirect.errors);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), location);
  assert.deepEqual(redirect.headers.getSetCookie(), cookies);
  assert.equal(redirect.body, "");
  assert.deepEqual(requests, [`1 GET ${host}${invite}`, `2 GET ${host}${invite}`]);

  const result = await run(true, "/form");
  assert.equal(result.code, 0, result.errors);
  assert.equal(result.status, 200);
  assert.equal(result.body, document);
  assert.deepEqual(requests, [`1 GET ${host}${invite}`, `2 GET ${host}${invite}`, `2 GET ${host}/form`]);
});
