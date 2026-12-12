// fd 3 is a single connected TCP socket. fd 4 signals readiness and returns response metadata. The
// response body streams on stdout so slow consumers and cancellation apply backpressure.
import { Socket, isIP } from "node:net";
import tls from "node:tls";
import http from "node:http";
import { writeSync } from "node:fs";
import { once } from "node:events";

let stage = 0;
try {
  const inputStream = process.stdin[Symbol.asyncIterator]();
  let setup = "";
  while (!setup.endsWith("\n")) {
    const next = await inputStream.next();
    if (next.done) throw new Error();
    setup += next.value.toString("ascii");
    if (setup.length > 8192) throw new Error();
  }
  const origin = new URL(setup.trimEnd());
  const hostname = origin.hostname.replace(/^\[|\]$/g, "");
  stage = 1;
  let socket = new Socket({ fd: 3, readable: true, writable: true });
  if (origin.protocol === "https:") {
    socket = tls.connect({ socket, rejectUnauthorized: true, ALPNProtocols: ["http/1.1"],
      ...(isIP(hostname) ? {} : { servername: hostname }),
      checkServerIdentity: (_, cert) => tls.checkServerIdentity(hostname, cert) });
    await once(socket, "secureConnect");
  } else if (origin.protocol !== "http:") throw new Error();
  // Guard against early peer resets/TLS alerts arriving while awaiting broker stdin release.
  let earlySocketError = null;
  const onEarlyError = (err) => { earlySocketError = err; };
  socket.on("error", onEarlyError);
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
  const normalizedHeaders = {};
  if (request.headers && typeof request.headers === "object") {
    for (const [k, v] of Object.entries(request.headers)) {
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "connection" || lower === "content-length" || lower === "transfer-encoding" || lower === "expect") continue;
      normalizedHeaders[lower] = v;
    }
  }
  const headers = { "user-agent": "Unswitch", ...normalizedHeaders, host: url.host, "accept-encoding": "identity", connection: "close" };
  stage = 2;
  socket.off("error", onEarlyError);
  if (earlySocketError) throw earlySocketError;
  if (socket.destroyed || socket.readableEnded) {
    const err = new Error("socket hang up");
    err.code = "ECONNRESET";
    throw err;
  }
  const req = http.request({ method: request.method, path: url.pathname + url.search,
    createConnection: () => socket, host: hostname, headers });
  const pending = once(req, "response");
  req.end(request.bodyBase64 !== undefined ? Buffer.from(request.bodyBase64, "base64") : request.body);
  const [res] = await pending;
  stage = 3;
  const status = res.statusCode;
  const empty = request.method === "HEAD" || [204, 205, 304].includes(status) || (status >= 300 && status < 400);
  if (!empty && complete && Number(res.headers["content-length"]) > limit) throw new Error();
  const meta = Buffer.from(JSON.stringify({ status, headers: res.rawHeaders }) + "\n");
  if (meta.length > 128 * 1024) throw new Error();
  stage = 4;
  for (let i = 0; i < meta.length;) i += writeSync(4, meta, i, meta.length - i);
  stage = 5;
  let total = 0;
  if (!empty) {
    for await (const data of res) {
      const remaining = limit - total;
      if (data.length > remaining && complete) throw new Error();
      const bytes = data.subarray(0, remaining);
      if (bytes.length && !process.stdout.write(bytes)) await once(process.stdout, "drain");
      total += data.length;
      if (total >= limit && !complete) break;
    }
  }
  res.destroy();
  socket.destroy();
} catch (error) {
  const code = ["EPERM", "EBADF", "EACCES", "ECONNRESET", "ERR_SOCKET_CLOSED", "ERR_INVALID_FD_TYPE", "EPIPE"].indexOf(error?.code);
  process.exitCode = 10 * (stage + 1) + code + 1;
}
