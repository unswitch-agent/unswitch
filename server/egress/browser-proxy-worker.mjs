// Zero-dependency, OS-sandboxed (`(deny default)` + offline) guest-facing HTTP/TLS proxy parser.
// Runs in its own sibling worker process separate from the Vault Broker so raw untrusted guest
// protocol parsing and ephemeral per-session CA keys never share memory with `vault.enc`.
//
// Channels:
// - fd 3: multiplexed binary stream tunnel from `browser-controller.mjs` <-> in-guest `browser-proxy-bridge.mjs`
// - stdin / stdout: newline-delimited JSON RPC with Vault Broker (`ca`, `http_request`, `http_response`, `error`)
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { Socket } from "node:net";
import { Duplex } from "node:stream";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

const MUX_OPEN = 1;
const MUX_DATA = 2;
const MUX_WINDOW = 3;
const MUX_FIN = 4;
const MUX_RST = 5;
const MUX_HEADER_BYTES = 9;
const MAX_MUX_FRAME_BYTES = 64 * 1024;
const MAX_CONCURRENT_STREAMS = 64;
const STREAM_WINDOW_BYTES = 256 * 1024;
const MAX_REQUEST_BODY_BYTES = 13 * 1024 * 1024;
const MAX_HELD_BODY_BYTES = 48 * 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
const MAX_CERT_CACHE = 128;
const MAX_CONTROL_LINE_BYTES = 24 * 1024 * 1024;
const DNS_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "proxy-connection",
]);

// ============================================================================
// Minimal RFC 5280 ASN.1 / DER X.509v3 ECDSA P-256 certificate builder
// ============================================================================

function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
}

const derSeq = (...items) => derTag(0x30, items);
const derSet = (...items) => derTag(0x31, items);
const derOctet = (buf) => derTag(0x04, buf);
const derUtf8 = (str) => derTag(0x0c, Buffer.from(str, "utf8"));
const derBitString = (buf) => derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
const derBool = (v) => Buffer.from([0x01, 0x01, v ? 0xff : 0x00]);
const derExplicit = (n, inner) => derTag(0xa0 | n, inner);

function derInt(value) {
  let buf;
  if (typeof value === "number") {
    if (value === 0) return Buffer.from([0x02, 0x01, 0x00]);
    const bytes = [];
    let n = value;
    while (n > 0) {
      bytes.unshift(n & 0xff);
      n = Math.floor(n / 256);
    }
    buf = Buffer.from(bytes);
  } else {
    buf = Buffer.from(value);
  }
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0) start++;
  buf = buf.subarray(start);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTag(0x02, buf);
}

