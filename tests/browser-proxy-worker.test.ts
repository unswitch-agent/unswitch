import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { describe, it } from "node:test";
import tls from "node:tls";
import {
  createBrowserProxyWorker,
  createEphemeralCa,
  encodeMuxFrame,
  issueLeafCertificate,
  normalizeDnsHostname,
  parseHostHeader,
} from "../server/egress/browser-proxy-worker.mjs";

const MUX_OPEN = 1;
const MUX_DATA = 2;
const MUX_FIN = 4;

/** Creates a pair of connected in-memory Duplex streams for deterministic mux tunnel testing. */
function makeStreamPair(): [Duplex, Duplex] {
  const a = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      const copy = Buffer.from(chunk);
      setImmediate(() => b.push(copy));
      cb();
    },
    final(cb) {
      setImmediate(() => b.push(null));
      cb();
    },
  });
  const b = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      const copy = Buffer.from(chunk);
      setImmediate(() => a.push(copy));
      cb();
    },
    final(cb) {
      setImmediate(() => a.push(null));
      cb();
    },
  });
  return [a, b];
}

/** Minimal mux client helper speaking the same 9-byte header framing as `browser-proxy-bridge.mjs`. */
function createMuxClient(peer: Duplex) {
  let buf: Buffer = Buffer.alloc(0);
  const streams = new Map<number, Duplex>();
  peer.on("data", (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 9) {
      const type = buf[0]!;
      const id = buf.readUInt32BE(1);
      const len = buf.readUInt32BE(5);
      if (buf.length < 9 + len) break;
      const payload = len ? Buffer.from(buf.subarray(9, 9 + len)) : Buffer.alloc(0);
      buf = buf.subarray(9 + len);
      const s = streams.get(id);
      if (!s) continue;
      if (type === 2) s.push(payload);
      else if (type === 4) s.push(null);
      else if (type === 5) s.destroy(new Error("Stream reset by proxy"));
    }
  });
  let nextId = 1;
  return {
    openStream(): Duplex {
      const id = nextId++;
      const s = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          peer.write(encodeMuxFrame(MUX_DATA, id, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          cb();
        },
        final(cb) {
          peer.write(encodeMuxFrame(MUX_FIN, id));
          cb();
        },
      });
      streams.set(id, s);
      peer.write(encodeMuxFrame(MUX_OPEN, id));
      return s;
    },
  };
}

