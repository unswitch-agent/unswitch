// fd 3 is a single connected TCP socket. fd 4 signals readiness and returns response metadata. The
// response body streams on stdout so slow consumers and cancellation apply backpressure.
import { Socket, isIP } from "node:net";
import { Duplex } from "node:stream";
import tls from "node:tls";
import http from "node:http";
import { connect as connectHttp2 } from "node:http2";
import { writeSync } from "node:fs";
import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";

// A single, already authenticated socket. No other origin, server push,
// redirect handling or connection reuse is permitted in this worker.
async function readHttp2(session, url, method, headers) {
  const stream = session.request({
    ":method": method, ":authority": url.host, ":scheme": "https", ":path": url.pathname + url.search,
    ...headers,
  }, { endStream: true });
  const fields = await new Promise((resolve, reject) => {
    stream.once("response", resolve);
    stream.on("error", reject);
    stream.once("close", () => reject(Object.assign(new Error("Stream closed"), { code: "ECONNRESET" })));
  });
  const rawHeaders = [];
  for (const [key, value] of Object.entries(fields)) {
    if (key.startsWith(":")) continue;
    // In particular, keep Set-Cookie lines separate even on redirects.
    for (const item of Array.isArray(value) ? value : [value]) rawHeaders.push(key, item);
  }
  return { status: fields[":status"], headers: fields, rawHeaders, body: stream };
}

// Each worker serves one fresh socket and finishes TLS before reading the request on stdin.
// Node 22.24+ calls socket._handle.hasPendingRead() on pre-connected sockets in http.ClientRequest,
// peeking raw TCP ciphertext and falsely rejecting legitimate TLS 1.3 NewSessionTicket records.
// Bridging the verified TLSSocket through a Duplex lets OpenSSL consume TLS control records while
// explicit early-data checks still reject any decrypted pre-request plaintext.
function tlsHttp1Transport(tlsSocket) {
  const transport = new Duplex({
    read() {
      tlsSocket.resume();
    },
    async write(chunk, encoding, callback) {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk;
      try {
        // A server can refuse a large upload and close before reading all of it. The next write
        // then fails and takes the unread answer with it, so read between the parts.
        for (let at = 0; at < bytes.length; at += UPLOAD_PART_BYTES) {
          if (at) await nextTurn();
          if (tlsSocket.destroyed) throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
          await new Promise((resolve, reject) => {
            tlsSocket.write(bytes.subarray(at, at + UPLOAD_PART_BYTES), err => err ? reject(err) : resolve());
          });
        }
      } catch (err) { callback(err); return; }
      callback();
    },
    destroy(err, callback) {
      tlsSocket.destroy(err ?? undefined);
      callback(err);
    },
  });
  // Leave destroySoon unset. HTTP/1 calls Duplex.end() on a closing response
  // and requires the bridge to stop being writable immediately. The worker
  // owns the TLS socket and closes it in finally after consuming the body.
  transport.setTimeout = (...args) => { tlsSocket.setTimeout(...args); return transport; };
  tlsSocket.on("data", (chunk) => {
    if (!transport.push(chunk)) tlsSocket.pause();
  });
  tlsSocket.on("end", () => transport.push(null));
  tlsSocket.on("error", (err) => transport.destroy(err));
  tlsSocket.on("close", () => {
    // After a clean EOF, HTTP may still be paused with decrypted bytes and
    // the end marker queued. Let the parser drain them and validate framing.
    if (!tlsSocket.readableEnded && !transport.destroyed) transport.destroy();
  });
  return transport;
}