function derOid(dotString) {
  const parts = dotString.split(".").map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    if (v === 0) {
      out.push(0);
      continue;
    }
    const enc = [];
    enc.unshift(v & 0x7f);
    v >>>= 7;
    while (v > 0) {
      enc.unshift(0x80 | (v & 0x7f));
      v >>>= 7;
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derTime(date) {
  const y = date.getUTCFullYear();
  const pad = (n) => String(n).padStart(2, "0");
  const body =
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    "Z";
  if (y >= 1950 && y < 2050) {
    return derTag(0x17, Buffer.from(pad(y % 100) + body, "ascii"));
  }
  return derTag(0x18, Buffer.from(String(y) + body, "ascii"));
}

function derName(cn, org = "Unswitch") {
  return derSeq(
    derSet(derSeq(derOid("2.5.4.10"), derUtf8(org))),
    derSet(derSeq(derOid("2.5.4.3"), derUtf8(cn))),
  );
}

function derExt(oid, critical, valueBuf) {
  return critical
    ? derSeq(derOid(oid), derBool(true), derOctet(valueBuf))
    : derSeq(derOid(oid), derOctet(valueBuf));
}

function derToPem(label, der) {
  const b64 = der.toString("base64").replace(/.{1,64}/g, "$&\n").trimEnd();
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

const ECDSA_SHA256_ALG = derSeq(derOid("1.2.840.10045.4.3.2"));

function randomSerial() {
  const bytes = crypto.randomBytes(16);
  bytes[0] = (bytes[0] & 0x7f) | 0x01; // strictly positive, non-zero MSB
  return bytes;
}

function signCertificate(tbs, caPrivateKey) {
  const sig = crypto.sign("sha256", tbs, { key: caPrivateKey, dsaEncoding: "der" });
  return derSeq(tbs, ECDSA_SHA256_ALG, derBitString(sig));
}

export function createEphemeralCa(now = Date.now()) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const ski = crypto.createHash("sha256").update(spki).digest().subarray(0, 20);
  const subject = derName("Unswitch Browser Session CA");
  const notBefore = new Date(now - 5 * 60_000);
  const notAfter = new Date(now + 24 * 60 * 60_000);
  // KeyUsage: bit 5 (keyCertSign) + bit 6 (cRLSign) => 0x06 with 1 unused bit
  const keyUsageBits = derTag(0x03, Buffer.from([0x01, 0x06]));
  const extensions = derSeq(
    derExt("2.5.29.19", true, derSeq(derBool(true), derInt(0))), // BasicConstraints CA:TRUE, pathlen:0
    derExt("2.5.29.15", true, keyUsageBits),
    derExt("2.5.29.14", false, derOctet(ski)), // SubjectKeyIdentifier
  );
  const tbs = derSeq(
    derExplicit(0, derInt(2)), // v3
    derInt(randomSerial()),
    ECDSA_SHA256_ALG,
    subject,
    derSeq(derTime(notBefore), derTime(notAfter)),
    subject,
    spki,
    derExplicit(3, extensions),
  );
  const certDer = signCertificate(tbs, privateKey);
  const certPem = derToPem("CERTIFICATE", certDer);
  const leafPair = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const leafKeyPem = leafPair.privateKey.export({ type: "pkcs8", format: "pem" });
  const leafSpki = leafPair.publicKey.export({ type: "spki", format: "der" });
  const leafSki = crypto.createHash("sha256").update(leafSpki).digest().subarray(0, 20);
  return {
    certPem,
    issuer: subject,
    ski,
    privateKey,
    leafKeyPem,
    leafSpki,
    leafSki,
  };
}

export function normalizeDnsHostname(raw) {
  if (typeof raw !== "string") return null;
  const host = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!host || host.length > 253 || !DNS_HOST_RE.test(host)) return null;
  return host;
}

export function issueLeafCertificate(ca, rawHostname, now = Date.now()) {
  const hostname = normalizeDnsHostname(rawHostname);
  if (!hostname) throw new Error("Invalid TLS hostname.");
  const notBefore = new Date(now - 5 * 60_000);
  const notAfter = new Date(now + 2 * 60 * 60_000);
  // KeyUsage: bit 0 (digitalSignature) => 0x80 with 7 unused bits
  const keyUsageBits = derTag(0x03, Buffer.from([0x07, 0x80]));
  const ekuServerAuth = derSeq(derOid("1.3.6.1.5.5.7.3.1"));
  const san = derSeq(derTag(0x82, Buffer.from(hostname, "ascii"))); // dNSName [2]
  const aki = derSeq(derTag(0x80, ca.ski)); // keyIdentifier [0]
  const extensions = derSeq(
    derExt("2.5.29.19", true, derSeq()), // BasicConstraints CA:FALSE
    derExt("2.5.29.15", true, keyUsageBits),
    derExt("2.5.29.37", false, ekuServerAuth),
    derExt("2.5.29.17", false, san),
    derExt("2.5.29.14", false, derOctet(ca.leafSki)),
    derExt("2.5.29.35", false, aki),
  );
  const tbs = derSeq(
    derExplicit(0, derInt(2)),
    derInt(randomSerial()),
    ECDSA_SHA256_ALG,
    ca.issuer,
    derSeq(derTime(notBefore), derTime(notAfter)),
    derName(hostname),
    ca.leafSpki,
    derExplicit(3, extensions),
  );
  const certDer = signCertificate(tbs, ca.privateKey);
  return {
    certPem: derToPem("CERTIFICATE", certDer),
    keyPem: ca.leafKeyPem,
  };
}

// ============================================================================
// Multiplexed binary stream layer (fd 3)
// ============================================================================

export function encodeMuxFrame(type, streamId, payload = Buffer.alloc(0)) {
  const hdr = Buffer.allocUnsafe(MUX_HEADER_BYTES);
  hdr[0] = type;
  hdr.writeUInt32BE(streamId >>> 0, 1);
  hdr.writeUInt32BE(payload.length >>> 0, 5);
  return payload.length ? Buffer.concat([hdr, payload]) : hdr;
}

class MuxSocket extends Duplex {
  constructor(streamId, sendFrame, onDispose) {
    super();
    this.streamId = streamId;
    this.sendFrame = sendFrame;
    this.onDispose = onDispose;
    this.sendWindow = STREAM_WINDOW_BYTES;
    this.pendingWrites = [];
    this.unackedRead = 0;
    this.remoteEnded = false;
    this.disposed = false;
    this.remoteAddress = "127.0.0.1";
    this.remotePort = 0;
  }

  setTimeout() { return this; }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  ref() { return this; }
  unref() { return this; }

  _read() {
    if (this.unackedRead > 0 && !this.disposed && !this.remoteEnded) {
      const credit = this.unackedRead;
      this.unackedRead = 0;
      const buf = Buffer.allocUnsafe(4);
      buf.writeUInt32BE(credit >>> 0, 0);
      this.sendFrame(MUX_WINDOW, this.streamId, buf);
    }
  }

  _write(chunk, _encoding, callback) {
    if (this.disposed) return callback(new Error("Stream closed."));
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.pendingWrites.push({ buf, offset: 0, callback });
    this.flushWrites();
  }

  flushWrites() {
    while (this.pendingWrites.length && this.sendWindow > 0 && !this.disposed) {
      const head = this.pendingWrites[0];
      const remaining = head.buf.length - head.offset;
      const take = Math.min(remaining, this.sendWindow, MAX_MUX_FRAME_BYTES);
      const slice = head.buf.subarray(head.offset, head.offset + take);
      head.offset += take;
      this.sendWindow -= take;
      this.sendFrame(MUX_DATA, this.streamId, slice);
      if (head.offset >= head.buf.length) {
        this.pendingWrites.shift();
        head.callback();
      }
    }
  }

  _final(callback) {
    if (!this.disposed) this.sendFrame(MUX_FIN, this.streamId);
    callback();
  }

  _destroy(err, callback) {
    if (!this.disposed) {
      this.disposed = true;
      const pending = this.pendingWrites.splice(0);
      for (const item of pending) item.callback(err ?? new Error("Stream destroyed."));
      this.sendFrame(MUX_RST, this.streamId);
      this.onDispose(this.streamId);
    }
    callback(err);
  }

  receiveData(payload) {
    if (this.disposed || this.remoteEnded) return;
    if (!this.push(payload)) {
      this.unackedRead += payload.length;
    } else {
      const buf = Buffer.allocUnsafe(4);
      buf.writeUInt32BE(payload.length >>> 0, 0);
      this.sendFrame(MUX_WINDOW, this.streamId, buf);
    }
  }

  receiveWindow(credit) {
    if (this.disposed) return;
    this.sendWindow = Math.min(STREAM_WINDOW_BYTES * 4, this.sendWindow + credit);
    this.flushWrites();
  }

  receiveFin() {
    if (this.disposed || this.remoteEnded) return;
    this.remoteEnded = true;
    this.push(null);
  }

  receiveRst() {
    if (this.disposed) return;
    this.disposed = true;
    const pending = this.pendingWrites.splice(0);
    for (const item of pending) item.callback(new Error("Stream reset by peer."));
    this.onDispose(this.streamId);
    this.destroy();
  }
}

// ============================================================================
// Header & HTTP/TLS authority helpers
// ============================================================================

export function parseHostHeader(rawHost, expectedPort) {
  if (typeof rawHost !== "string") return null;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("@") || trimmed.includes("\\")) return null;
  const idx = trimmed.lastIndexOf(":");
  let host = trimmed;
  let port = expectedPort;
  if (idx !== -1) {
    host = trimmed.slice(0, idx);
    const portStr = trimmed.slice(idx + 1);
    if (!/^\d{1,5}$/.test(portStr)) return null;
    port = Number(portStr);
  }
  if (port !== expectedPort) return null;
  const norm = normalizeDnsHostname(host);
  return norm ? { host: norm, port } : null;
}