function readRawResponse(stream: Duplex): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("Timed out reading proxy response")), 5_000);
    stream.on("data", (c: Buffer) => {
      out += c.toString("utf8");
      if (out.includes("\r\n\r\n")) {
        // Wait briefly for any trailing body bytes on close.
      }
    });
    stream.once("end", () => { clearTimeout(timer); resolve(out); });
    stream.once("close", () => { clearTimeout(timer); resolve(out); });
    stream.once("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

describe("browser-proxy-worker X.509 CA & strict HTTP/TLS parsing", () => {
  it("generates a valid ECDSA P-256 ephemeral Root CA and leaf verified by Node TLS", async () => {
    const ca = createEphemeralCa();
    const leaf = issueLeafCertificate(ca, "portal.example.test");
    const [clientSide, serverSide] = makeStreamPair();

    const serverTls = new tls.TLSSocket(serverSide, {
      isServer: true,
      cert: leaf.certPem,
      key: leaf.keyPem,
    });
    serverTls.on("data", (d) => serverTls.end(d));

    const echoed = await new Promise<string>((resolve, reject) => {
      const clientTls = tls.connect({
        socket: clientSide,
        ca: ca.certPem,
        servername: "portal.example.test",
        rejectUnauthorized: true,
      });
      let data = "";
      clientTls.once("secureConnect", () => clientTls.write("ping"));
      clientTls.on("data", (d) => { data += d.toString("utf8"); });
      clientTls.once("end", () => resolve(data));
      clientTls.once("error", reject);
    });
    assert.equal(echoed, "ping");

    // Hostname mismatch must fail standard X.509 verification.
    const [c2, s2] = makeStreamPair();
    const serverTls2 = new tls.TLSSocket(s2, { isServer: true, cert: leaf.certPem, key: leaf.keyPem });
    serverTls2.on("error", () => {});
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const clientTls2 = tls.connect({
            socket: c2,
            ca: ca.certPem,
            servername: "other.example.test",
            rejectUnauthorized: true,
          });
          clientTls2.once("secureConnect", () => resolve());
          clientTls2.once("error", reject);
        }),
      /Hostname\/IP does not match|ERR_TLS_CERT_ALTNAME_INVALID/i,
    );
  });

  it("normalizes DNS hostnames and rejects malformed or mismatched Host headers", () => {
    assert.equal(normalizeDnsHostname("Portal.Example.Test."), "portal.example.test");
    assert.equal(normalizeDnsHostname("bad host"), null);
    assert.equal(normalizeDnsHostname("evil.test:443"), null);
    assert.deepEqual(parseHostHeader("portal.example.test:443", 443), { host: "portal.example.test", port: 443 });
    assert.equal(parseHostHeader("portal.example.test:8443", 443), null);
    assert.equal(parseHostHeader("user@portal.example.test", 443), null);
  });

  it("forwards valid CONNECT + TLS requests and blocks SNI mismatch, Host smuggling, non-443 ports, and WebSockets", async () => {
    const [clientPeer, workerPeer] = makeStreamPair();
    const received: Record<string, unknown>[] = [];
    let caPem = "";
    const worker = createBrowserProxyWorker({
      tunnel: workerPeer,
      sendBrokerMessage: (msg: Record<string, unknown>) => {
        if (msg.op === "ca") {
          caPem = String(msg.pem);
          return;
        }
        received.push(msg);
        worker.handleBrokerMessage({
          op: "http_response",
          id: msg.id,
          status: 200,
          headers: ["content-type", "text/plain"],
          bodyBase64: Buffer.from("hello-broker").toString("base64"),
        });
      },
    });
    assert.ok(caPem.includes("BEGIN CERTIFICATE"));
    const mux = createMuxClient(clientPeer);

    // 1. Reject CONNECT to non-443 port.
    const badPort = mux.openStream();
    badPort.write("CONNECT portal.example.test:8443 HTTP/1.1\r\nHost: portal.example.test:8443\r\n\r\n");
    const badPortResp = await readRawResponse(badPort);
    assert.match(badPortResp, /^HTTP\/1\.1 403 /);

    // 2. Reject TLS SNI mismatch against CONNECT tunnelHost.
    const sniStream = mux.openStream();
    sniStream.write("CONNECT portal.example.test:443 HTTP/1.1\r\nHost: portal.example.test:443\r\n\r\n");
    await new Promise<void>((resolve) => {
      const onData = (d: Buffer) => {
        if (d.toString("utf8").includes("200 Connection Established")) {
          sniStream.off("data", onData);
          resolve();
        }
      };
      sniStream.on("data", onData);
    });
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const t = tls.connect({
            socket: sniStream,
            ca: caPem,
            servername: "attacker.example.test",
            rejectUnauthorized: true,
          });
          t.once("secureConnect", () => resolve());
          t.once("error", reject);
          t.once("close", () => reject(new Error("TLS closed before handshake")));
        }),
    );

    // 3. Valid CONNECT + matching SNI + matching Host succeeds and delivers exact verified authority to Broker.
    const okStream = mux.openStream();
    okStream.write("CONNECT portal.example.test:443 HTTP/1.1\r\nHost: portal.example.test:443\r\n\r\n");
    await new Promise<void>((resolve) => {
      const onData = (d: Buffer) => {
        if (d.toString("utf8").includes("200 Connection Established")) {
          okStream.off("data", onData);
          resolve();
        }
      };
      okStream.on("data", onData);
    });
    const okResp = await new Promise<string>((resolve, reject) => {
      const t = tls.connect({
        socket: okStream,
        ca: caPem,
        servername: "portal.example.test",
        rejectUnauthorized: true,
      });
      let out = "";
      t.once("secureConnect", () => {
        t.write("GET /items?q=1 HTTP/1.1\r\nHost: portal.example.test\r\nConnection: close\r\n\r\n");
      });
      t.on("data", (d) => { out += d.toString("utf8"); });
      t.once("end", () => resolve(out));
      t.once("error", reject);
    });
    assert.match(okResp, /^HTTP\/1\.1 200 /);
    assert.ok(okResp.includes("hello-broker"));
    assert.equal(received.length, 1);
    assert.equal(received[0]!.tunnelHost, "portal.example.test");
    assert.equal(received[0]!.tlsServerName, "portal.example.test");
    assert.equal(received[0]!.authorityHost, "portal.example.test");
    assert.equal(received[0]!.url, "https://portal.example.test/items?q=1");

    // 4. Host header smuggling inside matching TLS tunnel is blocked with 403 and never reaches Broker.
    const smuggleStream = mux.openStream();
    smuggleStream.write("CONNECT portal.example.test:443 HTTP/1.1\r\nHost: portal.example.test:443\r\n\r\n");
    await new Promise<void>((resolve) => {
      const onData = (d: Buffer) => {
        if (d.toString("utf8").includes("200 Connection Established")) {
          smuggleStream.off("data", onData);
          resolve();
        }
      };
      smuggleStream.on("data", onData);
    });
    const smuggleResp = await new Promise<string>((resolve, reject) => {
      const t = tls.connect({
        socket: smuggleStream,
        ca: caPem,
        servername: "portal.example.test",
        rejectUnauthorized: true,
      });
      let out = "";
      t.once("secureConnect", () => {
        t.write("GET / HTTP/1.1\r\nHost: other.example.test\r\nConnection: close\r\n\r\n");
      });
      t.on("data", (d) => { out += d.toString("utf8"); });
      t.once("end", () => resolve(out));
      t.once("error", reject);
    });
    assert.match(smuggleResp, /^HTTP\/1\.1 403 /);
    assert.equal(received.length, 1);

    // 5. WebSocket Upgrade is rejected with 403 and never reaches Broker.
    const wsStream = mux.openStream();
    wsStream.write("CONNECT portal.example.test:443 HTTP/1.1\r\nHost: portal.example.test:443\r\n\r\n");
    await new Promise<void>((resolve) => {
      const onData = (d: Buffer) => {
        if (d.toString("utf8").includes("200 Connection Established")) {
          wsStream.off("data", onData);
          resolve();
        }
      };
      wsStream.on("data", onData);
    });
    const wsResp = await new Promise<string>((resolve, reject) => {
      const t = tls.connect({
        socket: wsStream,
        ca: caPem,
        servername: "portal.example.test",
        rejectUnauthorized: true,
      });
      let out = "";
      t.once("secureConnect", () => {
        t.write(
          "GET /ws HTTP/1.1\r\nHost: portal.example.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + Buffer.alloc(16, 1).toString("base64") + "\r\nSec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      t.on("data", (d) => { out += d.toString("utf8"); });
      t.once("end", () => resolve(out));
      t.once("error", reject);
    });
    assert.match(wsResp, /^HTTP\/1\.1 403 /);
    assert.equal(received.length, 1);

    worker.shutdown();
  });
});
