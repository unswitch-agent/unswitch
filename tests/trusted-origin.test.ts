import { it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTrustedUI } from "../server/broker/trusted-ui.ts";

it("only the broker serves production pages and executable content, including after handing off the private socket", { skip: process.platform === "win32" }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "trusted-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  writeFileSync(join(dir, "index.html"), "<title>Broker</title>");
  const ui = await openTrustedUI(0, dir, () => null);
  t.after(ui.shutdown);
  const child = spawn(process.execPath, ["-e", `
    require("node:http").createServer((req,res) => {
      if (req.url.startsWith("/api/voice/speak")) {
        if (req.url.endsWith("?local")) return res.writeHead(204, { "X-Voice-Provider": "device", "X-Voice-Fallback-Reason": "privacy" }).end();
        return res.writeHead(200, { "Content-Type": "audio/pcm", "X-Sample-Rate": "24000", "X-Voice-Provider": "elevenlabs" }).end("audio");
      }
      if (req.url.startsWith("/api/artifacts/")) return res.writeHead(200, { "Content-Type": "image/png",
        "X-Pdf-Page": "2", "X-Pdf-Page-Count": "7", "X-Pdf-Width": "-4", "X-Pdf-Height": "1024" }).end("image");
      if (req.url.startsWith("/oauth/oura/callback")) return res.writeHead(req.url.endsWith("?bad") ? 400 : 200, {
        "Content-Type": "text/html", "Location": "/bad", "Content-Disposition": "attachment",
      }).end("<script>untrusted()</script>");
      res.writeHead(200, { "X-Sample-Rate": "24000", "X-Voice-Provider": "device", "X-Pdf-Page-Count": "99", "Content-Type": req.url === "/api/json" ? "application/json" : "application/javascript",
        "Set-Cookie": "bad=1", "Service-Worker-Allowed": "/", "Location": "/api/script",
        "Content-Security-Policy": "script-src *" });
      req.pipe(res);
    }).listen({fd: 4}, () => console.log("ready"));
  `], { stdio: ["ignore", "pipe", "inherit", "ignore", ui.ipv4] });
  t.after(() => { child.kill(); });
  ui.close();
  await Promise.race([once(child.stdout!, "data"), once(child, "exit").then(() => assert.fail("Private API failed"))]);
  const origin = "http://127.0.0.1:" + ui.port;
  const html = await fetch(origin + "/settings");
  assert.match(html.headers.get("content-security-policy")!, /script-src 'self'/);
  assert.equal(await html.text(), "<title>Broker</title>");
  const script = await fetch(origin + "/api/script", { method: "POST", body: "untrusted" });
  assert.equal(script.headers.get("content-type"), "application/octet-stream");
  assert.equal(script.headers.get("x-content-type-options"), "nosniff");
  assert.match(script.headers.get("content-security-policy")!, /default-src 'none'/);
  for (const name of ["location", "set-cookie", "service-worker-allowed"]) assert.equal(script.headers.get(name), null);
  assert.equal(await script.text(), "untrusted");
  for (const name of ["x-sample-rate", "x-voice-provider", "x-pdf-page-count"]) assert.equal(script.headers.get(name), null);
  const pcm = await fetch(origin + "/api/voice/speak", { method: "POST" });
  assert.equal(pcm.headers.get("content-type"), "audio/pcm");
  assert.equal(pcm.headers.get("x-voice-provider"), "elevenlabs");
  assert.equal(pcm.headers.get("x-sample-rate"), "24000");
  assert.equal(await pcm.text(), "audio");
  const local = await fetch(origin + "/api/voice/speak?local", { method: "POST" });
  assert.equal(local.status, 204);
  assert.equal(local.headers.get("x-voice-provider"), "device");
  assert.equal(local.headers.get("x-voice-fallback-reason"), "privacy");
  const pdf = await fetch(origin + "/api/artifacts/fixture/pdf-preview", { method: "POST" });
  assert.equal(pdf.headers.get("x-pdf-page-count"), "7");
  assert.equal(pdf.headers.get("x-pdf-page"), "2");
  assert.equal(pdf.headers.get("x-pdf-width"), null);
  assert.equal(pdf.headers.get("x-pdf-height"), "1024");
  assert.equal(await pdf.text(), "image");
  for (const invalid of [false, true]) {
    const page = await fetch(origin + "/oauth/oura/callback?" + (invalid ? "bad" : "code=fixture"));
    assert.equal(page.status, invalid ? 400 : 200);
    assert.match(page.headers.get("content-type")!, /^text\/html/);
    assert.match(page.headers.get("content-security-policy")!, /default-src 'none'/);
    assert.equal(page.headers.get("location"), null);
    assert.equal(page.headers.get("content-disposition"), null);
    const text = await page.text();
    assert.match(text, invalid ? /did not finish/ : /Oura Ring is connected/);
    assert.doesNotMatch(text, /script|untrusted|fixture/);
  }
  const result = await fetch(origin + "/api/json", { method: "POST", body: '{"ok":true}' });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("content-type"), "application/json");
  assert.equal(await result.text(), '{"ok":true}');
  assert.equal((await fetch(origin, { headers: { "x-unswitch-https-host": "bad.example" } })).status, 403);
});