export function sanitizeGuestHeaders(rawHeaders) {
  const out = {};
  const connectionTokens = new Set();
  if (Array.isArray(rawHeaders)) {
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const k = String(rawHeaders[i] ?? "").toLowerCase();
      const v = String(rawHeaders[i + 1] ?? "");
      if (k === "connection") {
        for (const tok of v.split(",")) {
          const clean = tok.trim().toLowerCase();
          if (clean) connectionTokens.add(clean);
        }
      }
    }
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const k = String(rawHeaders[i] ?? "").toLowerCase();
      const v = String(rawHeaders[i + 1] ?? "");
      if (!k || k === "host" || k === "content-length" || HOP_BY_HOP.has(k) || connectionTokens.has(k)) continue;
      if (/[\r\n\0]/.test(k) || /[\r\n\0]/.test(v)) continue;
      if (k in out) {
        out[k] = k === "cookie" ? `${out[k]}; ${v}` : `${out[k]}, ${v}`;
      } else {
        out[k] = v;
      }
    }
  }
  return out;
}

function endRawHttp(socket, status, text) {
  try {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    socket.destroy();
  }
}

function endServerRes(res, status, message) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = Buffer.from(message, "utf8");
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": String(body.length),
    connection: "close",
  });
  res.end(body);
}