const UPLOAD_PART_BYTES = 64 * 1024;
let stage = 0;
let session;
let socket;
try {
  const inputStream = process.stdin[Symbol.asyncIterator]();
  let setup = "";
  while (!setup.endsWith("\n")) {
    const next = await inputStream.next();
    if (next.done) throw new Error();
    setup += next.value.toString("ascii");
    if (setup.length > 8192) throw new Error();
  }
  const hint = "browser-retry ";
  const browserRetry = setup.startsWith(hint);
  const origin = new URL((browserRetry ? setup.slice(hint.length) : setup).trimEnd());
  const hostname = origin.hostname.replace(/^\[|\]$/g, "");
  stage = 1;
  socket = new Socket({ fd: 3, readable: true, writable: true });
  if (origin.protocol === "https:") {
    socket = tls.connect({ socket, rejectUnauthorized: true, ALPNProtocols: browserRetry ? ["h2", "http/1.1"] : ["http/1.1"],
      ...(isIP(hostname) ? {} : { servername: hostname }),
      checkServerIdentity: (_, cert) => tls.checkServerIdentity(hostname, cert) });
    await once(socket, "secureConnect");
  } else if (origin.protocol !== "http:") throw new Error();
  // Guard against early peer resets/TLS alerts arriving while awaiting broker stdin release.
  const isTlsHttp1 = origin.protocol === "https:" && !(browserRetry && socket.alpnProtocol === "h2");
  let earlySocketError = null;
  let earlyPlaintext = false;
  const onEarlyError = (err) => { earlySocketError = err; };
  const onEarlyData = () => { earlyPlaintext = true; };
  socket.on("error", onEarlyError);
  if (isTlsHttp1) socket.on("data", onEarlyData);
  writeSync(4, Buffer.from([1]));
  const input = [];
  let size = 0;
  for await (const part of inputStream) {
    size += part.length;
    if (size > 48 * 1024 * 1024) throw new Error();
    input.push(part);
  }
  const { request, limit, complete } = JSON.parse(Buffer.concat(input).toString());
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error();
  const url = new URL(request.url);
  if (url.origin !== origin.origin) throw new Error();
  if (browserRetry && (!["GET", "HEAD"].includes(request.method) || request.body !== undefined || request.bodyBase64 !== undefined)) {
    throw new Error("Only bodyless browser reads support transport negotiation.");
  }
  const normalizedHeaders = Object.create(null);
  if (request.headers && typeof request.headers === "object") {
    for (const [k, v] of Object.entries(request.headers)) {
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "connection" || lower === "content-length" || lower === "transfer-encoding" || lower === "expect") continue;
      if (browserRetry) {
        if (["keep-alive", "proxy-connection", "proxy-authorization", "te", "trailer", "upgrade"].includes(lower)) continue;
        http.validateHeaderName(lower);
        http.validateHeaderValue(lower, v);
      }
      normalizedHeaders[lower] = v;
    }
  }
  // Chromium receives raw response bytes and their Content-Encoding. Other
  // clients depend on identity encoding, including the provider adapters.
  const headers = { "user-agent": "Unswitch", ...normalizedHeaders,
    "accept-encoding": browserRetry ? normalizedHeaders["accept-encoding"] || "identity" : "identity" };
  stage = 2;
  socket.off("error", onEarlyError);
  if (isTlsHttp1) {
    socket.off("data", onEarlyData);
    socket.pause();
  }
  if (earlySocketError) throw earlySocketError;
  if (earlyPlaintext || (isTlsHttp1 && socket.readableLength > 0) || socket.destroyed || socket.readableEnded) {
    const err = new Error("socket hang up");
    err.code = "ECONNRESET";
    throw err;
  }
  let response;
  if (browserRetry && socket.alpnProtocol === "h2") {
    session = connectHttp2(origin, { createConnection: () => socket,
      settings: { enablePush: false, maxHeaderListSize: 32 * 1024 } });
    session.on("error", () => session.destroy());
    response = await readHttp2(session, url, request.method, headers);
  } else {
    const transport = isTlsHttp1 ? tlsHttp1Transport(socket) : socket;
    const req = http.request({ method: request.method, path: url.pathname + url.search,
      createConnection: () => transport, host: hostname,
      headers: { host: url.host, ...headers, connection: browserRetry ? "keep-alive" : "close" } });
    // A write can still fail after the answer has started. Reading the body then decides the result.
    req.on("error", () => {});
    const pending = once(req, "response");
    req.end(request.bodyBase64 !== undefined ? Buffer.from(request.bodyBase64, "base64") : request.body);
    const [res] = await pending;
    response = { status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: res };
  }
  stage = 3;
  const { status, rawHeaders, body } = response;
  const empty = request.method === "HEAD" || [204, 205, 304].includes(status) || (status >= 300 && status < 400);
  if (!empty && complete && Number(response.headers["content-length"]) > limit) throw new Error();
  const meta = Buffer.from(JSON.stringify({ status, headers: rawHeaders }) + "\n");
  if (meta.length > 128 * 1024) throw new Error();
  stage = 4;
  for (let i = 0; i < meta.length;) i += writeSync(4, meta, i, meta.length - i);
  stage = 5;
  let total = 0;
  if (!empty) {
    for await (const data of body) {
      const remaining = limit - total;
      if (data.length > remaining && complete) throw new Error();
      const bytes = data.subarray(0, remaining);
      if (bytes.length && !process.stdout.write(bytes)) await once(process.stdout, "drain");
      total += data.length;
      if (total >= limit && !complete) break;
    }
    if (session && (body.aborted || body.rstCode)) throw new Error("Incomplete response.");
  }
  body.destroy();
} catch (error) {
  const failure = session && stage === 2 && error?.code?.startsWith("ERR_HTTP2_") ? "ECONNRESET" : error?.code;
  const code = ["EPERM", "EBADF", "EACCES", "ECONNRESET", "ERR_SOCKET_CLOSED", "ERR_INVALID_FD_TYPE", "EPIPE"].indexOf(failure);
  process.exitCode = 10 * (stage + 1) + code + 1;
  // A failed TLS handshake never signals readiness. Release the pending stdin
  // reader or the broker and worker wait for each other until the idle deadline.
  if (stage <= 1) process.stdin.destroy();
} finally {
  if (session) session.destroy();
  else socket?.destroy();
}