it("POST bodies do not fail with 502 when the runtime replies and closes before OutgoingMessage.end flushes", { skip: process.platform === "win32" }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "trusted-epipe-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  writeFileSync(join(dir, "index.html"), "<title>Broker</title>");
  const ui = await openTrustedUI(0, dir, () => null);
  t.after(ui.shutdown);
  const child = spawn(process.execPath, ["-e", `
    require("node:http").createServer((req, res) => {
      if (req.url === "/api/sse") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.flushHeaders();
        setTimeout(() => res.end("data: ok\\n\\n"), 40);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      req.pipe(res);
    }).listen({ fd: 4 }, () => console.log("ready"));
  `], { stdio: ["ignore", "pipe", "inherit", "ignore", ui.ipv4] });
  t.after(() => { child.kill(); });
  ui.close();
  await Promise.race([once(child.stdout!, "data"), once(child, "exit").then(() => assert.fail("Private API failed"))]);
  const origin = "http://127.0.0.1:" + ui.port;

  const origWritev = net.Socket.prototype._writev;
  assert.equal(typeof origWritev, "function");
  net.Socket.prototype._writev = function (chunks, callback) {
    const isJsonPost = chunks.some(entry => String(entry.chunk).startsWith("POST /api/json "));
    return origWritev!.call(this, chunks, (err) => {
      if (isJsonPost) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      callback(err);
    });
  };
  try {
    for (let i = 0; i < 5; i++) {
      const result = await fetch(origin + "/api/json", { method: "POST", body: '{"ok":true}' });
      assert.equal(result.status, 200);
      assert.equal(result.headers.get("content-type"), "application/json");
      assert.equal(await result.text(), '{"ok":true}');
    }
    const chunkedBody = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request(origin + "/api/json", { method: "POST", headers: { "Content-Type": "application/json" } }, res => {
        const parts: Buffer[] = [];
        res.on("data", chunk => parts.push(Buffer.from(chunk)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString("utf8") }));
      });
      req.on("error", reject);
      req.write('{"chunked":');
      setTimeout(() => req.end("true}"), 10);
    });
    assert.equal(chunkedBody.status, 200);
    assert.equal(chunkedBody.text, '{"chunked":true}');
    const sse = await fetch(origin + "/api/sse");
    assert.equal(sse.status, 200);
    assert.equal(sse.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(await sse.text(), "data: ok\n\n");
  } finally {
    net.Socket.prototype._writev = origWritev;
  }

  child.kill();
  await once(child, "exit");
  const dead = await fetch(origin + "/api/json", { method: "POST", body: '{"ok":true}' });
  assert.equal(dead.status, 502);
});