/** Calls onLine for each control line. A reply can be megabytes long, so its parts are joined only once. */
export function readControlLines(stream, onLine, onOverflow) {
  let parts = [];
  let bytes = 0;
  stream.on("data", (chunk) => {
    let rest = chunk;
    for (;;) {
      const end = rest.indexOf(0x0a);
      const part = end === -1 ? rest : rest.subarray(0, end);
      bytes += part.length;
      if (bytes > MAX_CONTROL_LINE_BYTES) return onOverflow();
      parts.push(part);
      if (end === -1) return;
      const line = Buffer.concat(parts, bytes).toString("utf8");
      parts = [];
      bytes = 0;
      rest = rest.subarray(end + 1);
      if (line) onLine(line);
    }
  });
}

// ============================================================================
// Main proxy engine (testable in-process and runnable as standalone worker)
// ============================================================================

export function createBrowserProxyWorker({ tunnel, sendBrokerMessage, onFatal }) {
  const ca = createEphemeralCa();
  const certCache = new Map();
  const streams = new Map();
  const pendingBroker = new Map();
  let nextReqId = 1;
  let heldBodyBytes = 0;
  let closed = false;

  function getLeafContext(hostname) {
    const cached = certCache.get(hostname);
    if (cached && cached.expires > Date.now()) {
      certCache.delete(hostname);
      certCache.set(hostname, cached);
      return cached.ctx;
    }
    const { certPem, keyPem } = issueLeafCertificate(ca, hostname);
    const ctx = tls.createSecureContext({ cert: certPem, key: keyPem });
    if (certCache.size >= MAX_CERT_CACHE) {
      const oldest = certCache.keys().next().value;
      if (oldest !== undefined) certCache.delete(oldest);
    }
    certCache.set(hostname, { ctx, expires: Date.now() + 90 * 60_000 });
    return ctx;
  }

  function sendMux(type, streamId, payload) {
    if (closed) return;
    try {
      tunnel.write(encodeMuxFrame(type, streamId, payload));
    } catch {
      shutdown();
    }
  }

  function callBroker(reqPayload) {
    return new Promise((resolve, reject) => {
      if (closed) return reject(new Error("Proxy worker closed."));
      if (pendingBroker.size >= 128) return reject(new Error("Too many in-flight browser requests."));
      const id = nextReqId++;
      pendingBroker.set(id, { resolve, reject });
      sendBrokerMessage({ op: "http_request", id, ...reqPayload });
    });
  }

  async function handleParsedHttpRequest(req, res, meta) {
    const held = { bytes: 0 };
    try {
      await forwardHttpRequest(req, res, meta, held);
    } finally {
      heldBodyBytes -= held.bytes;
      req.resume(); // The browser reads a refusal only after it has sent everything.
    }
  }

  async function forwardHttpRequest(req, res, meta, held) {
    if (req.headers.upgrade) {
      return endServerRes(res, 403, "WebSockets are not enabled in this browser.");
    }
    const method = String(req.method ?? "GET").toUpperCase();
    if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method)) {
      return endServerRes(res, 405, "Method not allowed.");
    }
    const parsedHost = parseHostHeader(req.headers.host, meta.tunnelPort);
    if (!parsedHost || parsedHost.host !== meta.tunnelHost) {
      return endServerRes(res, 403, "Host authority mismatch.");
    }
    const rawTarget = req.url ?? "/";
    let pathAndQuery = rawTarget;
    if (meta.scheme === "http" && /^http:\/\//i.test(rawTarget)) {
      try {
        const u = new URL(rawTarget);
        const targetHost = normalizeDnsHostname(u.hostname);
        const targetPort = u.port ? Number(u.port) : 80;
        if (u.protocol !== "http:" || u.username || u.password || targetHost !== meta.tunnelHost || targetPort !== 80) {
          return endServerRes(res, 403, "URL authority mismatch.");
        }
        pathAndQuery = u.pathname + u.search;
      } catch {
        return endServerRes(res, 400, "Invalid request target.");
      }
    }
    if (!/^\/(?!\/)/.test(pathAndQuery) || /[\\#\0]/.test(pathAndQuery)) {
      return endServerRes(res, 400, "Invalid request path.");
    }
    const declaredLen = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_REQUEST_BODY_BYTES) {
      return endServerRes(res, 413, "Request body too large.");
    }
    const chunks = [];
    try {
      // Keep the connection open when leaving early, so the answer still arrives.
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        held.bytes += chunk.length;
        heldBodyBytes += chunk.length;
        if (held.bytes > MAX_REQUEST_BODY_BYTES) return endServerRes(res, 413, "Request body too large.");
        if (heldBodyBytes > MAX_HELD_BODY_BYTES) return endServerRes(res, 503, "Too many uploads at once. Try again in a moment.");
        chunks.push(chunk);
      }
    } catch {
      return res.destroy();
    }
    const bodyBuf = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
    const defaultPort = meta.scheme === "https" ? 443 : 80;
    const portSuffix = meta.tunnelPort === defaultPort ? "" : `:${meta.tunnelPort}`;
    const fullUrl = `${meta.scheme}://${meta.tunnelHost}${portSuffix}${pathAndQuery}`;
    const headers = sanitizeGuestHeaders(req.rawHeaders);
    try {
      const reply = await callBroker({
        scheme: meta.scheme,
        tunnelHost: meta.tunnelHost,
        tunnelPort: meta.tunnelPort,
        tlsServerName: meta.tlsServerName,
        authorityHost: parsedHost.host,
        method,
        url: fullUrl,
        headers,
        ...(bodyBuf.length ? { bodyBase64: bodyBuf.toString("base64") } : {}),
      });
      if (res.writableEnded || res.destroyed) return;
      const status = Number.isInteger(reply.status) && reply.status >= 100 && reply.status <= 599 ? reply.status : 502;
      const rawOut = Array.isArray(reply.headers) ? reply.headers : [];
      const outHeaders = {};
      for (let i = 0; i < rawOut.length; i += 2) {
        const k = String(rawOut[i] ?? "").toLowerCase();
        const v = String(rawOut[i + 1] ?? "");
        if (!k || HOP_BY_HOP.has(k) || k === "content-length" || k === "alt-svc" || /[\r\n\0]/.test(k) || /[\r\n\0]/.test(v)) continue;
        if (k === "set-cookie") {
          const prev = outHeaders[k];
          outHeaders[k] = Array.isArray(prev) ? [...prev, v] : prev ? [prev, v] : [v];
        } else if (k in outHeaders) {
          outHeaders[k] = `${outHeaders[k]}, ${v}`;
        } else {
          outHeaders[k] = v;
        }
      }
      const empty = method === "HEAD" || [204, 205, 304].includes(status);
      const replyBuf =
        !empty && typeof reply.bodyBase64 === "string" && reply.bodyBase64.length
          ? Buffer.from(reply.bodyBase64, "base64")
          : Buffer.alloc(0);
      if (replyBuf.length > MAX_RESPONSE_BODY_BYTES) {
        return endServerRes(res, 502, "Upstream response exceeded size limit.");
      }
      if (!empty) outHeaders["content-length"] = String(replyBuf.length);
      outHeaders.connection = "close";
      res.writeHead(status, outHeaders);
      res.end(empty ? undefined : replyBuf);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Request blocked.";
      endServerRes(res, 502, msg.slice(0, 200));
    }
  }

  function handleGuestProxySocket(socket) {
    const httpServer = http.createServer((req, res) => {
      if (req.headers.upgrade) {
        return endServerRes(res, 403, "WebSockets are not enabled in this browser.");
      }
      const rawUrl = req.url ?? "";
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return endServerRes(res, 400, "Expected absolute HTTP URL.");
      }
      const host = normalizeDnsHostname(parsed.hostname);
      const port = parsed.port ? Number(parsed.port) : 80;
      if (parsed.protocol !== "http:" || parsed.username || parsed.password || !host || port !== 80) {
        return endServerRes(res, 403, "Unsupported proxy destination.");
      }
      void handleParsedHttpRequest(req, res, {
        scheme: "http",
        tunnelHost: host,
        tunnelPort: 80,
        tlsServerName: null,
      });
    });

    httpServer.on("upgrade", (_req, upgradeSocket) => {
      endRawHttp(upgradeSocket, 403, "Forbidden");
    });

    httpServer.on("connect", (req, clientSocket, head) => {
      const match = /^([^:\s]+):(\d{1,5})$/.exec(req.url ?? "");
      const tunnelHost = match ? normalizeDnsHostname(match[1]) : null;
      const tunnelPort = match ? Number(match[2]) : 0;
      if (!tunnelHost || tunnelPort !== 443) {
        return endRawHttp(clientSocket, 403, "Forbidden");
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) clientSocket.unshift(head);
      let verifiedSni = null;
      const innerServer = https.createServer(
        {
          SNICallback(servername, cb) {
            const norm = normalizeDnsHostname(servername);
            if (!norm || norm !== tunnelHost) {
              return cb(new Error("TLS SNI does not match CONNECT tunnel destination."));
            }
            verifiedSni = norm;
            try {
              cb(null, getLeafContext(norm));
            } catch (err) {
              cb(err);
            }
          },
        },
        (innerReq, innerRes) => {
          if (!verifiedSni || verifiedSni !== tunnelHost) {
            return endServerRes(innerRes, 403, "TLS servername mismatch.");
          }
          void handleParsedHttpRequest(innerReq, innerRes, {
            scheme: "https",
            tunnelHost,
            tunnelPort: 443,
            tlsServerName: verifiedSni,
          });
        },
      );
      innerServer.on("tlsClientError", () => clientSocket.destroy());
      innerServer.on("upgrade", (_uReq, uSocket) => {
        endRawHttp(uSocket, 403, "Forbidden");
      });
      clientSocket.once("close", () => innerServer.close());
      innerServer.emit("connection", clientSocket);
    });

    httpServer.emit("connection", socket);
  }

  let muxBuf = Buffer.alloc(0);
  tunnel.on("data", (chunk) => {
    if (closed) return;
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    muxBuf = muxBuf.length ? Buffer.concat([muxBuf, part]) : part;
    while (muxBuf.length >= MUX_HEADER_BYTES) {
      const type = muxBuf[0];
      const streamId = muxBuf.readUInt32BE(1);
      const len = muxBuf.readUInt32BE(5);
      if (len > MAX_MUX_FRAME_BYTES) {
        shutdown();
        return;
      }
      if (muxBuf.length < MUX_HEADER_BYTES + len) break;
      const payload = len ? Buffer.from(muxBuf.subarray(MUX_HEADER_BYTES, MUX_HEADER_BYTES + len)) : Buffer.alloc(0);
      muxBuf = muxBuf.subarray(MUX_HEADER_BYTES + len);

      if (type === MUX_OPEN) {
        if (streams.has(streamId) || streams.size >= MAX_CONCURRENT_STREAMS) {
          sendMux(MUX_RST, streamId);
          continue;
        }
        const sock = new MuxSocket(streamId, sendMux, (id) => streams.delete(id));
        streams.set(streamId, sock);
        handleGuestProxySocket(sock);
      } else if (type === MUX_DATA) {
        streams.get(streamId)?.receiveData(payload);
      } else if (type === MUX_WINDOW) {
        if (payload.length === 4) streams.get(streamId)?.receiveWindow(payload.readUInt32BE(0));
      } else if (type === MUX_FIN) {
        streams.get(streamId)?.receiveFin();
      } else if (type === MUX_RST) {
        streams.get(streamId)?.receiveRst();
      } else {
        shutdown();
        return;
      }
    }
  });
  tunnel.on("error", () => shutdown());
  tunnel.on("close", () => shutdown());

  function handleBrokerMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.op === "http_response" && Number.isSafeInteger(msg.id)) {
      const waiter = pendingBroker.get(msg.id);
      if (!waiter) return;
      pendingBroker.delete(msg.id);
      if (typeof msg.error === "string") waiter.reject(new Error(msg.error));
      else waiter.resolve(msg);
    } else if (msg.op === "shutdown") {
      shutdown();
    }
  }

  function shutdown() {
    if (closed) return;
    closed = true;
    for (const sock of streams.values()) sock.destroy();
    streams.clear();
    for (const waiter of pendingBroker.values()) waiter.reject(new Error("Proxy worker closed."));
    pendingBroker.clear();
    onFatal?.();
  }

  sendBrokerMessage({ op: "ca", pem: ca.certPem });

  return {
    caPem: ca.certPem,
    handleBrokerMessage,
    shutdown,
  };
}

// ============================================================================
// Standalone OS-sandboxed worker entrypoint
// ============================================================================

const isDirectEntry =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectEntry) {
  const sendLine = (obj) => {
    try {
      process.stdout.write(JSON.stringify(obj) + "\n");
    } catch {
      process.exit(1);
    }
  };
  const tunnel = new Socket({ fd: 3, readable: true, writable: true });
  const worker = createBrowserProxyWorker({
    tunnel,
    sendBrokerMessage: sendLine,
    onFatal: () => {
      try { tunnel.destroy(); } catch { /* Already closed. */ }
      process.exit(0);
    },
  });

  readControlLines(process.stdin, (line) => {
    try {
      worker.handleBrokerMessage(JSON.parse(line));
    } catch {
      worker.shutdown();
    }
  }, () => worker.shutdown());
  process.stdin.on("end", () => worker.shutdown());
  process.stdin.on("error", () => worker.shutdown());
  process.on("SIGTERM", () => worker.shutdown());
}
